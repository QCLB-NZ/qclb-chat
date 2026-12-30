import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { create, verify, rehearse, restore } from '../tools/backup.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qclb-backup-test-'));
  t.after(() => fs.rmSync(dir, { recursive:true, force:true }));
  const root = path.join(dir, 'source');
  const dest = path.join(dir, 'snapshot');
  const files = path.join(root, 'attachments');
  fs.mkdirSync(files, { recursive:true });
  const now = Date.now();
  const file = randomUUID();
  const contents = {
    users:{ alice:{ salt:'private-test-value' }, bob:{} },
    sessions:{ expired:{ u:'bob', exp:now - 5000 }, active:{ u:'alice', exp:now + 3600000 } },
    messages:[
      { id:1, from:'alice', to:'bob', ts:now - 3 * 86400000, file },
      { id:3, from:'bob', to:'alice', ts:now },
    ],
    nextId:4,
  };
  fs.writeFileSync(path.join(root, 'db.json'), JSON.stringify(contents));
  fs.writeFileSync(path.join(files, file), Buffer.alloc(64, 100));
  fs.mkdirSync(path.join(root, 'extra'));
  fs.writeFileSync(path.join(root, 'extra', 'other'), 'other private file');
  return { root, dest, file, files };
}

test('backup copies all files, preserves old data and rehearses retention only in scratch space', async t => {
  const { root, dest, file, files } = fixture(t);
  const before = fs.readFileSync(path.join(root, 'db.json'));
  const created = create(root, dest);
  assert.equal(created.files, 3);
  assert.deepEqual(verify(dest, created.sha256), created);
  const first = await rehearse(dest, created.sha256, 1);
  assert.equal(first.after.messages, 1);
  assert.equal(first.after.sessions, 1);
  assert.equal(first.after.attachments, 0);
  const keep = await rehearse(dest, created.sha256, 0);
  assert.equal(keep.after.messages, 2);
  assert.equal(keep.after.attachments, 1);
  assert.deepEqual(fs.readFileSync(path.join(root, 'db.json')), before);
  assert.deepEqual(fs.readFileSync(path.join(dest, 'data/db.json')), before);
  assert.ok(fs.existsSync(path.join(files, file)));
  assert.deepEqual(verify(dest, created.sha256), created);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(dest).mode & 0o077, 0);
    assert.equal(fs.statSync(path.join(dest, 'data/db.json')).mode & 0o077, 0);
  }
});

test('restore preserves pending invites even when dropping sessions, rehearsal expires both independently of message retention', async t => {
  const { root, dest } = fixture(t);
  const source = path.join(root, 'db.json');
  const db = JSON.parse(fs.readFileSync(source));
  db.users.carol = {};
  db.groups = {};
  db.invitations = {};
  const now = Date.now();
  for (const expiresAt of [now - 60000, now + 3600000]) {
    const group = 'g:' + randomUUID();
    db.groups[group] = { group, owner:'alice', members:['alice','bob'], version:1 };
    db.invitations[group] = { group, id:randomUUID(), from:'alice', to:'carol', version:2,
      expiresAt, note:{ ct:'synthetic' }, sealed:{ boxes:[] }, keys:{} };
  }
  const bytes = Buffer.from(JSON.stringify(db));
  fs.writeFileSync(source, bytes);
  const created = create(root, dest);
  for (const drop of [false, true]) {
    const target = dest + (drop ? '-drop' : '-keep');
    restore(dest, target, created.sha256, drop ? '--drop-sessions' : undefined);
    const restored = JSON.parse(fs.readFileSync(path.join(target, 'data/db.json')));
    assert.deepEqual(restored, drop ? { ...db, sessions:{} } : db);
  }
  for (const days of [0, 1]) {
    const { before, after } = await rehearse(dest, created.sha256, days);
    assert.equal(before.invitations, 2);
    assert.equal(before.sessions, 2);
    assert.equal(after.invitations, 1);
    assert.equal(after.sessions, 1);
    assert.equal(after.groups, 2);
    assert.equal(after.messages, days === 0 ? 2 : 1);
  }
  assert.deepEqual(fs.readFileSync(source), bytes);
  assert.deepEqual(verify(dest, created.sha256), created);
});

