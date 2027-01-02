import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { create, verify, rehearse } from '../tools/backup.mjs';

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qclb-startup-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  return root;
}

function refused(dir, reason, settings = {}, cwd = process.cwd()) {
  const result = spawnSync(process.execPath, ['server.js'], { cwd, encoding:'utf8', timeout:5000,
    env:{ HOST:'127.0.0.1', PORT:'0', QCLB_DATA_DIR:dir, ...settings } });
  assert.equal(result.status, 1, result.error?.message);
  assert.match(result.stderr, reason);
  assert.doesNotMatch(result.stdout + result.stderr, /listening on|private-test-value/);
}

function writeOldFile(dir, subdir, name) {
  const folder = path.join(dir, subdir);
  fs.mkdirSync(folder, { recursive:true });
  const file = path.join(folder, name);
  fs.writeFileSync(file, 'private-test-value');
  fs.utimesSync(file, new Date(0), new Date(0));
  return file;
}

test('a missing database does not orphan old ciphertext, discard upload checkpoints or overwrite a pending save', t => {
  const root = temporary(t);
  for (const [folder, name] of [['attachments', randomUUID()], ['upload-progress', randomUUID() + '.json'],
                               ['', 'db.json.tmp']]) {
    const dir = path.join(root, randomUUID());
    const file = writeOldFile(dir, folder, name);
    refused(dir, /缺少 db.json/);
    assert.deepEqual(fs.readdirSync(dir), [folder || name]);
    assert.equal(fs.readFileSync(file, 'utf8'), 'private-test-value');
  }
});

test('invalid database input stops before upload recovery and never prints the JSON', t => {
  const dir = temporary(t);
  const file = writeOldFile(dir, 'upload-progress', randomUUID() + '.json');
  const base = { users:{ alice:{}, bob:{} }, sessions:{}, messages:[], nextId:1 };
  const msg = { id:1, from:'alice', to:'bob', ts:Date.now() };
  for (const bytes of ['private-test-value', 'null', '{}', JSON.stringify({ ...base, reads:[] }),
    JSON.stringify({ ...base, messages:[msg] }),
    JSON.stringify({ ...base, messages:[msg, msg], nextId:2 }),
    JSON.stringify({ ...base, messages:[{ ...msg, ts:null }], nextId:2 }),
    JSON.stringify({ ...base, messages:[{ ...msg, group:'absent' }], nextId:2 })]) {
    const db = path.join(dir, 'db.json');
    fs.writeFileSync(db, bytes);
    refused(dir, /db\.json/);
    assert.equal(fs.readFileSync(db, 'utf8'), bytes);
    assert.equal(fs.readFileSync(file, 'utf8'), 'private-test-value');
    assert.ok(!fs.existsSync(path.join(dir, 'attachments')));
  }
});

test('invalid attachment references stop startup before orphan and checkpoint cleanup', t => {
  const dir = temporary(t);
  const id = randomUUID();
  const orphan = writeOldFile(dir, 'attachments', id);
  const progress = writeOldFile(dir, 'upload-progress', id + '.json');
  const db = path.join(dir, 'db.json');
  const msg = { id:1, from:'alice', to:'bob', ts:Date.now() };
  for (const fields of [{ fileVersion:2 }, { file:'' }, { file:false }, { file:null }, { file:0 },
    { file:[id] }, { file:'invalid' }, { file:id, fileVersion:'2' }, { file:id, fileVersion:3 }]) {
    const raw = JSON.stringify({ users:{ alice:{}, bob:{} }, sessions:{}, nextId:2,
      messages:[{ ...msg, ...fields }] });
    fs.writeFileSync(db, raw);
    refused(dir, /附件引用/);
    assert.equal(fs.readFileSync(db, 'utf8'), raw);
    for (const file of [orphan, progress]) assert.equal(fs.readFileSync(file, 'utf8'), 'private-test-value');
  }
});

