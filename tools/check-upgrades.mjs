// From a full checkout, run published server/client combinations on synthetic
// data. No release downloads, service URLs, account credentials or user paths.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as current from '../public/qcrypto.js';
import { verify, rehearse, restore } from './backup.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
// Read the server, client and backup tool from the pinned release commits.
const releases = [
  ['0.2.0', '09a25c7264ccd556c9b4f3dc474b9728f68a202b', false],
  ['0.3.0', '9cc2a87c2acd92d25a97e934b8bd2f928d73ec49', true],
  ['0.3.1', '18166e159e33f1f148cd028a26326d724bf13d5f', true],
  ['0.4.0', '8944f9ae74b134f86fbb947ead9d12587fd49dd7', true],
  ['0.4.1', '97589935674bf42d190057cd72ef2eaa54bc893f', true],
];
function materialize(target, commit, version) {
  for (const file of ['package.json', 'server.js', 'public/qcrypto.js', 'tools/backup.mjs']) {
    const dest = path.join(target, file);
    fs.mkdirSync(path.dirname(dest), { recursive:true });
    const bytes = execFileSync('git', ['--no-replace-objects', 'show', commit + ':' + file], { cwd:root });
    fs.writeFileSync(dest, bytes, { flag:'wx' });
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(target, 'package.json'))).version, version);
}

const invite = randomUUID();
async function serve(cwd, data, run) {
  const server = spawn(process.execPath, ['server.js'], {
    cwd, stdio:['ignore','pipe','inherit'],
    env:{ HOST:'127.0.0.1', PORT:'0', QCLB_INVITE:invite, QCLB_DATA_DIR:data,
      QCLB_REQUIRE_DB:cwd === root ? '1' : '0', QCLB_RETENTION_DAYS:'30', QCLB_SESSION_DAYS:'7' },
  });
  const closed = once(server, 'close');
  try {
    const url = await new Promise((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error('Test server startup timed out')), 15000);
      server.stdout.on('data', chunk => {
        output += chunk;
        const match = output.match(/listening on (http:\/\/127\.0\.0\.1:\d+) /);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
      closed.then(() => { clearTimeout(timer); reject(new Error('Test server stopped')); }, reject);
    });
    await run(async (method, route, token, body, status = 200) => {
      const headers = {};
      if (token) headers.Authorization = 'Bearer ' + token;
      if (body && !(body instanceof ArrayBuffer)) {
        body = JSON.stringify(body);
        headers['Content-Type'] = 'application/json';
      }
      const res = await fetch(url + '/api/' + route, {
        method, headers, body, signal:AbortSignal.timeout(10000), redirect:'error',
      });
      assert.equal(res.status, status, method + ' ' + route + ' returned ' + res.status);
      return route.startsWith('files?') ? res.arrayBuffer() : res.json();
    });
  } finally {
    if (server.exitCode === null && !server.signalCode) server.kill();
    const [code, signal] = await closed;
    if (process.platform !== 'win32') assert.equal(code, 0, 'Test server failed to flush: ' + (signal ?? code));
  }
}

const sync = (api, token) => api('GET', 'messages?revision=', token);
const upload = 'files/upload';
const members = ['alice', 'bob'];
const keyIds = dir => Object.fromEntries(members.map(name => [name, dir[name].x + '.' + dir[name].y]));
async function login(api, Q, username, { password }) {
  const auth = await Q.deriveAuth(username, password);
  return (await api('POST', 'login', null, { username, auth })).token;
}

