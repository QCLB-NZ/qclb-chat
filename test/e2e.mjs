import { createHash, randomBytes, randomUUID } from 'node:crypto';
// 端到端测试：启动临时服务器，用与浏览器相同的 qcrypto.js 模拟 alice / bob / carol
// 运行：npm test
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { prepareLink, parseLink, unpackLink } from '../public/device-link.js';
import * as Q from '../public/qcrypto.js';
import { create as backup, rehearse, restore, verify } from '../tools/backup.mjs';
import { testTemporary } from './temporary.mjs';
import { testUploadRestarts } from './upload-restarts.mjs';
import { testLargeFiles } from './large-files.mjs';
import { testUploads } from './uploads.mjs';
import { testAlerts, alertClient } from './alerts.mjs';
import { testModeration } from './moderation.mjs';
import { testInvites } from './invites.mjs';
import { testLeave } from './leave.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qclb-test-'));
let BASE;
const INVITE = 'test-invite-123';

let passed = 0, failed = 0;
function check(name, cond) {
  if (cond) { passed++; console.log('  ✅', name); } else { failed++; console.log('  ❌', name); }
}

async function api(method, p, body, token) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = await fetch(BASE + p, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}

let server;
const dbFile = path.join(dataDir, 'db.json');
async function start(experimentalMls = false, fileMiB = 8, rootData = dataDir) {
  server = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', QCLB_DATA_DIR: rootData,
      QCLB_REQUIRE_DB:rootData === dataDir ? '0' : '1',
      QCLB_MAX_FILE_MIB:String(fileMiB), QCLB_INVITE_FILE:undefined, QCLB_INVITE: INVITE, QCLB_RETENTION_DAYS: '30', QCLB_EXPERIMENTAL_MLS: experimentalMls ? '1' : '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  await new Promise((resolve, reject) => {
    let output = '';
    server.stdout.on('data', d => {
      output += d;
      const match = output.match(/listening on (http:\/\/127\.0\.0\.1:\d+) /);
      if (match) { BASE = match[1]; resolve(); }
    });
    server.once('error', reject);
    server.once('exit', c => reject(new Error('server exited ' + c)));
  });
}
async function stop() {
  if (!server || server.exitCode !== null || server.signalCode) return;
  await new Promise(resolve => {
    server.once('exit', resolve);
    server.kill();
  });
}

// 模拟一个客户端
async function makeClient(username, password) {
  const id = await Q.generateIdentity();
  const blob = await Q.wrapIdentity(id.privateKey, id.pubJwk, username, password);
  const auth = await Q.deriveAuth(username, password);
  return { username, password, blob, auth, pubJwk: id.pubJwk, priv: null, token: null };
}

// Short substrings such as A1B2 also occur in valid Base64. Include punctuation
// outside both Base64 alphabets and test full texts as well as distinct excerpts.
const markers = ['#A1B2!private-message', '#ZZ-9!private-answer'];
const SECRET_1 = 'Hello Bob，这是一条机密消息 ' + markers[0];
const SECRET_2 = '收到，绝密回复 ' + markers[1] + ' 🔐';
const hasText = data => [SECRET_1, SECRET_2, ...markers, '这是一条机密消息', '收到，绝密回复']
  .some(needle => data.includes(needle));
const PASSWORDS = ['alice-pass-very-secret', 'bob-pass-very-secret', 'carol-pass-very-secret'];