test('startup and backup enforce sender-scoped retry IDs before checkpoint cleanup', async t => {
  const root = temporary(t), dir = path.join(root, 'source'), snapshot = path.join(root, 'backup');
  const old = writeOldFile(dir, 'upload-progress', randomUUID() + '.json');
  const db = path.join(dir, 'db.json');
  const group = 'g:' + randomUUID();
  const data = { users:{ alice:{}, bob:{}, carol:{} }, sessions:{}, nextId:8,
    groups:{ [group]:{ group, members:['alice','bob'], version:1 } } };
  const legacy = { from:'alice', to:'bob', ts:Date.now() };
  const msg = { ...legacy, id:1, clientId:randomUUID() };
  const retry = { ...msg, id:3, to:'carol' };
  for (const messages of [
    [msg, retry], [msg, { ...retry, recalledId:2 }],
    [msg, { ...retry, to:undefined, group, version:1 }],
    // A recall can precede the retry, even when the retry targets a group.
    [{ ...msg, id:2, recalledId:1 }, { ...retry, to:undefined, group, version:1 }],
    ...[null, '', 'private-test-value', [msg.clientId]].map(clientId => [{ ...msg, clientId }]),
  ]) {
    const raw = JSON.stringify({ ...data, messages });
    fs.writeFileSync(db, raw);
    assert.throws(() => create(dir, snapshot), /客户端消息编号/);
    assert.ok(!fs.existsSync(snapshot));
    refused(dir, /客户端消息编号/);
    assert.equal(fs.readFileSync(db, 'utf8'), raw);
    assert.equal(fs.readFileSync(old, 'utf8'), 'private-test-value');
  }
  // Identical IDs from distinct senders and older ID-less rows must survive startup.
  const messages = [msg, { ...retry, from:'bob' }, { ...legacy, id:4 }, { ...legacy, id:5 }];
  fs.writeFileSync(db, JSON.stringify({ ...data, messages }));
  const copy = create(dir, snapshot);
  assert.equal(verify(snapshot, copy.sha256).messages, messages.length);
  const trial = await rehearse(snapshot, copy.sha256, 0);
  assert.equal(trial.after.messages, messages.length);
});

test('group history validates original recipients independently of current membership', async t => {
  const root = temporary(t), dir = path.join(root, 'source'), snapshot = path.join(root, 'backup');
  const old = writeOldFile(dir, 'upload-progress', randomUUID() + '.json');
  const db = path.join(dir, 'db.json'), group = 'g:' + randomUUID();
  const data = { users:{ alice:{}, bob:{}, carol:{}, dana:{} }, sessions:{}, nextId:4,
    groups:{ [group]:{ group, members:['alice','carol','dana'], version:4,
      joined:{ alice:1, carol:2, dana:4 } } } };
  const boxes = ['alice','bob','dana'].map(to => ({ to }));
  const msg = { id:1, from:'bob', group, version:1, ts:Date.now(), boxes };
  const recall = { ...msg, id:3, recalledId:2 };
  for (const fields of [
    { boxes:undefined }, { boxes:{} }, { boxes:[null, boxes[1]] }, { boxes:[boxes[1]] },
    { boxes:[boxes[0], boxes[2]] }, { boxes:[...boxes, boxes[1]] },
    { boxes:[boxes[1], { to:['alice'] }] }, { boxes:[boxes[1], { to:'private-test-value' }] },
    { id:3, recalledId:2, boxes:[boxes[1], boxes[1]] },
    { version:'1' }, { version:0 }, { version:5 }, { group:[group] },
  ]) {
    const raw = JSON.stringify({ ...data, messages:[{ ...msg, ...fields }] });
    fs.writeFileSync(db, raw);
    assert.throws(() => create(dir, snapshot), /群消息/);
    assert.ok(!fs.existsSync(snapshot));
    refused(dir, /群消息/);
    assert.equal(fs.readFileSync(db, 'utf8'), raw);
    assert.equal(fs.readFileSync(old, 'utf8'), 'private-test-value');
  }
  // Bob left, Carol joined later and Dana rejoined. Keep the old audience intact.
  fs.writeFileSync(db, JSON.stringify({ ...data, messages:[msg, recall] }));
  const copy = create(dir, snapshot);
  assert.equal((await rehearse(snapshot, copy.sha256, 0)).after.messages, 2);
});