test('verification rejects file changes, unexpected files, changed manifest and missing attachments', t => {
  const { root, dest, file, files } = fixture(t);
  const created = create(root, dest);
  assert.throws(() => verify(dest, '0'.repeat(64)), /摘要/);
  fs.writeFileSync(path.join(dest, 'data', 'extra', 'other'), 'damaged');
  assert.throws(() => verify(dest), /文件/);
  fs.copyFileSync(path.join(root, 'extra/other'), path.join(dest, 'data/extra/other'));
  fs.writeFileSync(path.join(dest, 'data/unexpected'), 'new');
  assert.throws(() => verify(dest), /文件/);
  fs.unlinkSync(path.join(files, file));
  assert.throws(() => create(root, dest + '-new'), /附件/);
});

test('backup never overwrites or recurses into the source and rejects links', t => {
  const { root, dest } = fixture(t);
  assert.throws(() => create(root, path.join(root, 'nested')), /之外/);
  create(root, dest);
  assert.throws(() => create(root, dest), { code:'EEXIST' });
  if (process.platform !== 'win32') {
    fs.symlinkSync(path.join(root, 'db.json'), path.join(root, 'copy'));
    assert.throws(() => create(root, dest + '-link'), /链接/);
  }
});

test('backup CLI reports counts and checksums without names or private values', t => {
  const { root, dest } = fixture(t);
  const run = (...args) => spawnSync(process.execPath, ['tools/backup.mjs', ...args], { encoding:'utf8' });
  const first = run('create', root, dest);
  assert.equal(first.status, 0);
  const pin = JSON.parse(first.stdout).sha256;
  assert.match(pin, /^[a-f0-9]{64}$/);
  const result = run('rehearse', dest, pin);
  assert.equal(result.status, 0);
  assert.doesNotMatch(first.stdout + result.stdout, /alice|bob|private-test-value|other private file/);
  assert.equal(run('verify', dest, 'incorrect').status, 1);
});

test('restore publishes only verified files in a new private directory without running retention', t => {
  const { root, dest, file, files } = fixture(t);
  const upload = randomUUID(), progress = path.join(root, 'upload-progress');
  fs.mkdirSync(progress);
  fs.writeFileSync(path.join(progress, upload + '.json'), '{"offset":0}');
  fs.writeFileSync(path.join(files, upload), 'partial data');
  const created = create(root, dest);
  const target = dest + '-restore';
  assert.throws(() => restore(dest, target), /SHA-256/);
  assert.throws(() => restore(dest, target, 'f'.repeat(64)), /摘要/);
  assert.equal(fs.existsSync(target), false);
  assert.throws(() => restore(dest, dest + '/data/restore', created.sha256), /之外/);
  assert.throws(() => restore(dest, root, created.sha256), { code:'EEXIST' });
  assert.deepEqual(restore(dest, target, created.sha256), created);
  assert.deepEqual(fs.readdirSync(target), ['data']);
  const data = path.join(target, 'data');
  for (const f of ['db.json', 'attachments/' + file, 'attachments/' + upload,
    'upload-progress/' + upload + '.json', 'extra/other']) {
    assert.deepEqual(fs.readFileSync(path.join(data, f)), fs.readFileSync(path.join(root, f)));
  }
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(target).mode & 0o077, 0);
    assert.equal(fs.statSync(data).mode & 0o077, 0);
    assert.equal(fs.statSync(path.join(data,'db.json')).mode & 0o077, 0);
  }
  fs.writeFileSync(path.join(data, 'db.json'), 'changed after restore');
  assert.throws(() => restore(dest, target, created.sha256), { code:'EEXIST' });
  assert.equal(fs.readFileSync(path.join(data, 'db.json'), 'utf8'), 'changed after restore');
  assert.deepEqual(verify(dest, created.sha256), created);
});

