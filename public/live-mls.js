// Experimental, opt-in, in-memory two-member MLS 1.0. No storage, timers, UI or fallback transport.
import * as M from './vendor/mls.js';
import { b64dec, b64enc, openLiveHandshake, sealLiveHandshake } from './qcrypto.js';

const utf8 = new TextEncoder(), text = new TextDecoder('utf-8', { fatal:true });
const suite = 'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519';
const version = M.protocolVersions.mls10;
const formats = M.wireformats;
const encode = msg => M.encode(M.mlsMessageEncoder, msg);
const same = (a,b) => a?.length === b?.length && !!a && a.every((v,i) => v === b[i]);
function requireLive(ok) {
  if (!ok) throw new Error('临时会话认证失败');
}
function decode(bytes, format) {
  const msg = M.decode(M.mlsMessageDecoder, bytes, 12288);
  requireLive(msg?.version === version && msg.wireformat === format && same(bytes, encode(msg)));
  return msg;
}
function wipe(value) {
  if (value instanceof Uint8Array) M.zeroOutUint8Array(value);
  else if (value instanceof Map) { for (const item of value.values()) wipe(item); }
  else if (value && typeof value === 'object') Object.values(value).forEach(wipe);
}
function wipeState(state) {
  if (!state) return;
  for (const name of ['keySchedule','secretTree','privatePath','signaturePrivateKey','historicalReceiverData'])
    wipe(state[name]);
}

// Only credentials and one-time signing keys authenticated by the two identity
// envelopes may enter this group. Reject any extra member, role or credential.
function identityCheck(pins) {
  const accepts = entry => entry.credential.credentialType === M.defaultCredentialTypes.basic &&
    pins.some(pin => same(pin.identity, entry.credential.identity) && same(pin.key, entry.signaturePublicKey));
  return {
    batchSize:2,
    async validateCredentialBatch(batch) {
      return batch.every(items => items.every(item => !item.oldCredential && accepts(item)))
        ? { kind:'ok' } : { kind:'error', error:'Unrecognized temporary identity' };
    },
  };
}
const clientConfig = {
  lifetimeConfig:M.defaultLifetimeConfig,
  keyPackageEqualityConfig:M.defaultKeyPackageEqualityConfig,
  paddingConfig:M.defaultPaddingConfig,
  keyRetentionConfig:{ retainKeysForGenerations:0, retainKeysForEpochs:0, maximumForwardRatchetSteps:2 },
};

function settings({ id, origin, me, peer, side }) {
  requireLive(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id) &&
    (side === 0 || side === 1) && origin !== 'null' && new URL(origin).origin === origin &&
    me !== peer && [me, peer].every(name => /^[a-z0-9][a-z0-9_.-]{2,31}$/.test(name)));
  const users = side === 0 ? [me, peer] : [peer, me];
  const pins = users.map(name => ({ identity:utf8.encode(JSON.stringify(['qclb-mls-1', origin, id, name])) }));
  return { pins, groupId:utf8.encode('qclb-mls-1/' + id),
    meta:(action, from) => ({ origin, id, action, from:users[from], to:users[1-from] }) };
}

async function readPackage(base, room, side, box) {
  const data = await openLiveHandshake(base, room.meta(side ? 'accept' : 'invite', side), box);
  const kp = decode(data, formats.mls_key_package).keyPackage;
  requireLive(kp.cipherSuite === 1 && kp.version === version &&
    kp.leafNode.credential.credentialType === M.defaultCredentialTypes.basic &&
    same(kp.leafNode.credential.identity, room.pins[side].identity));
  room.pins[side].key = kp.leafNode.signaturePublicKey;
  return kp;
}

// Does not generate a key, accept the invitation, or send a response.
export async function inspectInvite(options, box) {
  requireLive(options.side === 1);
  await readPackage(options.base, settings(options), 0, box);
}