async function seed(api, Q) {
  const accounts = {}, dir = {};
  for (const username of members) {
    const { privateKey, pubJwk } = await Q.generateIdentity();
    const password = randomUUID();
    const blob = await Q.wrapIdentity(privateKey, pubJwk, username, password);
    const auth = await Q.deriveAuth(username, password);
    await api('POST', 'register', null, { username, auth, pubKey:pubJwk, invite });
    const token = await login(api, Q, username, { password });
    accounts[username] = { password, blob, token };
    dir[username] = pubJwk;
  }
  const { alice, bob } = accounts;
  const keys = keyIds(dir);
  const { privateKey } = await Q.unwrapIdentity(alice.blob, 'alice', alice.password);
  const base = name => Q.derivePairBase(privateKey, dir[name]);
  const direct = { to:'bob', keys, clientId:randomUUID(),
    ...await Q.encryptMessage(await base('bob'), 'alice', 'bob', '升级前的单聊') };
  assert.equal((await api('POST', 'messages', alice.token, direct)).id, 1);
  const group = 'g:' + randomUUID();
  const profile = { group, version:1, from:'alice', members };
  await api('PUT', 'groups', alice.token, { ...profile, keys,
    ...await Q.sealGroup(profile, members, base, { title:'升级前的群' }) });
  const msg = { group, version:1, from:'alice', clientId:randomUUID() };
  const bytes = randomBytes(4097);
  const { ct, ...fileKey } = await Q.sealBytes(bytes, 'qclb/file/v1|alice|' + msg.clientId);
  const { id:file } = await api('POST', 'files', alice.token, ct);
  const attachment = { ...fileKey, id:file, name:'升级样本.bin', type:'application/octet-stream' };
  const body = { ...msg, keys, file, ...await Q.sealGroup(msg, members, base, { attachment }) };
  assert.equal((await api('POST', 'messages', alice.token, body)).id, 2);
  await api('POST', 'read', bob.token, { id:2 });

  const { chunkSize } = await api('GET', 'config');
  const clientId = randomUUID();
  const pendingBytes = randomBytes(chunkSize + 19);
  const pending = await Q.sealBytes(pendingBytes, 'qclb/file/v1|alice|' + clientId);
  const request = { clientId, size:pending.ct.byteLength };
  const { id } = await api('POST', upload, alice.token, request);
  const part = await api('PUT', upload + '?id=' + id + '&offset=0', alice.token, pending.ct.slice(0, chunkSize));
  assert.equal(part.offset, chunkSize);
  return { alice, bob, keys, group, bytes, body, request, chunkSize, id, pending, pendingBytes, bobKey:dir.bob };
}

async function checkHistory(api, Q, state, completedFile) {
  const { alice, bob, group, bytes, keys } = state;
  const { users } = await api('GET', 'users', bob.token);
  const dir = Object.fromEntries(users.map(u => [u.username, u.pubKey]));
  assert.deepEqual(keyIds(dir), keys);
  const { privateKey } = await Q.unwrapIdentity(bob.blob, 'bob', bob.password);
  const base = name => Q.derivePairBase(privateKey, dir[name]);
  const pair = await base('alice');
  const { groups, messages } = await sync(api, bob.token);
  assert.deepEqual(messages.map(m => m.id), completedFile ? [1,2,3,4] : [1,2]);
  assert.equal((await Q.decryptMessage(pair, messages[0])).t, '升级前的单聊');
  assert.equal((await Q.openGroupProfile(base, 'bob', groups[0])).title, '升级前的群');
  assert.equal((await sync(api, alice.token)).reads[group].bob, 2);
  const { attachment } = await Q.openGroup(pair, 'bob', messages[1]);
  assert.equal(attachment.id, state.body.file);
  const ct = await api('GET', 'files?message=2', bob.token);
  const context = 'qclb/file/v1|alice|' + messages[1].clientId;
  assert.ok(bytes.equals(Buffer.from(await Q.openBytes(attachment, ct, context))), 'Attachment changed');
  if (completedFile) {
    assert.equal((await Q.decryptMessage(pair, messages[2])).t, '升级后的回复');
    const message = messages[3];
    assert.equal(message.clientId, state.request.clientId);
    const { attachment } = await Q.decryptMessage(pair, message);
    assert.equal(attachment.id, completedFile);
    const ciphertext = await api('GET', 'files?message=' + message.id, bob.token);
    const plaintext = await Q.openBytes(attachment, ciphertext, 'qclb/file/v1|alice|' + message.clientId);
    assert.ok(state.pendingBytes.equals(Buffer.from(plaintext)), 'Resumed attachment changed');
  }
  return pair;
}

