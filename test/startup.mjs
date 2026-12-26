import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { create, verify } from '../tools/backup.mjs';

function temporary(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qclb-startup-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  return root;
}

function refused(dir, reason, settings = {}) {
  const result = spawnSync(process.execPath, ['server.js'], { encoding:'utf8', timeout:5000,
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