export function createLiveSession(options) {
  const { side } = options;
  const room = settings(options);
  let base = options.base, local, state, context, sent = 0, received = 0;
  let phase = 'new', closed = false, busy = false;
  function discard() {
    wipe(local?.privatePackage);
    wipeState(state);
    state = local = context = base = null;
  }
  function close() {
    closed = true;
    if (!busy) discard();
  }
  async function run(fn) {
    if (closed || busy) throw new Error('临时会话不可用');
    busy = true;
    try {
      const result = await fn();
      requireLive(!closed);
      return result;
    } catch (err) {
      closed = true;
      throw err;
    } finally {
      busy = false;
      if (closed) discard();
    }
  }
  async function prepare(box) {
    requireLive(phase === 'new' && (side === 0 ? box === undefined : !!box));
    if (side === 1) await readPackage(base, room, 0, box);
    const cipherSuite = await M.getCiphersuiteImpl(suite);
    context = { cipherSuite, authService:identityCheck(room.pins), clientConfig };
    const credential = { credentialType:M.defaultCredentialTypes.basic, identity:room.pins[side].identity };
    local = await M.generateKeyPackage({ credential, cipherSuite });
    room.pins[side].key = local.publicPackage.leafNode.signaturePublicKey;
    phase = 'waiting';
    const bytes = encode({ version, wireformat:formats.mls_key_package, keyPackage:local.publicPackage });
    return sealLiveHandshake(base, room.meta(side ? 'accept' : 'invite', side), bytes);
  }
  async function establish(box) {
    requireLive(phase === 'waiting');
    let reply;
    if (side === 0) {
      const remote = await readPackage(base, room, 1, box);
      state = await M.createGroup({ context, groupId:room.groupId, keyPackage:local.publicPackage,
        privateKeyPackage:local.privatePackage });
      const add = await M.processKeyPackage({ context, state, keyPackage:remote });
      const commit = await M.createCommit({ context, state, extraProposals:[add], ratchetTreeExtension:true });
      state = commit.newState;
      commit.consumed.forEach(M.zeroOutUint8Array);
      reply = await sealLiveHandshake(base, room.meta('welcome', 0), encode(commit.welcome));
    } else {
      const bytes = await openLiveHandshake(base, room.meta('welcome', 0), box);
      const { welcome } = decode(bytes, formats.mls_welcome);
      requireLive(welcome.cipherSuite === 1);
      state = await M.joinGroup({ context, welcome, keyPackage:local.publicPackage, privateKeys:local.privatePackage });
    }
    const leaves = M.getGroupMembers(state);
    requireLive(state.privatePath.leafIndex === side && state.groupContext.cipherSuite === 1 &&
      state.groupContext.epoch === 1n && same(state.groupContext.groupId, room.groupId) &&
      leaves.length === 2 && leaves.every((leaf, index) =>
        same(leaf.credential.identity, room.pins[index].identity) &&
        same(leaf.signaturePublicKey, room.pins[index].key)));
    // The welcome init key is single-use. Signing and path keys now belong to MLS state.
    wipe(local.privatePackage.initPrivateKey);
    local = base = null;
    phase = 'joined';
    return reply;
  }
  async function seal(value) {
    const n = sent + 1;
    const proof = n === 1;
    requireLive(phase === 'joined' && n <= 4096 &&
      (proof ? value === undefined && (side === 1 || received >= 1) :
        received >= 1 && typeof value === 'string' && value.trim() && value.length <= 1600));
    const bytes = utf8.encode(JSON.stringify(proof ? { n, ready:true } : { n, text:value }));
    try {
      requireLive(bytes.length <= 6500);
      const result = await M.createApplicationMessage({ context, state, message:bytes });
      state = result.newState;
      result.consumed.forEach(M.zeroOutUint8Array);
      const packet = b64enc(encode(result.message));
      requireLive(packet.length <= 12288);
      sent = n;
      return { n, packet };
    } finally { wipe(bytes); }
  }
  async function open({ n, packet }) {
    requireLive(phase === 'joined' && n === received + 1 && n <= 4096 &&
      (side === 0 && n === 1 || sent >= 1) && typeof packet === 'string' && packet.length <= 12288);
    const message = decode(b64dec(packet), formats.mls_private_message);
    requireLive(message.privateMessage.contentType === M.contentTypes.application &&
      same(message.privateMessage.groupId, room.groupId) && message.privateMessage.epoch === 1n);
    const result = await M.processMessage({ context, state, message });
    state = result.newState;
    result.consumed.forEach(M.zeroOutUint8Array);
    try {
      requireLive(result.kind === 'applicationMessage' && result.senderLeafIndex === 1-side);
      const payload = JSON.parse(text.decode(result.message));
      requireLive(payload?.n === n && (n === 1 ? payload.ready === true :
        typeof payload.text === 'string' && payload.text.trim() && payload.text.length <= 1600));
      received = n;
      return n === 1 ? null : payload.text;
    } finally { wipe(result.message); }
  }
  return {
    prepare:box => run(() => prepare(box)),
    establish:box => run(() => establish(box)),
    seal:value => run(() => seal(value)),
    open:frame => run(() => open(frame)),
    close,
  };
}