async function exercise(tmp, version, commit, checkpoints) {
  const old = path.join(tmp, 'old'), data = path.join(tmp, 'original'), snapshot = path.join(tmp, 'snapshot');
  materialize(old, commit, version);
  const legacy = await import(pathToFileURL(path.join(old, 'public/qcrypto.js')));
  const backup = await import(pathToFileURL(path.join(old, 'tools/backup.mjs')));
  let state;
  await serve(old, data, async api => { state = await seed(api, legacy); });
  const before = backup.create(data, snapshot);
  assert.deepEqual(verify(snapshot, before.sha256), before);
  const trial = await rehearse(snapshot, before.sha256, 30, 8);
  assert.deepEqual(trial.before, trial.after);
  assert.equal(trial.uploads.resumed, Number(checkpoints));
  assert.equal(trial.uploads.confirmedBytes, checkpoints ? state.chunkSize : 0);
  function copy(name, option) {
    const dest = path.join(tmp, name);
    const report = restore(snapshot, dest, before.sha256, option);
    assert.equal(report.sessions, option ? 0 : 2);
    return path.join(dest, 'data');
  }

  const upgraded = copy('upgraded');
  const { alice, bob, keys, request, pending, chunkSize } = state;
  let completedFile;
  await serve(root, upgraded, async api => {
    const pair = await checkHistory(api, current, state);
    assert.equal((await api('POST', 'messages', alice.token, state.body)).id, 2);
    const { id, offset } = await api('POST', upload, alice.token, request);
    assert.equal(id === state.id, checkpoints);
    assert.equal(offset, checkpoints ? chunkSize : 0);
    for (let n = offset; n < request.size; n += chunkSize) {
      const piece = pending.ct.slice(n, n + chunkSize);
      const ack = await api('PUT', upload + '?id=' + id + '&offset=' + n, alice.token, piece);
      assert.equal(ack.offset, n + piece.byteLength);
    }
    assert.ok(fs.readFileSync(path.join(upgraded, 'attachments', id)).equals(Buffer.from(pending.ct)));
    const reply = { to:'alice', clientId:randomUUID(), keys,
      ...await current.encryptMessage(pair, 'bob', 'alice', '升级后的回复') };
    assert.equal((await api('POST', 'messages', bob.token, reply)).id, 3);

    // Bind the completed upload to the original clientId, even if the file ID changed.
    const { privateKey } = await current.unwrapIdentity(alice.blob, 'alice', alice.password);
    const sender = await current.derivePairBase(privateKey, state.bobKey);
    const attachment = { id, key:pending.key, iv:pending.iv, name:'续传样本.bin',
      type:'application/octet-stream', size:state.pendingBytes.length };
    const message = { to:'bob', clientId:request.clientId, keys, file:id,
      ...await current.encryptMessage(sender, 'alice', 'bob', '', { attachment }) };
    assert.equal((await api('POST', 'messages', alice.token, message)).id, 4);
    completedFile = id;
  });
  await serve(root, upgraded, async api => {
    await checkHistory(api, legacy, state, completedFile);
    const event = await api('POST', 'messages/recall', alice.token, { id:4, clientId:request.clientId });
    assert.equal(event.recalledId, 4);
    await api('GET', 'files?message=4', bob.token, undefined, 404);
  });
  await serve(root, upgraded, async api => {
    // Clients without recall support may still have the original message ID cached.
    assert.deepEqual((await sync(api, bob.token)).messages.map(m => m.id), [1,2,3]);
    await api('GET', 'files?message=4', bob.token, undefined, 404);
    assert.ok(!fs.existsSync(path.join(upgraded, 'attachments', completedFile)));
    const { messages } = await api('GET', 'messages?revision=&recalls=1&since=4', bob.token);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].recalledId, 4);
    assert.equal(messages[0].clientId, request.clientId);
    assert.equal(messages[0].file, undefined);
  });
  await serve(root, copy('fresh', '--drop-sessions'), async api => {
    const fresh = { ...state };
    for (const name of members) {
      await api('GET', 'users', state[name].token, undefined, 401);
      fresh[name] = { ...state[name], token:await login(api, current, name, state[name]) };
    }
    await checkHistory(api, current, fresh);
    // The isolated restore still has the pre-upgrade upload state.
    const { id, offset } = await api('POST', upload, fresh.alice.token, request);
    assert.equal(id === state.id, checkpoints);
    assert.equal(offset, trial.uploads.confirmedBytes);
  });
  // Roll back to a separate, pre-upgrade copy. Never run old code on new writes.
  await serve(old, copy('rollback'), api => checkHistory(api, legacy, state));
  assert.deepEqual(backup.verify(snapshot, before.sha256), before);
  console.log('v' + version + ' → current → v' + version + ' OK, resumed at', trial.uploads.confirmedBytes, 'bytes');
}

for (const release of releases) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qclb-released-upgrade-'));
  try { await exercise(tmp, ...release); }
  finally { fs.rmSync(tmp, { recursive:true, force:true }); }
}