test('startup and offline backup reject ambiguous recall positions before modifying data', t => {
  const root = temporary(t), dir = path.join(root, 'source'), snapshot = path.join(root, 'backup');
  fs.mkdirSync(dir);
  const dbFile = path.join(dir, 'db.json');
  const old = writeOldFile(dir, 'upload-progress', randomUUID() + '.json');
  const msg = { id:1, from:'alice', to:'bob', ts:Date.now() };
  const notice = { ...msg, id:4, recalledId:2 };
  const data = { users:{ alice:{}, bob:{} }, sessions:{}, nextId:7 };
  for (const messages of [
    ...[0, -1, 1.5, '2', null, 4, 5].map(recalledId => [{ ...notice, recalledId }]),
    [msg, { ...notice, recalledId:1 }],
    [notice, { ...notice, id:5 }],
    [notice, { ...notice, id:6, recalledId:4 }],
  ]) {
    const raw = JSON.stringify({ ...data, messages });
    fs.writeFileSync(dbFile, raw);
    assert.throws(() => create(dir, snapshot), /撤回/);
    assert.ok(!fs.existsSync(snapshot));
    refused(dir, /撤回/);
    assert.equal(fs.readFileSync(dbFile, 'utf8'), raw);
    assert.equal(fs.readFileSync(old, 'utf8'), 'private-test-value');
  }
  // Out-of-order recalls and gaps from retention remain valid.
  fs.writeFileSync(dbFile, JSON.stringify({ ...data, messages:[notice, { ...notice, id:6, recalledId:1 }] }));
  const copy = create(dir, snapshot);
  assert.equal(verify(snapshot, copy.sha256).messages, 2);
});

test('the original snapshot and unfinished restore directories cannot become live stores', t => {
  const dir = temporary(t);
  const source = path.join(dir, 'source'), copy = path.join(dir, 'backup');
  fs.mkdirSync(source);
  const bytes = JSON.stringify({ users:{}, sessions:{}, messages:[], nextId:1 });
  fs.writeFileSync(path.join(source, 'db.json'), bytes);
  const expected = create(source, copy);
  refused(copy, /缺少 db.json/);
  refused(path.join(copy, 'data'), /不能直接启动备份/);
  if (process.platform !== 'win32') {
    const link = path.join(dir, 'linked');
    fs.symlinkSync(path.join(copy, 'data'), link);
    refused(link, /不能直接启动备份/);
  }
  assert.deepEqual(verify(copy, expected.sha256), expected);
  const trial = path.join(dir, 'trial');
  fs.mkdirSync(trial);
  const incomplete = fs.mkdtempSync(path.join(trial, '.incomplete-'));
  fs.writeFileSync(path.join(incomplete, 'db.json'), bytes);
  refused(trial, /缺少 db.json/);
  refused(incomplete, /恢复尚未完成/);
  refused(path.join(trial, 'data'), /恢复尚未完成/);
  assert.deepEqual(fs.readdirSync(incomplete), ['db.json']);
  assert.deepEqual(fs.readdirSync(trial), [path.basename(incomplete)]);
});

test('an existing deployment can require a database even on an empty or unmounted volume', t => {
  const root = temporary(t);
  const dir = path.join(root, 'unmounted');
  refused(dir, /QCLB_REQUIRE_DB/, { QCLB_REQUIRE_DB:'1' });
  refused(dir, /QCLB_REQUIRE_DB/, { QCLB_REQUIRE_DB:'yes' });
  assert.ok(!fs.existsSync(dir));
  fs.mkdirSync(dir);
  refused(dir, /QCLB_REQUIRE_DB/, { QCLB_REQUIRE_DB:'1' });
  assert.deepEqual(fs.readdirSync(dir), []);
});

function webFixture(t) {
  const root = temporary(t);
  for (const name of ['package.json', 'server.js']) fs.copyFileSync(name, path.join(root, name));
  const web = path.join(root, 'public');
  fs.mkdirSync(web);
  return { root, web };
}

test('invalid registration secret files stop startup before creating data or disclosing the secret', t => {
  const { root, web } = webFixture(t);
  const dir = path.join(root, 'data');
  const file = path.join(root, 'private-test-value');
  const reject = (name, extra = {}) => refused(dir, /QCLB_INVITE_FILE/, { QCLB_INVITE_FILE:name, ...extra }, root);
  reject('');
  reject(file);
  reject(root);
  for (const value of ['', ' ', 'a\nb', 'a\n\n', 'a\0', ' a', 'a ', 'a'.repeat(4097), Buffer.from([0xff])]) {
    fs.writeFileSync(file, value);
    reject(file);
  }
  fs.writeFileSync(file, 'private-test-value');
  reject(file, { QCLB_INVITE:'private-test-value' });
  const exposed = path.join(web, 'invite');
  fs.copyFileSync(file, exposed);
  reject(exposed);
  if (process.platform !== 'win32') {
    const link = path.join(root, 'link');
    fs.symlinkSync(exposed, link);
    reject(link);
  }
  assert.ok(!fs.existsSync(dir));
  fs.mkdirSync(dir);
  const backedUp = path.join(dir, 'invite');
  fs.copyFileSync(file, backedUp);
  reject(backedUp);
  assert.deepEqual(fs.readdirSync(dir), ['invite']);
});