test('restore CLI refuses an altered backup and never prints its data', t => {
  const { root, dest } = fixture(t);
  const { sha256 } = create(root, dest);
  const target = dest + '-copy';
  const run = (...args) => spawnSync(process.execPath, ['tools/backup.mjs', 'restore', dest, target, ...args],
    { encoding:'utf8' });
  assert.equal(run().status, 1);
  const res = run(sha256);
  assert.equal(res.status, 0);
  assert.equal(JSON.parse(res.stdout).sha256, sha256);
  assert.doesNotMatch(res.stdout + res.stderr, /alice|bob|private-test-value|other private file/);
  fs.writeFileSync(path.join(dest, 'data/db.json'), 'damaged');
  const next = dest + '-cannot-restore';
  const failure = spawnSync(process.execPath, ['tools/backup.mjs', 'restore', dest, next, sha256], { encoding:'utf8' });
  assert.equal(failure.status, 1);
  assert.equal(fs.existsSync(next), false);
  assert.doesNotMatch(failure.stdout + failure.stderr, /alice|bob|private-test-value|other private file/);
});

test('opt-in restore clears only the staged session table and rejects unknown options', t => {
  const { root, dest, file, files } = fixture(t);
  const original = JSON.parse(fs.readFileSync(path.join(root, 'db.json'), 'utf8'));
  const { sha256 } = create(root, dest);
  const output = dest + '-new-logins';
  const run = flag => spawnSync(process.execPath, ['tools/backup.mjs', 'restore', dest, output, sha256, flag],
    { encoding:'utf8' });
  assert.equal(run('--drop-session').status, 1);
  assert.ok(!fs.existsSync(output));
  const result = run('--drop-sessions');
  assert.equal(result.status, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.sessions, 0);
  assert.equal(report.droppedSessions, 2);
  assert.equal(report.sha256, sha256);
  assert.doesNotMatch(result.stdout + result.stderr, /alice|bob|private-test-value|other private file/);
  const restored = path.join(output, 'data');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(restored, 'db.json'))), { ...original, sessions:{} });
  assert.deepEqual(fs.readFileSync(path.join(restored, 'attachments', file)), fs.readFileSync(path.join(files, file)));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'db.json'))), original);
  assert.equal(verify(dest, sha256).sessions, 2);
});

test('upgrade rehearsal uses the deployment file limit and verifies resumed ciphertext prefixes', async t => {
  const { root, files, dest } = fixture(t);
  const folder = path.join(root, 'upload-progress');
  fs.mkdirSync(folder);
  const chunk = 512 * 1024;
  function checkpoint(info, length) {
    const id = randomUUID();
    fs.writeFileSync(path.join(files, id), Buffer.alloc(length, 232));
    fs.writeFileSync(path.join(folder, id + '.json'), JSON.stringify({
      version:1, at:Date.now(), username:'bob', clientId:randomUUID(), offset:chunk, size:chunk + 100, ...info,
    }));
    return id;
  }
  const large = checkpoint({ fileVersion:2, size:17 * chunk }, chunk + 59);
  checkpoint({ at:Date.now() - 3601000 }, chunk);
  checkpoint({ offset:chunk - 1 }, chunk);
  checkpoint({ offset:0 }, 0);
  checkpoint({ offset:chunk + 100 }, chunk + 100);
  const { sha256 } = create(root, dest);
  const lower = await rehearse(dest, sha256, 30, 8);
  assert.equal(lower.maxFileMiB, 8);
  assert.deepEqual(lower.uploads, { records:5, resumed:2, discarded:3, confirmedBytes:chunk+100, truncatedBytes:0 });
  const raised = spawnSync(process.execPath, ['tools/backup.mjs', 'rehearse', dest, sha256], {
    env:{ ...process.env, QCLB_MAX_FILE_MIB:'64' }, encoding:'utf8',
  });
  assert.equal(raised.status, 0);
  const report = JSON.parse(raised.stdout);
  assert.equal(report.maxFileMiB, 64);
  assert.deepEqual(report.uploads, {
    records:5, resumed:3, discarded:2, confirmedBytes:2*chunk+100, truncatedBytes:59,
  });
  assert.ok(!raised.stdout.includes(large));
  assert.doesNotMatch(raised.stdout + raised.stderr, /alice|bob|clientId|upload-progress/);
  assert.equal(fs.statSync(path.join(dest, 'data', 'attachments', large)).size, chunk + 59);
  assert.equal(fs.statSync(path.join(files, large)).size, chunk + 59);
  assert.equal(verify(dest, sha256).sha256, sha256);
});