try {
  await start();
  console.log('\n[1] 注册');
  const alice = await makeClient('alice', PASSWORDS[0]);
  const bob = await makeClient('bob', PASSWORDS[1]);
  const carol = await makeClient('carol', PASSWORDS[2]);

  let r = await api('POST', '/api/register', { username: 'alice', auth: alice.auth, pubKey: alice.pubJwk, invite: 'wrong' });
  check('邀请码错误被拒 (403)', r.status === 403);
  for (const c of [alice, bob, carol]) {
    r = await api('POST', '/api/register', { username: c.username, auth: c.auth, pubKey: c.pubJwk, invite: INVITE });
    check(`注册 ${c.username}`, r.status === 200);
  }
  r = await api('POST', '/api/register', { username: 'alice', auth: alice.auth, pubKey: alice.pubJwk, invite: INVITE });
  check('重复用户名被拒 (409)', r.status === 409);
  r = await api('POST', '/api/register', { username: 'dave', auth: alice.auth, pubKey: { ...alice.pubJwk, d: alice.pubJwk.x }, invite: INVITE });
  check('携带私钥字段 d 的 JWK 被拒', r.status === 400);
  r = await api('POST', '/api/register', { username: 'eve', auth: alice.auth, pubKey: { ...alice.pubJwk, y: alice.pubJwk.x }, invite: INVITE });
  check('不在曲线上的公钥被拒', r.status === 400);

  console.log('\n[2] 登录');
  r = await api('POST', '/api/login', { username: 'alice', auth: await Q.deriveAuth('alice', 'wrong-password') });
  check('错误口令登录失败 (401)', r.status === 401);
  r = await api('GET', '/api/users');
  check('未登录访问公钥目录 401', r.status === 401);
  for (const c of [alice, bob, carol]) {
    r = await api('POST', '/api/login', { username: c.username, auth: c.auth });
    c.token = r.data.token;
    check(`登录 ${c.username}`, r.status === 200 && typeof c.token === 'string');
    c.priv = (await Q.unwrapIdentity(c.blob, c.username, c.password)).privateKey;
  }
  let unwrapFailed = false;
  try { await Q.unwrapIdentity(alice.blob, 'alice', 'bad-password'); } catch { unwrapFailed = true; }
  let mismatch = false;
  try { await Q.unwrapIdentity({ ...alice.blob, pub:bob.pubJwk }, 'alice', alice.password); }
  catch (err) { mismatch = err.message.includes('公钥与私钥不匹配'); }
  check('拒绝公私钥不匹配的备份', mismatch);
  const local = { privateKey:alice.priv, pubJwk:alice.pubJwk };
  const box = await Q.sealSnapshot(local, 'alice', [SECRET_1]);
  check('本机缓存加密往返', !box.includes(SECRET_1) && (await Q.openSnapshot(local, 'alice', box))[0] === SECRET_1);
  const damaged = JSON.parse(box);
  damaged.ct = (damaged.ct[0] === 'A' ? 'B' : 'A') + damaged.ct.slice(1);
  for (const [label, identity, account, raw] of [
    ['其他账号', local, 'bob', box],
    ['不同私钥', {privateKey:bob.priv, pubJwk:bob.pubJwk}, 'alice', box],
    ['损坏缓存', local, 'alice', JSON.stringify(damaged)],
  ]) {
    let rejected = false;
    try { await Q.openSnapshot(identity, account, raw); } catch { rejected = true; }
    check(label + '无法解锁缓存', rejected);
  }
  check('错误口令无法解封本地私钥', unwrapFailed);

  console.log('\n[3] 公钥目录');
  r = await api('GET', '/api/users', null, alice.token);
  const dir = Object.fromEntries(r.data.users.map((u) => [u.username, u.pubKey]));
  check('目录包含 3 个用户', Object.keys(dir).length === 3);
  check('目录中 bob 公钥指纹与 bob 本地一致',
    (await Q.fingerprint(dir.bob)) === (await Q.fingerprint(bob.pubJwk)));
  check('目录不泄露口令哈希/盐', !JSON.stringify(r.data).includes('hash') && !JSON.stringify(r.data).includes('salt'));

  console.log('\n[4] 1:1 密文收发 + 长轮询');
  // bob 先挂起长轮询
  const bobPoll = api('GET', '/api/messages?since=0&wait=10', null, bob.token);
  await new Promise((res) => setTimeout(res, 300));
  const aBase = await Q.derivePairBase(alice.priv, dir.bob);
  const enc1 = await Q.encryptMessage(aBase, 'alice', 'bob', SECRET_1);
  const t0 = Date.now();
  r = await api('POST', '/api/messages', { to: 'bob', ...enc1 }, alice.token);
  check('alice 发送密文', r.status === 200 && r.data.id === 1);
  const polled = await bobPoll;
  check(`bob 长轮询即时收到（${Date.now() - t0}ms）`, polled.data.messages.length === 1 && Date.now() - t0 < 2000);
  const m1 = polled.data.messages[0];
  check('服务器转发的记录只有密文字段', Object.keys(m1).sort().join(',') === 'ct,from,id,iv,salt,to,ts');
  const bBase = await Q.derivePairBase(bob.priv, dir.alice);
  check('bob 解密成功', (await Q.decryptMessage(bBase, m1)).t === SECRET_1);
  check('alice 能解密自己发出的消息', (await Q.decryptMessage(aBase, m1)).t === SECRET_1);

  const enc2 = await Q.encryptMessage(bBase, 'bob', 'alice', SECRET_2);
  await api('POST', '/api/messages', { to: 'alice', ...enc2 }, bob.token);
  r = await api('GET', '/api/messages?since=0', null, alice.token);
  check('alice 拉取到 2 条历史', r.data.messages.length === 2);
  check('alice 解密 bob 的回复', (await Q.decryptMessage(aBase, r.data.messages[1])).t === SECRET_2);
  r = await api('GET', '/api/messages?since=1', null, alice.token);
  check('since 增量拉取', r.data.messages.length === 1 && r.data.messages[0].id === 2);

  console.log('\n[5] 篡改与越权');
  const ctBytes = Q.b64dec(m1.ct); ctBytes[0] ^= 1;
  let bad = false;
  try { await Q.decryptMessage(bBase, { ...m1, ct: Q.b64enc(ctBytes) }); } catch { bad = true; }
  check('篡改密文 → 解密失败', bad);
  bad = false;
  try { await Q.decryptMessage(bBase, { ...m1, to: 'carol' }); } catch { bad = true; }
  check('篡改 from/to（AAD）→ 解密失败', bad);
  r = await api('GET', '/api/messages?since=0', null, carol.token);
  check('carol 拉不到 alice↔bob 的消息', r.data.messages.length === 0);
  bad = false;
  try { await Q.decryptMessage(await Q.derivePairBase(carol.priv, dir.alice), m1); } catch { bad = true; }
  check('carol 拿到密文也解不开', bad);
  r = await api('POST', '/api/messages', { to: 'nobody', ...enc1 }, alice.token);
  check('发给不存在的用户 404', r.status === 404);

  await stop();
  // Recreate the pre-group database layout with real users, sessions and ciphertext.
  const { groups, reads, invitations, ...legacy } = JSON.parse(fs.readFileSync(dbFile));
  fs.writeFileSync(dbFile, JSON.stringify(legacy));
  const trial = fs.mkdtempSync(path.join(os.tmpdir(), 'qclb-old-version-'));
  try {
    const target = path.join(trial, 'backup');
    const snapshot = backup(dataDir, target);
    const result = await rehearse(target, snapshot.sha256);
    check('旧版真实密文和会话通过离线升级演练，源库未改动', result.after.messages === 2 &&
      result.after.users === 3 && result.after.sessions === snapshot.sessions &&
      fs.readFileSync(dbFile, 'utf8') === JSON.stringify(legacy));
    const restored = path.join(trial, 'restored');
    restore(target, restored, snapshot.sha256);
    try {
      await start(false, 8, path.join(restored, 'data'));
      const feed = await api('GET', '/api/messages?revision=', null, bob.token);
      check('独立恢复目录启动后旧会话可解密双方历史，原库与原快照不变', feed.status === 200 &&
        feed.data.messages.length === 2 && (await Q.decryptMessage(bBase, feed.data.messages[0])).t === SECRET_1 &&
        (await Q.decryptMessage(bBase, feed.data.messages[1])).t === SECRET_2 &&
        verify(target, snapshot.sha256).messages === 2 && fs.readFileSync(dbFile, 'utf8') === JSON.stringify(legacy));
    } finally { await stop(); }
    const fresh = path.join(trial, 'require-login');
    const report = restore(target, fresh, snapshot.sha256, '--drop-sessions');
    try {
      await start(false, 8, path.join(fresh, 'data'));
      const former = await Promise.all([alice,bob,carol].map(c => api('GET', '/api/me', null, c.token)));
      check('选择恢复后重登时所有旧会话均失效，源备份仍包含原记录',
        former.every(res => res.status === 401) && report.sessions === 0 &&
        report.droppedSessions === snapshot.sessions && verify(target, snapshot.sha256).sessions === snapshot.sessions);
      const login = await api('POST', '/api/login', { username:'bob', auth:bob.auth });
      const feed = await api('GET', '/api/messages?revision=', null, login.data.token);
      check('恢复后原账号使用原凭据重新登录，仍可解密原历史',
        login.status === 200 && feed.status === 200 && feed.data.messages.length === 2 &&
        (await Q.decryptMessage(bBase, feed.data.messages[0])).t === SECRET_1);
    } finally { await stop(); }
  } finally { fs.rmSync(trial, { recursive:true, force:true }); }
  await start();
  const upgraded = await api('GET', '/api/messages?revision=', null, bob.token);
  check('旧库升级保留会话及单聊密文', upgraded.data.groups.length === 0 &&
    (await Q.decryptMessage(bBase, upgraded.data.messages[0])).t === SECRET_1);

  console.log('\n[v2] 群成员、附件和重试');
  const keys = Object.fromEntries(Object.entries(dir).map(([n,k]) => [n, k.x + '.' + k.y]));
  const group = 'g:' + randomUUID();
  const baseFor = name => Q.derivePairBase(alice.priv, dir[name]);
  async function updateGroup(version, members, actor = alice) {
    const meta = { group, version, members, from: 'alice' };
    const cipher = await Q.sealGroup(meta, members, baseFor, { title: SECRET_1 });
    return api('PUT', '/api/groups', { ...meta, keys, ...cipher }, actor.token);
  }
  const members = ['alice', 'bob', 'carol'];
  check('建群', (await updateGroup(1, members)).status === 200);
  check('非群主无法修改', (await updateGroup(2, members, bob)).status === 403);
  const meta = { group, version: 1, from: 'alice', clientId: randomUUID() };
  const context = 'qclb/file/v1|alice|' + meta.clientId;
  const { ct, ...attachment } = await Q.sealBytes(Buffer.from(SECRET_2), context);
  const upload = await fetch(BASE + '/api/files', {
    method: 'POST', headers: { Authorization: 'Bearer ' + alice.token }, body: ct,
  });
  const { id: file } = await upload.json();
  check('密文上传', upload.ok && !!file);
  if (process.platform !== 'win32') check('新数据库和附件使用私有文件权限',
    [dbFile, path.join(dataDir, 'attachments'), path.join(dataDir, 'attachments', file)]
      .every(item => (fs.statSync(item).mode & 0o077) === 0));
  const storedFile = fs.readFileSync(path.join(dataDir, 'attachments', file));
  check('过期清理前的附件与上传密文逐字节相同，且无正文片段',
    storedFile.equals(Buffer.from(ct)) && !hasText(storedFile));
  const body = { ...meta, keys, file, ...await Q.sealGroup(meta, members, baseFor, { attachment }) };
  const post = data => api('POST', '/api/messages', data, alice.token);
  const sent = await post(body);
  const { id } = sent.data;
  check('原样重试返回相同编号', sent.status === 200 && (await post(body)).data.id === id);
  check('更换密钥封装不能复用编号', (await post({ ...body, boxes: [] })).status === 409);
  const sync = async user => (await api('GET', '/api/messages?revision=', null, user.token)).data;
  const inbox = await sync(bob);
  const msg = inbox.messages.find(m => m.id === id);
  check('只返回当前成员的封装', !msg.boxes && msg.box.to === 'bob');
  const payload = await Q.openGroup(bBase, 'bob', msg);
  const download = () => fetch(BASE + '/api/files?message=' + id, {
    headers: { Authorization: 'Bearer ' + bob.token },
  });
  const bytes = await (await download()).arrayBuffer();
  check('群成员解密附件', Buffer.from(await Q.openBytes(payload.attachment, bytes, context)).toString() === SECRET_2);
  check('旧客户端仅收到单聊', !(await api('GET', '/api/messages', null, bob.token)).data.messages.some(m => m.group));
  await api('POST', '/api/read', { id }, bob.token);
  check('群主收到回执', (await sync(alice)).reads[group]?.bob === id);
  const recall = (user, id, clientId) => api('POST', '/api/messages/recall', { id, clientId }, user.token);
  const recallMeta = { ...meta, clientId: randomUUID() };
  const audio = await Q.sealBytes(Buffer.from('temporary voice data'), 'qclb/file/v1|alice|' + recallMeta.clientId);
  const { id: recallFile } = await (await fetch(BASE + '/api/files', {
    method:'POST', headers:{ Authorization:'Bearer ' + alice.token }, body: audio.ct,
  })).json();
  const recallBody = { ...recallMeta, keys, file:recallFile, ...await Q.sealGroup(recallMeta, members, baseFor,
    { t:'', attachment:{ id:recallFile, iv:audio.iv, key:audio.key, name:'temporary.webm' } }) };
  const recallId = (await post(recallBody)).data.id;
  check('收件方不能撤回群消息', (await recall(bob, recallId, recallMeta.clientId)).status === 404);
  check('客户端编号须与原消息一致', (await recall(alice, recallId, randomUUID())).status === 404);
  // Keep a pending receipt dirty while both immediate and delayed saves fail.
  const tmp = dbFile + '.tmp';
  fs.mkdirSync(tmp);
  try {
    await api('POST', '/api/read', { id }, carol.token);
    check('撤回落盘失败时保留原消息和附件', (await recall(alice, recallId, recallMeta.clientId)).status === 500 &&
      (await sync(carol)).messages.some(m => m.id === recallId && m.file === recallFile) &&
      fs.existsSync(path.join(dataDir, 'attachments', recallFile)));
    check('写盘失败拒绝变更', (await updateGroup(2, ['alice','carol'])).status === 500);
    await new Promise(resolve => setTimeout(resolve, 350));
    const state = await sync(alice);
    check('写盘失败保留群版本、回执和下载权限', state.groups[0].version === 1 &&
      state.reads[group].bob === id && (await download()).ok);
  } finally {
    fs.rmdirSync(tmp);
  }
  const persisted = () => JSON.parse(fs.readFileSync(dbFile));
  for (let n = 0; n < 50 && !persisted().reads[group]?.carol; n++) {
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  check('定时保存恢复后写入待保存回执', persisted().reads[group]?.carol === id &&
    persisted().groups[group].version === 1);
  check('移除成员', (await updateGroup(2, ['alice','carol'])).status === 200);
  check('清除离群成员回执', !(await sync(alice)).reads[group]?.bob);
  check('离群后无法下载', (await download()).status === 404);
  check('离群后无法已读', (await api('POST', '/api/read', { id }, bob.token)).status === 404);
  check('旧版本无法新发', (await post({ ...body, clientId: randomUUID(), file: undefined })).status === 409);

  check('重新入群', (await updateGroup(3, members)).status === 200);
  check('重入不恢复历史附件或消息', (await download()).status === 404 &&
    !(await sync(bob)).messages.some(m => m.id === id));
  check('重入者看不到旧已读位置，原成员仍可见', !(await sync(bob)).reads[group] &&
    (await sync(alice)).reads[group]?.carol === id);
  const recallFeed = async (user, since = 0, rev = '') => (await api('GET',
    '/api/messages?recalls=1&since=' + since + '&revision=' + encodeURIComponent(rev) + '&wait=' + (rev ? 2 : 0),
    null, user.token)).data;
  const beforeRecall = await recallFeed(carol);
  const waitingRecall = recallFeed(carol, recallId, beforeRecall.revision);
  const removed = await recall(alice, recallId, recallMeta.clientId);
  const notice = (await waitingRecall).messages[0];
  check('原收件人增量收到撤回事件且不含密文和成员名单', removed.status === 200 &&
    notice?.id > recallId && notice.recalledId === recallId && notice.group === group &&
    !notice.ct && !notice.file && !notice.box && !notice.boxes && !notice.audience);
  check('重新加入的成员看不到入群前的撤回事件', !(await recallFeed(bob)).messages.some(m => m.recalledId === recallId));
  check('旧版客户端跳过撤回消息和事件', !(await sync(carol)).messages.some(m => m.id === recallId || m.recalledId));
  check('重复撤回返回同一事件', (await recall(alice, recallId, recallMeta.clientId)).data.id === notice.id);
  check('发送重试不能恢复已撤回的内容', (await post(recallBody)).data.code === 'MESSAGE_RECALLED');
  check('已撤回附件撤销下载且删除文件', (await fetch(BASE + '/api/files?message=' + recallId, {
    headers:{ Authorization:'Bearer ' + carol.token },
  })).status === 404 && !fs.existsSync(path.join(dataDir, 'attachments', recallFile)));
  check('撤回后删除原始密文及封装', !fs.readFileSync(dbFile, 'utf8').includes(recallBody.ct) &&
    !fs.readFileSync(dbFile, 'utf8').includes(recallBody.boxes[0].ct));
  const pending = await fetch(BASE + '/api/files', {
    method: 'POST', headers: { Authorization: 'Bearer ' + alice.token }, body: ct,
  });
  const orphan = (await pending.json()).id;
  await stop();
  await start();
  check('重启保留已提交附件', (await fetch(BASE + '/api/files?message=' + id, {
    headers: { Authorization: 'Bearer ' + carol.token },
  })).ok);
  check('重启保留重入边界', (await download()).status === 404);
  check('重启不会向重入者暴露原回执', !(await sync(bob)).reads[group] &&
    (await sync(alice)).reads[group]?.carol === id);
  check('重启后保留撤回事件与去重依据', (await recallFeed(carol)).messages.filter(m => m.recalledId === recallId).length === 1 &&
    (await post(recallBody)).data.code === 'MESSAGE_RECALLED');
  check('重启后原样重试不重复落库', (await post(body)).data.id === id &&
    (await sync(alice)).messages.filter(m => m.id === id).length === 1);
  const direct = { to: 'bob', keys, clientId: randomUUID(), ...enc1 };
  const stale = await post({ ...direct, file: orphan });
  check('重启后明确告知客户端重新上传', stale.status === 409 && stale.data.code === 'UPLOAD_EXPIRED');
  await api('POST', '/api/read', { id }, carol.token);
  await stop();
  const snapshot = JSON.parse(fs.readFileSync(dbFile));
  snapshot.messages.find(m => m.id === 1).ts = Date.now() - 130000;
  snapshot.messages.find(m => m.id === id).ts = Date.now() - 31 * 86400000;
  const invalidSessions = [null, { u:'alice' }, { u:'alice', exp:'tomorrow' },
    { u:'alice', exp:String(Date.now()+3600000) }, { u:'missing', exp:Date.now()+3600000 }]
    .map(record => {
      const token = randomBytes(32).toString('base64url');
      const key = createHash('sha256').update(token).digest('hex');
      snapshot.sessions[key] = record;
      return { token, key };
    });
  fs.writeFileSync(dbFile, JSON.stringify(snapshot));
  const attachmentPath = name => path.join(dataDir, 'attachments', name);
  const past = new Date(Date.now() - 7200000);
  fs.utimesSync(attachmentPath(orphan), past, past);
  // An undeletable entry must not prevent cleanup of the following files.
  const blocked = attachmentPath('00000000-0000-0000-0000-000000000000');
  fs.mkdirSync(blocked);
  fs.utimesSync(blocked, past, past);
  await start();
  const oldResults = await Promise.all(invalidSessions.map(({ token }) => api('GET', '/api/me', null, token)));
  check('损坏的会话和不存在账号的会话在启动时失效并移除',
    oldResults.every(result => result.status === 401) &&
    invalidSessions.every(({ key }) => !Object.hasOwn(persisted().sessions, key)) &&
    (await api('GET', '/api/sessions', null, alice.token)).data.sessions.length === 1);
  check('过期密文、附件、回执一起清理', !(await sync(alice)).messages.some(m => m.id === id) &&
    !fs.existsSync(attachmentPath(file)) && !(await sync(alice)).reads[group]?.carol);
  check('单个附件清理失败后服务仍可用', fs.existsSync(blocked) &&
    (await api('GET', '/api/health')).status === 200);
  fs.rmdirSync(blocked);
  check('清理未提交的过期上传', !fs.existsSync(attachmentPath(orphan)));
  check('超时无法撤回', (await recall(alice, 1)).status === 409);
  const directRecallClientId = randomUUID();
  const directId = (await post({ ...direct, clientId:directRecallClientId })).data.id;
  await api('POST', '/api/read', { id:directId }, bob.token);
  const directNotice = await recall(alice, directId, directRecallClientId);
  check('单聊仅原参与者收到撤回记录', directNotice.status === 200 &&
    (await recallFeed(bob)).messages.some(m => m.recalledId === directId) &&
    !(await recallFeed(carol)).messages.some(m => m.recalledId === directId));
  check('撤回事件不产生新回执', (await api('POST', '/api/read', { id:directNotice.data.id }, bob.token)).status === 404);
  await stop();
  await start();
  check('撤回和重启不回退之前已读的位置', (await sync(alice)).reads.bob.bob === directId);
  await testUploads({ api, check, alice, bob, keys, base:BASE, pair:aBase, receiver:bBase, attachmentPath });
  await testUploadRestarts({ api, check, alice, bob, keys, pair:aBase, receiver:bBase, base:() => BASE,
    dataDir, start, stop });
  await testLargeFiles({ api, check, alice, bob, carol, keys, dir, sync, base:() => BASE, start, stop, dbFile });
  await testLeave({ api, check, alice, bob, carol, keys, dir, sync });
  await testAlerts({ api, check, alice, bob, carol, keys, dir, readDb:() => fs.readFileSync(dbFile, 'utf8') });
  await testModeration({ api, check, alice, bob, carol, keys, dir, sync, tmp,
    restart:async () => { await stop(); await start(); } });
  const inviteRevoked = await testInvites({ api, check, alice, bob, carol, keys, dir, sync, tmp, dbFile, start, stop });
  const alerts = alertClient(api);

  console.log('\n[会话] 多端登录、持久化和远程退出');
  async function signIn(client) {
    const result = await api('POST', '/api/login', { username:client.username, auth:client.auth });
    if (result.status !== 200) throw new Error('登录失败 ' + result.status);
    return result.data.token;
  }
  const sessions = async token => (await api('GET', '/api/sessions', null, token)).data.sessions;
  const revoke = (token, data) => api('POST', '/api/sessions/revoke', data, token);
  const aliceSecond = await signIn(alice);
  const bobSecond = await signIn(bob);
  const aliceSessions = await sessions(alice.token);
  const aliceOther = aliceSessions.find(s => !s.current);
  check('只显示本账号，标明本机，隐藏 token、哈希和 IP',
    aliceSessions.length === 2 && aliceSessions[0].current && aliceOther.id.length === 32 &&
    aliceSessions.every(s => Object.keys(s).sort().join(',') === 'createdAt,current,device,expiresAt,id') &&
    !JSON.stringify(aliceSessions).includes(aliceSecond));
  check('其他端看到相同的会话标识', (await sessions(aliceSecond))[0].id === aliceOther.id);
  check('拒绝退出当前登录', (await revoke(alice.token, { id:aliceSessions[0].id, auth:alice.auth })).status === 404);
  check('拒绝退出其他账号的会话', (await revoke(bob.token, { id:aliceOther.id, auth:bob.auth })).status === 404);
  check('远程退出需再次验证口令', (await revoke(alice.token, { id:aliceOther.id, auth:bob.auth })).status === 403);
  check('拒绝模糊的退出范围', (await revoke(alice.token, { id:aliceOther.id, others:true, auth:alice.auth })).status === 400);
  const alertPoll = alerts.poll((await alerts.issue(aliceSecond)).data.ticket, 0, 5);
  const otherPoll = api('GET', '/api/messages?since=999999&wait=5', null, aliceSecond);
  await new Promise(resolve => setTimeout(resolve, 100));
  const revokeTime = Date.now();
  const signout = await revoke(alice.token, { id:aliceOther.id, auth:alice.auth });
  check('退出指定会话立即终止在途轮询', signout.data.revoked === 1 &&
    (await otherPoll).status === 401 && Date.now() - revokeTime < 3000);
  check('远程退出一并停止后台提醒', (await alertPoll).status === 401);
  check('退出后无法继续 API 操作', (await api('GET', '/api/me', null, aliceSecond)).status === 401);
  const aliceThird = await signIn(alice);
  await signIn(alice);
  fs.mkdirSync(tmp);
  try {
    check('远程退出写盘失败时保留会话',
      (await revoke(alice.token, { others:true, auth:alice.auth })).status === 500 &&
      (await sessions(aliceThird)).length === 3);
  } finally { fs.rmdirSync(tmp); }
  check('一键退出其他会话并保留本机',
    (await revoke(alice.token, { others:true, auth:alice.auth })).data.revoked === 2 &&
    (await sessions(alice.token)).length === 1);
  await stop();
  await start();
  check('重启后退出状态仍有效，未波及其他账号',
    (await api('GET','/api/me',null,aliceThird)).status === 401 &&
    (await sessions(bobSecond)).length === 2);
  check('未经登录不可读取设备列表', (await api('GET', '/api/sessions')).status === 401);
  check('非对象 JSON 返回客户端错误',
    (await api('POST', '/api/sessions/revoke', [], alice.token)).status === 400);

  console.log('\n[关联] 短时设备关联与单次领取');
  const origin = 'https://chat.example';
  const trust = { bob: await Q.fingerprint(dir.bob) };
  const link = await prepareLink(origin, alice.blob, trust);
  const invite = parseLink(link.qr, origin);
  const claim = { id:invite.id };
  const relay = (action, data, token) => api('POST', '/api/links' + action, data, token);
  const receiver = await signIn(alice);
  const postLink = (data = link.request, token = alice.token) => relay('', data, token);
  check('二维码不携带备份，服务请求不包含二维码密钥或联系人指纹',
    !link.qr.includes(alice.blob.ct) && ![invite.key, alice.blob.ct, trust.bob].some(x => JSON.stringify(link.request).includes(x)));
  let otherOrigin = false;
  try { parseLink(link.qr, 'https://elsewhere.example'); } catch { otherOrigin = true; }
  check('拒绝跨站关联码', otherOrigin);
  check('拒绝失效的公钥和无效的加密参数',
    (await postLink({ ...link.request, publicKey:'old' })).status === 409 &&
    (await postLink({ ...link.request, iv:'bad' })).status === 400);
  const created = await postLink();
  check('关联有效期不超过 3 分钟', created.status === 200 && created.data.ttl > 0 && created.data.ttl <= 180000);
  check('关联密文不写入数据库', !fs.readFileSync(dbFile, 'utf8').includes(link.request.ct));
  check('未登录、发送方及其他账号不可领取',
    (await relay('/receive', claim)).status === 401 &&
    (await relay('/receive', claim, alice.token)).status === 404 &&
    (await relay('/receive', claim, bob.token)).status === 404);
  await relay('/cancel', claim, bob.token);
  check('其他账号不能取消关联', (await relay('/status', claim, alice.token)).data.active);
  const takes = await Promise.all([relay('/receive', claim, receiver), relay('/receive', claim, receiver)]);
  check('两个请求同时领取时只允许成功一次', takes.filter(x => x.status === 200).length === 1 &&
    takes.filter(x => x.status === 404).length === 1 && !(await relay('/status', claim, alice.token)).data.active);
  const transferred = takes.find(x => x.status === 200).data;
  const decoded = await unpackLink(invite, transferred);
  check('接收端复原封装备份和已记录的指纹', decoded.blob.ct === alice.blob.ct && decoded.known.bob === trust.bob);
  for (const altered of [{ ...invite, id:randomUUID() }, { ...invite, key:Q.b64enc(Q.randomBytes(32)) }]) {
    let rejected = false;
    try { await unpackLink(altered, transferred); } catch { rejected = true; }
    check('拒绝错误的关联编号或二维码密钥', rejected);
  }
  const nextLink = await prepareLink(origin, alice.blob, trust);
  const nextClaim = { id:nextLink.request.id };
  await postLink();
  await postLink(nextLink.request);
  check('新码取代旧码', (await relay('/receive', claim, receiver)).status === 404);
  await relay('/cancel', nextClaim, alice.token);
  check('取消后无法领取', (await relay('/receive', nextClaim, receiver)).status === 404);
  await postLink(link.request, receiver);
  await api('POST', '/api/logout', null, receiver);
  check('签发端退出后旧码失效', (await relay('/receive', claim, alice.token)).status === 404);
  await postLink();
  const originalAlert = (await alerts.issue(alice.token)).data.ticket;
  await stop();
  await start();
  check('服务重启清空临时提醒授权', (await alerts.poll(originalAlert)).status === 401);
  const liveGone = await testTemporary({ api, check, start, stop, alice, bob, carol, bobSecond, signIn,
    keys, readDb:() => fs.readFileSync(dbFile, 'utf8') });
  const beforeKey = (await alerts.issue(bob.token)).data.ticket;
  check('服务重启清空临时关联', !(await relay('/status', claim, alice.token)).data.active);
  const bobLink = await prepareLink(origin, bob.blob, {});
  check('换钥前可生成关联码', (await postLink(bobLink.request, bob.token)).status === 200);

  console.log('\n[6] 换钥');
  const newId = await Q.generateIdentity();
  check('密钥版本不符时不覆盖公钥',
    (await api('PUT', '/api/keys', { auth:bob.auth, pubKey:newId.pubJwk, previous:'stale' }, bob.token)).status === 409);
  fs.mkdirSync(tmp);
  try {
    check('换钥落盘失败时保留旧公钥和会话',
      (await api('PUT', '/api/keys', { auth:bob.auth, pubKey:newId.pubJwk, previous:keys.bob }, bob.token)).status === 500 &&
      (await api('GET', '/api/me', null, bobSecond)).data.pubKey.x === dir.bob.x);
  } finally { fs.rmdirSync(tmp); }
  check('换钥未落盘时保留已接受的临时会话', !await liveGone());
  check('换钥未落盘时保留原提醒授权', (await alerts.poll(beforeKey)).status === 200);
  r = await api('PUT', '/api/keys', { auth: await Q.deriveAuth('bob', 'x-wrong-x'), pubKey: newId.pubJwk }, bob.token);
  check('换钥需要正确口令', r.status === 401);
  r = await api('PUT', '/api/keys', { auth: bob.auth, pubKey: newId.pubJwk }, bob.token);
  check('换钥成功后立即终止临时会话', await liveGone());
  check('身份换钥后停止当前设备的提醒授权', (await alerts.poll(beforeKey)).status === 401);
  check('现有成员换钥后取消未处理邀请', await inviteRevoked());
  check('bob 换钥成功', r.status === 200);
  check('换钥后清理当前设备签发的旧码',
    !(await relay('/status', { id:bobLink.request.id }, bob.token)).data.active);
  check('换钥后其他会话全部失效', (await api('GET','/api/me',null,bobSecond)).status === 401 &&
    (await sessions(bob.token)).length === 1);
  check('换钥后拒绝旧单聊密钥', (await post(direct)).status === 409);
  check('换钥后拒绝旧群封装', (await post({ ...body, version: 3, file: undefined,
    clientId: randomUUID() })).status === 409);
  check('换钥后拒绝旧群资料密钥', (await updateGroup(4, members)).status === 409);
  const updatedBase = await Q.derivePairBase(alice.priv, newId.pubJwk);
  const updated = await post({ ...direct, keys: { ...keys, bob: newId.pubJwk.x + '.' + newId.pubJwk.y },
    ...await Q.encryptMessage(updatedBase, 'alice', 'bob', SECRET_1) });
  const latest = (await sync(bob)).messages.find(m => m.id === updated.data.id);
  check('更新密钥后可收发单聊', (await Q.decryptMessage(
    await Q.derivePairBase(newId.privateKey, dir.alice), latest)).t === SECRET_1);
  r = await api('GET', '/api/users', null, alice.token);
  const newBobPub = r.data.users.find((u) => u.username === 'bob').pubKey;
  check('目录中 bob 指纹已变化（客户端 TOFU 可检测）',
    (await Q.fingerprint(newBobPub)) !== (await Q.fingerprint(dir.bob)));

  console.log('\n[7] 安全头 & 注销');
  r = await api('GET', '/');
  check('首页带 CSP 且禁止内联脚本', (r.headers.get('content-security-policy') || '').includes("script-src 'self'"));
  check('仅允许本站使用麦克风', r.headers.get('permissions-policy') === 'camera=(), microphone=(self), geolocation=()');
  check('音频只播放本地对象地址', r.headers.get('content-security-policy').includes('media-src blob:;'));
  r = await api('GET', '/..%2fserver.js');
  check('路径穿越被拦截', r.status === 403 || r.status === 404);
  await api('POST', '/api/logout', null, carol.token);
  r = await api('GET', '/api/me', null, carol.token);
  check('注销后 token 失效', r.status === 401);

  console.log('\n[8] 服务器数据库无明文');
  await new Promise((res) => setTimeout(res, 500)); // 等待落盘
  const dbText = fs.readFileSync(path.join(dataDir, 'db.json'), 'utf8');
  const encoded = Buffer.from([3, 80, 118]).toString('base64');
  check('合法编码中出现短串不会误判，独立正文片段仍能检出',
    encoded === 'A1B2' && !hasText(encoded) && markers.every(part => hasText(JSON.stringify({ part }))));
  const clients = [alice, bob, carol];
  check('db.json 中没有正文或测试片段', !hasText(dbText));
  check('db.json 中没有任何测试口令', PASSWORDS.every(value => !dbText.includes(value)));
  check('db.json 中没有原始会话令牌', clients.every(client => !dbText.includes(client.token)));
  check('db.json 中没有原始登录凭据', clients.every(client => !dbText.includes(client.auth)));
  check('db.json 中没有私钥字段或任一客户端的封装备份',
    !/"d"\s*:/.test(dbText) && clients.every(client => !dbText.includes(client.blob.ct)));
  await stop();
  const currentTrial = fs.mkdtempSync(path.join(os.tmpdir(), 'qclb-current-version-'));
  try {
    const target = path.join(currentTrial, 'backup');
    const snapshot = backup(dataDir, target);
    const result = await rehearse(target, snapshot.sha256, 0);
    check('混合群聊、回执、撤回与换钥数据能通过完整备份及升级演练',
      result.after.groups > 0 && result.after.messages === snapshot.messages &&
      result.after.attachments === snapshot.attachments && fs.readFileSync(dbFile, 'utf8') === dbText);
  } finally { fs.rmSync(currentTrial, { recursive:true, force:true }); }
} catch (e) {
  failed++;
  console.error('测试异常：', e);
} finally {
  await stop();
  fs.rmSync(dataDir, { recursive: true, force: true });
  console.log(`\n结果：${passed} 通过，${failed} 失败`);
  process.exit(failed ? 1 : 0);
}