test('a registration secret file gates registration without disclosing its content', async t => {
  const { root } = webFixture(t);
  const dir = path.join(root, 'data');
  const file = path.join(root, 'invite');
  const invite = 'private-test-value';
  fs.writeFileSync(file, invite + '\r\n');
  const service = spawn(process.execPath, ['server.js'], { cwd:root,
    env:{ HOST:'127.0.0.1', PORT:'0', QCLB_DATA_DIR:dir, QCLB_INVITE_FILE:file } });
  const exit = once(service, 'exit');
  try {
    const [line] = await once(createInterface({ input:service.stdout }), 'line', { signal:AbortSignal.timeout(5000) });
    const base = line.match(/http:\/\/127\.0\.0\.1:\d+/)[0];
    const config = await (await fetch(base + '/api/config')).json();
    assert.equal(config.inviteRequired, true);
    assert.doesNotMatch(line + JSON.stringify(config), /private-test-value/);
    const pubKey = generateKeyPairSync('ec', { namedCurve:'prime256v1' }).publicKey.export({ format:'jwk' });
    const account = { username:'alice', auth:randomBytes(32).toString('base64'), pubKey };
    for (const [code, status] of [[undefined, 403], ['wrong', 403], [invite, 200]]) {
      const response = await fetch(base + '/api/register', { method:'POST', headers:{ 'Content-Type':'application/json' },
        body:JSON.stringify({ ...account, invite:code }) });
      assert.equal(response.status, status);
      assert.doesNotMatch(await response.text(), /private-test-value/);
    }
    assert.doesNotMatch(fs.readFileSync(path.join(dir, 'db.json'), 'utf8'), /private-test-value/);
  } finally {
    service.kill();
    await exit;
  }
});

test('data paths inside the public web root are refused before writes, including directory links', t => {
  const { root, web } = webFixture(t);
  refused(path.join(web, 'missing', 'data'), /public 目录之外/, {}, root);
  if (process.platform !== 'win32') {
    const dir = path.join(root, 'private');
    fs.mkdirSync(dir);
    fs.symlinkSync(web, path.join(dir, 'attachments'));
    refused(dir, /public 目录之外/, {}, root);
    refused(path.join(dir, 'attachments', 'subfolder'), /public 目录之外/, {}, root);
  }
  assert.deepEqual(fs.readdirSync(web), []);
});

test('static files stay within the web directory', { skip:process.platform === 'win32' }, async t => {
  const { root, web } = webFixture(t);
  const dir = path.join(root, 'private');
  fs.writeFileSync(path.join(web, 'index.html'), 'ok');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'personal'), 'private-test-value');
  fs.symlinkSync(dir, path.join(web, 'external'));
  const service = spawn(process.execPath, ['server.js'], { cwd:root,
    env:{ HOST:'127.0.0.1', PORT:'0', QCLB_DATA_DIR:dir } });
  const exit = once(service, 'exit');
  try {
    const lines = createInterface({ input:service.stdout });
    const [line] = await once(lines, 'line', { signal:AbortSignal.timeout(5000) });
    const base = line.match(/http:\/\/127\.0\.0\.1:\d+/)[0];
    assert.equal(await (await fetch(base)).text(), 'ok');
    for (const method of ['GET', 'HEAD']) {
      const response = await fetch(base + '/external/personal', { method });
      assert.equal(response.status, 403);
      assert.doesNotMatch(await response.text(), /private-test-value/);
    }
  } finally {
    service.kill();
    await exit;
  }
});

test('invalid time limits and port fail before startup can touch stored messages', t => {
  const dir = temporary(t);
  const db = path.join(dir, 'db.json');
  const bytes = JSON.stringify({ users:{ alice:{}, bob:{} }, sessions:{},
    messages:[{ id:1, from:'alice', to:'bob', ts:1 }], nextId:2 });
  fs.writeFileSync(db, bytes);
  for (const [name, inputs] of [
    ['QCLB_RETENTION_DAYS', ['-1', ' ', 'null', 'Infinity', '1e-1000', '0x10']],
    ['QCLB_SESSION_DAYS', ['0', 'private-test-value', '1e300', '-7', '', '1e-12']],
    ['PORT', ['65536', 'NaN', '1.2']],
  ]) {
    for (const input of inputs) {
      refused(dir, new RegExp(name), { [name]:input });
      assert.deepEqual(fs.readdirSync(dir), ['db.json']);
      assert.equal(fs.readFileSync(db, 'utf8'), bytes);
    }
  }
});
