// QCLB 加密核心（浏览器与 Node 测试共用，只依赖标准 WebCrypto）
//
// 协议 qclb/v1：
//   身份密钥：ECDH P-256，私钥只在本地，用口令派生密钥（PBKDF2-SHA256）+ AES-GCM 封装后存 localStorage
//   登录认证：auth = PBKDF2-SHA256(口令, "qclb/v1/auth|" + 用户名)，服务器只见 auth，不见口令
//            （封装私钥用的是另一个随机盐，因此服务器即便拿到 auth 也推不出封装密钥）
//   消息加密：shared = ECDH(我的私钥, 对方公钥)                      —— 双方算出相同的 32 字节
//            key    = HKDF-SHA256(shared, salt=每条随机16字节, info="qclb/v1/msg|from|to")
//            ct     = AES-256-GCM(key, iv=随机12字节, aad=info, JSON{t,ts})
//   因为是静态-静态 ECDH，发送方也能解密自己发出的消息（用于显示历史）。

const subtle = globalThis.crypto.subtle;
const te = new TextEncoder();
const td = new TextDecoder();

export const PROTO = 'qclb/v1';
export const GROUP_BOX_KIND = 'qclb/group-box/v1';
export const PBKDF2_ITER = 310000;

// ---------- 编码 ----------
export function b64enc(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
export function b64dec(str) {
  const s = atob(str);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}
export const randomBytes = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));

async function pbkdf2(password, salt, iterations, usage) {
  const base = await subtle.importKey('raw', te.encode(password), 'PBKDF2', false, ['deriveBits', 'deriveKey']);
  const params = { name: 'PBKDF2', hash: 'SHA-256', salt, iterations };
  if (usage === 'bits') return subtle.deriveBits(params, base, 256);
  return subtle.deriveKey(params, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

// ---------- 认证 ----------
/** 登录认证值（发给服务器），与封装私钥的密钥互相独立 */
export async function deriveAuth(username, password) {
  const bits = await pbkdf2(password, te.encode(`${PROTO}/auth|${username}`), PBKDF2_ITER, 'bits');
  return b64enc(bits);
}

// ---------- 身份密钥 ----------
export async function generateIdentity() {
  // extractable=true 仅为了能导出 pkcs8 做口令封装；解封后重新导入为不可导出
  const kp = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const pubJwk = await exportPublicJwk(kp.publicKey);
  return { privateKey: kp.privateKey, publicKey: kp.publicKey, pubJwk };
}

export async function exportPublicJwk(pubKey) {
  const j = await subtle.exportKey('jwk', pubKey);
  return { kty: 'EC', crv: 'P-256', x: j.x, y: j.y };
}

export function importPublicJwk(jwk) {
  return subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true },
    { name: 'ECDH', namedCurve: 'P-256' }, true, []);
}

/** 公钥指纹：SHA-256(未压缩点 65 字节) 取前 16 字节，按 4 位分组，用于线下核对 */
export async function fingerprint(jwk) {
  const key = await importPublicJwk(jwk);
  const raw = await subtle.exportKey('raw', key);
  const h = new Uint8Array(await subtle.digest('SHA-256', raw));
  const hex = [...h.subarray(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
  return hex.match(/.{4}/g).join(' ');
}

/** 用口令封装私钥 → 可存 localStorage / 导出为备份文件 */
export async function wrapIdentity(privateKey, pubJwk, username, password) {
  const pkcs8 = await subtle.exportKey('pkcs8', privateKey);
  try {
    const salt = randomBytes(16);
    const iv = randomBytes(12);
    const kek = await pbkdf2(password, salt, PBKDF2_ITER, 'key');
    const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(`${PROTO}/wrap|${username}`) }, kek, pkcs8);
    return { v: 1, proto: PROTO, username, iter: PBKDF2_ITER, salt: b64enc(salt), iv: b64enc(iv), ct: b64enc(ct), pub: pubJwk, createdAt: Date.now() };
  } finally {
    new Uint8Array(pkcs8).fill(0);
  }
}

