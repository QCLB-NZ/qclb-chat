import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once, on } from 'node:events';
import { createInterface } from 'node:readline';
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const day = 86400000;

test('a clock rollback cannot acknowledge new messages below the published history cutoff', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qclb-rollback-'));
  t.after(() => fs.rmSync(root, { recursive:true, force:true }));
  const token = randomBytes(32).toString('base64url');
  const session = createHash('sha256').update(token).digest('hex');
  const db = path.join(root, 'db.json');
  const users = {}, keys = {};
  for (const name of ['alice', 'bob']) {
    const pubKey = generateKeyPairSync('ec', { namedCurve:'prime256v1' }).publicKey.export({ format:'jwk' });
    users[name] = { pubKey };
    keys[name] = pubKey.x + '.' + pubKey.y;
  }
  fs.writeFileSync(db, JSON.stringify({ users, nextId:1, messages:[],
    sessions:{ [session]:{ u:'alice', exp:Date.now() + day } } }));
  const child = spawn(process.execPath, ['--import', './test/retention-clock.mjs', 'server.js'], {
    env:{ HOST:'127.0.0.1', PORT:'0', QCLB_DATA_DIR:root, QCLB_RETENTION_DAYS:'1' },
  });
  const exit = once(child, 'exit');
  const lines = on(createInterface({ input:child.stdout }), 'line', { signal:AbortSignal.timeout(10000) });
  const line = async () => (await lines.next()).value[0];
  try {
    const url = (await line()).match(/http:\/\/127\.0\.0\.1:\d+/)[0] + '/api/messages';
    const headers = { Authorization:'Bearer ' + token, 'Content-Type':'application/json' };
    const poll = async () => (await fetch(url + '?revision=', { headers })).json();
    const tick = async delta => {
      child.stdin.write('now ' + delta + '\n');
      return Number((await line()).split(' ')[1]);
    };
    const b64 = n => randomBytes(n).toString('base64');
    const send = clientId => {
      const body = JSON.stringify({ to:'bob', clientId, keys, salt:b64(16), iv:b64(12), ct:b64(16) });
      return () => fetch(url, { method:'POST', headers, body });
    };
    const first = send(randomUUID()), second = send(randomUUID());
    const sent = await (await first()).json();
    const { historyBefore } = await poll();
    assert.equal(historyBefore, sent.ts - day);
    assert.equal(await tick(-day - 1), historyBefore - 1);
    const before = fs.readFileSync(db, 'utf8');
    assert.deepEqual(await (await first()).json(), sent);
    assert.equal((await second()).status, 503);
    assert.equal(fs.readFileSync(db, 'utf8'), before);
    assert.equal(await tick(1), historyBefore);
    assert.deepEqual(await (await second()).json(), { id:2, ts:historyBefore });
    assert.deepEqual((await poll()).messages.map(m => m.id), [1, 2]);
  } finally {
    await lines.return();
    child.kill();
    await exit;
  }
});

test('a sweep synchronizes affected clients, preserves the exact cutoff and next message id',
  { timeout:20000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qclb-retention-'));
    t.after(() => fs.rmSync(root, { recursive:true, force:true }));
    const users = ['alice','bob','carol','dana','evan'];
    const tokens = users.map(() => randomBytes(32).toString('base64url'));
    const started = Date.now();
    const sessions = Object.fromEntries(users.map((u, i) =>
      [createHash('sha256').update(tokens[i]).digest('hex'), { u, exp:started + 7*day }]));
    const group = 'g:' + randomUUID();
    const members = ['alice','carol','dana'];
    const boxes = members.map(to => ({ to }));
    const file = randomUUID();
    const db = {
      users:Object.fromEntries(users.map(u => [u, {}])), sessions,
      groups:{ [group]:{ group, members, boxes, version:3, joined:{ alice:1, carol:1, dana:3 } } },
      messages:[
        { id:1, from:'alice', to:'bob', ts:started-10000, file },
        { id:2, from:'alice', group, version:1, boxes, ts:started-10000 },
        { id:4, from:'alice', to:'bob', ts:started, recalledId:3 },
        { id:5, from:'bob', to:'alice', ts:started+5000 },
      ],
      nextId:6, reads:{ 'alice:bob':{ bob:1, alice:5 } },
    };
    const dbFile = path.join(root, 'db.json'), attachment = path.join(root, 'attachments', file);
    fs.mkdirSync(path.dirname(attachment));
    fs.writeFileSync(attachment, Buffer.alloc(17));
    fs.writeFileSync(dbFile, JSON.stringify(db));
    async function run(days, work) {
      const child = spawn(process.execPath, ['--import', './test/retention-clock.mjs', 'server.js'], {
        env:{ HOST:'127.0.0.1', PORT:'0', QCLB_DATA_DIR:root, QCLB_REQUIRE_DB:'1', QCLB_RETENTION_DAYS:String(days) },
      });
      const exit = once(child, 'exit');
      const lines = on(createInterface({ input:child.stdout }), 'line', { signal:AbortSignal.timeout(12000) });
      const line = async () => (await lines.next()).value[0];
      try {
        const url = (await line()).match(/http:\/\/127\.0\.0\.1:\d+/)[0];
        const tick = async command => {
          child.stdin.write(command + '\n');
          return Number((await line()).split(' ')[1]);
        };
        async function poll(i, revision = '', wait = 0) {
          const query = new URLSearchParams({ revision, since:revision ? '5' : '0', wait, recalls:1 });
          const r = await fetch(url + '/api/messages?' + query, {
            headers:{ Authorization:'Bearer ' + tokens[i] }, signal:AbortSignal.timeout(4500),
          });
          assert.equal(r.status, 200);
          return r.json();
        }
        await work({ tick, poll });
      } finally {
        await lines.return();
        child.kill();
        await exit;
      }
    }
    await run(1, async ({ tick, poll }) => {
      const first = await Promise.all(users.map((_, i) => poll(i)));
      assert.deepEqual(first[0].messages.map(m => m.id), [1,2,4,5]);
      assert.deepEqual(first[3].messages, []);
      const waiting = [0,1,2].map(i => poll(i, first[i].revision, 10));
      const at = await tick('now');
      await tick('sweep ' + (started + day - at));
      const results = await Promise.all(waiting);
      for (const [i, result] of results.entries()) {
        assert.notEqual(result.revision, first[i].revision);
        assert.deepEqual(result.messages, []);
        assert.equal(result.historyBefore, started);
      }
      assert.deepEqual(results[0].reads.bob, { alice:5 });
      assert.ok(!fs.existsSync(attachment));
      for (const i of [3,4]) assert.equal((await poll(i, first[i].revision)).revision, undefined);
      assert.deepEqual((await poll(0)).messages.map(m => m.id), [4,5]);
      await tick('sweep 1');
      assert.deepEqual((await poll(1)).messages.map(m => m.id), [5]);
      const saved = JSON.parse(fs.readFileSync(dbFile));
      assert.equal(saved.nextId, 6);
      assert.equal(saved.historyBefore, started+1);
      assert.equal((await poll(2, results[2].revision)).revision, undefined);
    });
    await run(0, async ({ tick, poll }) => {
      await tick('sweep ' + 2*day);
      const current = await poll(0);
      assert.equal(current.historyBefore, started+1);
      assert.deepEqual(current.messages.map(m => m.id), [5]);
      assert.equal((await poll(0, current.revision)).revision, undefined);
    });
  });