test('rehearsal follows production expiry settings and removes malformed sessions only in the copy', async t => {
  const { root, dest } = fixture(t);
  const dbFile = path.join(root, 'db.json');
  const db = JSON.parse(fs.readFileSync(dbFile));
  Object.assign(db.sessions, { empty:null, absent:{ u:'bob' }, badDate:{ u:'bob', exp:'tomorrow' },
    unknown:{ u:'missing', exp:Date.now()+300000 } });
  fs.writeFileSync(dbFile, JSON.stringify(db));
  const { sha256 } = create(root, dest);
  const run = options => spawnSync(process.execPath, ['tools/backup.mjs', 'rehearse', dest, sha256], {
    env:options, encoding:'utf8',
  });
  for (const options of [{ QCLB_RETENTION_DAYS:' ' }, { QCLB_RETENTION_DAYS:'1e-1000' },
                         { QCLB_SESSION_DAYS:'0' }]) assert.equal(run(options).status, 1);
  const result = run({ QCLB_RETENTION_DAYS:'0.5', QCLB_SESSION_DAYS:'0.25' });
  assert.equal(result.status, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.retentionDays, 0.5);
  assert.equal(report.before.sessions, 6);
  assert.equal(report.after.sessions, 1);
  assert.equal(report.after.messages, 1);
  assert.equal(verify(dest, sha256).sessions, 6);
  assert.deepEqual(JSON.parse(fs.readFileSync(dbFile)), db);
});

test('upgrade rehearsal checks restored read positions against their original audience', async t => {
  const { root, dest } = fixture(t);
  const file = path.join(root, 'db.json');
  const db = JSON.parse(fs.readFileSync(file));
  const group = 'g:' + randomUUID();
  Object.assign(db.users, { carol:{}, dana:{} });
  db.groups = { [group]:{ group, members:Object.keys(db.users), version:3, joined:{ carol:3 } } };
  // Bob's receipt survives recall at position 4. Carol rejoined later and
  // Dana was never a recipient. Alice cannot acknowledge her own message.
  db.messages.push({ id:5, recalledId:4, ts:Date.now(), group, version:2, from:'alice',
    boxes:[{ to:'alice' }, { to:'bob' }, { to:'carol' }] });
  db.nextId = 6;
  db.reads = {
    [group]:{ alice:4, bob:4, carol:4, dana:4 },
    'alice:bob':{ alice:3, bob:1, dana:1 },
    'alice:carol':{ alice:3, carol:4 },
  };
  const original = JSON.stringify(db);
  fs.writeFileSync(file, original);
  const { sha256 } = create(root, dest);
  for (const days of [0, 1]) {
    const report = await rehearse(dest, sha256, days);
    assert.equal(report.after.messages, days ? 2 : 3);
  }
  assert.equal(fs.readFileSync(file, 'utf8'), original);
  assert.equal(verify(dest, sha256).sha256, sha256);
});

test('upgrade rejects ambiguous live checkpoints without mixing accounts or expired sessions', async t => {
  const { root, files, dest } = fixture(t);
  const folder = path.join(root, 'upload-progress');
  fs.mkdirSync(folder);
  const now = Date.now();
  function add(username, clientId, size, at = now) {
    const id = randomUUID();
    fs.writeFileSync(path.join(files, id), Buffer.alloc(size, size));
    fs.writeFileSync(path.join(folder, id + '.json'), JSON.stringify({
      version:1, username, clientId, at, size, offset:size,
    }));
  }
  const ambiguous = randomUUID(), renewed = randomUUID();
  for (const size of [80, 81, 82]) add('alice', ambiguous, size);
  add('bob', ambiguous, 32);
  add('alice', renewed, 45, now - 3601000);
  add('alice', renewed, 48);
  const { sha256 } = create(root, dest);
  const { uploads } = await rehearse(dest, sha256, 30, 8);
  assert.deepEqual(uploads, {
    records:6, resumed:2, discarded:4, confirmedBytes:80, truncatedBytes:0,
  });
  assert.equal(fs.readdirSync(folder).length, 6);
  assert.equal(verify(dest, sha256).sha256, sha256);
});