/** 解封私钥；口令错误会抛异常。返回不可导出的私钥 */
export async function unwrapIdentity(blob, username, password) {
  if (!blob || blob.v !== 1 || blob.username !== username) throw new Error('密钥文件与用户名不匹配');
  if (blob.proto !== PROTO || blob.iter !== PBKDF2_ITER || b64dec(blob.salt).length !== 16 ||
      b64dec(blob.iv).length !== 12 || blob.pub?.d !== undefined) throw new Error('密钥备份格式或版本不支持');
  const kek = await pbkdf2(password, b64dec(blob.salt), PBKDF2_ITER, 'key');
  let pkcs8;
  try {
    pkcs8 = await subtle.decrypt({ name: 'AES-GCM', iv: b64dec(blob.iv), additionalData: te.encode(`${PROTO}/wrap|${username}`) }, kek, b64dec(blob.ct));
  } catch {
    throw new Error('本地密钥解锁失败（口令不正确？）');
  }
  try {
    const privateKey = await subtle.importKey('pkcs8', pkcs8, { name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
    // Check both halves without exporting the unwrapped private key.
    const algorithm = { name:'ECDSA', namedCurve:'P-256' };
    const signer = await subtle.importKey('pkcs8', pkcs8, algorithm, false, ['sign']);
    const verifier = await subtle.importKey('jwk', blob.pub, algorithm, false, ['verify']);
    const params = { name:'ECDSA', hash:'SHA-256' };
    const challenge = randomBytes(32);
    const proof = await subtle.sign(params, signer, challenge);
    if (!await subtle.verify(params, verifier, proof, challenge))
      throw new Error('备份公钥与私钥不匹配，已停止恢复');
    return { privateKey, pubJwk: blob.pub };
  } finally {
    new Uint8Array(pkcs8).fill(0);
  }
}

// ---------- 消息 ----------
/** 与某个联系人的会话基础密钥（HKDF 输入），可缓存 */
export async function derivePairBase(myPrivateKey, peerPubJwk) {
  const peer = await importPublicJwk(peerPubJwk);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: peer }, myPrivateKey, 256);
  return subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
}

function msgInfo(from, to) { return te.encode(`${PROTO}/msg|${from}|${to}`); }

async function msgKey(base, salt, info) {
  return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/** 加密一条消息 → {salt, iv, ct}（全部 base64），直接 POST 给服务器 */
export async function encryptMessage(base, from, to, text, details = {}) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const info = msgInfo(from, to);
  const key = await msgKey(base, salt, info);
  const pt = te.encode(JSON.stringify({ ...details, t: text, ts: Date.now() }));
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: info }, key, pt);
  return { salt: b64enc(salt), iv: b64enc(iv), ct: b64enc(ct) };
}

/** 解密服务器返回的消息记录 {from,to,salt,iv,ct} → {t, ts}；被篡改/密钥不符会抛异常 */
export async function decryptMessage(base, m) {
  const info = msgInfo(m.from, m.to);
  const key = await msgKey(base, b64dec(m.salt), info);
  const pt = await subtle.decrypt({ name: 'AES-GCM', iv: b64dec(m.iv), additionalData: info }, key, b64dec(m.ct));
  const obj = JSON.parse(td.decode(pt));
  if (typeof obj.t !== 'string') throw new Error('消息格式错误');
  return obj;
}

// Each group payload gets a fresh content key. Wrap it separately for every
// recipient, including the sender's own history copy, using the v1 channel.
async function contentKey(raw) {
  return subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}
export async function sealBytes(bytes, context) {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: te.encode(context) },
    await contentKey(key), bytes);
  return { key: b64enc(key), iv: b64enc(iv), ct };
}
export async function openBytes({ key, iv }, bytes, context) {
  return subtle.decrypt({ name: 'AES-GCM', iv: b64dec(iv), additionalData: te.encode(context) },
    await contentKey(b64dec(key)), bytes);
}

function groupContext(m) {
  // The owner's encrypted title authenticates the exact list shown to senders.
  return JSON.stringify(['qclb/group/v1', m.group, m.version, m.from, m.clientId || m.members]);
}
export async function sealGroup(meta, members, getBase, payload) {
  const context = groupContext(meta);
  const sealed = await sealBytes(te.encode(JSON.stringify(payload)), context);
  const boxes = await Promise.all(members.map(async to => ({
    to, ...await encryptMessage(await getBase(to), meta.from, to,
      JSON.stringify({ key: sealed.key, context }), { kind: GROUP_BOX_KIND }),
  })));
  return { iv: sealed.iv, ct: b64enc(sealed.ct), boxes };
}
export async function openGroup(base, me, m) {
  const context = groupContext(m);
  const wrapped = await decryptMessage(base, { ...m.box, from: m.from, to: me });
  if ((wrapped.kind !== undefined && wrapped.kind !== GROUP_BOX_KIND) ||
      wrapped.cid !== undefined || wrapped.invite !== undefined ||
      wrapped.quote !== undefined || wrapped.replyTo !== undefined ||
      wrapped.attachment !== undefined || wrapped.reaction !== undefined)
    throw new Error('群消息不匹配');
  const { key, context: bound } = JSON.parse(wrapped.t);
  if (bound !== context) throw new Error('群消息不匹配');
  const bytes = await openBytes({ key, iv: m.iv }, b64dec(m.ct), context);
  return JSON.parse(td.decode(bytes));
}

// Verify each departure against the exact remaining roster, then reconstruct
// the original owner-authored title context. A departure cannot add or rename members.
export async function openGroupProfile(getBase, me, g) {
  const leaves = g.leaves ?? [];
  if (!Array.isArray(leaves) || !Array.isArray(g.members) || g.members.length + leaves.length > 24 ||
      !g.members.includes(me) || !g.members.includes(g.from)) throw new Error('群成员不匹配');
  let members = g.members;
  let version = g.version;
  for (let i = leaves.length - 1; i >= 0; i--) {
    const event = leaves[i];
    if (event.version !== version || version <= 1 || members.includes(event.from)) throw new Error('退群版本不匹配');
    const data = await openGroup(await getBase(event.from), me, {
      group:g.group, version, members, from:event.from, box:event.box, iv:event.iv, ct:event.ct,
    });
    if (data.action !== 'leave') throw new Error('退群通知不匹配');
    members = [...members, event.from].sort();
    version--;
  }
  const profile = await openGroup(await getBase(g.from), me, {
    group:g.group, version, members, from:g.from, box:g.box, iv:g.iv, ct:g.ct,
  });
  const admins = profile.admins === undefined ? [] : profile.admins;
  if (!Array.isArray(admins) || admins.some((name, i) => !members.includes(name) ||
      name === g.from || (i && name <= admins[i - 1]))) throw new Error('管理员资料无效');
  const active = admins.filter(name => g.members.includes(name));
  if (JSON.stringify(active) !== JSON.stringify(g.admins ?? [])) throw new Error('管理员名单与群主资料不符');
  return { ...profile, admins:active };
}

// Local snapshots use their own HKDF context, distinct from chat messages.
async function snapshotKey(identity, context, salt) {
  const base = await derivePairBase(identity.privateKey, identity.pubJwk);
  const info = te.encode(context);
  return { key: await msgKey(base, salt, info), info };
}
async function sealLocal(identity, context, rows) {
  const salt = randomBytes(16), iv = randomBytes(12);
  const { key, info } = await snapshotKey(identity, context, salt);
  const ct = await subtle.encrypt({ name:'AES-GCM', iv, additionalData:info }, key,
    te.encode(JSON.stringify(rows)));
  return JSON.stringify({ v:1, salt:b64enc(salt), iv:b64enc(iv), ct:b64enc(ct) });
}
async function openLocal(identity, context, raw) {
  const box = JSON.parse(raw);
  if (box.v !== 1) throw new Error('缓存版本不兼容');
  const { key, info } = await snapshotKey(identity, context, b64dec(box.salt));
  const data = await subtle.decrypt({ name:'AES-GCM', iv:b64dec(box.iv), additionalData:info },
    key, b64dec(box.ct));
  return JSON.parse(td.decode(data));
}

export const sealSnapshot = (id, user, rows) => sealLocal(id, 'qclb/local-cache/v1|' + user, rows);
export const openSnapshot = (id, user, raw) => openLocal(id, 'qclb/local-cache/v1|' + user, raw);
export const sealDraft = (id, user, peer, row) => sealLocal(id, 'qclb/local-draft/v1|' + user + '|' + peer, row);
export const openDraft = (id, user, peer, raw) => openLocal(id, 'qclb/local-draft/v1|' + user + '|' + peer, raw);

// Existing trusted identity pair, distinct HKDF/AAD domain. Only RFC 9420 KeyPackage
// and Welcome bytes use this envelope. Application text is never encrypted this way.
function liveInfo({ origin, id, from, to, action }) {
  return te.encode(JSON.stringify([PROTO + '/mls-handshake', origin, id, from, to, action]));
}
export async function sealLiveHandshake(base, context, bytes) {
  const info = liveInfo(context), salt = randomBytes(16), iv = randomBytes(12);
  const key = await msgKey(base, salt, info);
  const ct = await subtle.encrypt({ name:'AES-GCM', iv, additionalData:info }, key, bytes);
  return { salt:b64enc(salt), iv:b64enc(iv), ct:b64enc(ct) };
}
export async function openLiveHandshake(base, context, box) {
  if (!box || typeof box.iv !== 'string' || typeof box.salt !== 'string' || typeof box.ct !== 'string' ||
      box.iv.length !== 16 || box.salt.length !== 24 || box.ct.length > 16384) throw new Error('握手格式错误');
  const info = liveInfo(context), iv = b64dec(box.iv), salt = b64dec(box.salt);
  if (iv.length !== 12 || salt.length !== 16) throw new Error('握手格式错误');
  const key = await msgKey(base, salt, info);
  return new Uint8Array(await subtle.decrypt({ name:'AES-GCM', iv, additionalData:info }, key, b64dec(box.ct)));
}

// Keep pending transfer keys separate from chat messages, drafts and snapshots.
// Bind the account, opt-in generation and client message ID to the sealed record.
const uploadContext = (user, scope, id) => 'qclb/local-upload/v1|' + user + '|' + scope + '|' + id;
export const sealUpload = (identity, user, scope, id, record) =>
  sealLocal(identity, uploadContext(user, scope, id), record);
export const openUpload = (identity, user, scope, id, box) =>
  openLocal(identity, uploadContext(user, scope, id), box);
