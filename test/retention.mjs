import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once, on } from 'node:events';
import { createInterface } from 'node:readline';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const day = 86400000;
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
      nextId:6, reads:{
        'alice:bob':{ bob:3, alice:5, evan:1 },
        'alice:carol':{ carol:2, alice:5 },
        // Only Carol received this message in her current membership.
        [group]:{ carol:2, alice:2, dana:2, bob:5 },
      },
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
        await work({ tick, poll, url });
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
      // Keep the original position of a recalled message, but no unrelated
      // thread, sender self-receipt, former member or pre-rejoin position.
      assert.deepEqual(first[0].reads, { bob:{ bob:3, alice:5 }, [group]:{ carol:2 } });
      assert.deepEqual(first[3].reads, {});
      assert.deepEqual(JSON.parse(fs.readFileSync(dbFile)).reads, {
        'alice:bob':{ bob:3, alice:5 }, [group]:{ carol:2 },
      });
      const waiting = [0,1,2].map(i => poll(i, first[i].revision, 10));
      const at = await tick('now');
      await tick('sweep ' + (started + day - at));
      const results = await Promise.all(waiting);
      for (const [i, result] of results.entries()) {
        assert.notEqual(result.revision, first[i].revision);
        assert.deepEqual(result.messages, []);
        assert.equal(result.historyBefore, started);
      }
      assert.deepEqual(results[0].reads.bob, { bob:3, alice:5 });
      assert.ok(!fs.existsSync(attachment));
      for (const i of [3,4]) assert.equal((await poll(i, first[i].revision)).revision, undefined);
      assert.deepEqual((await poll(0)).messages.map(m => m.id), [4,5]);
      await tick('sweep 1');
      assert.deepEqual((await poll(1)).messages.map(m => m.id), [5]);
      const saved = JSON.parse(fs.readFileSync(dbFile));
      assert.deepEqual(saved.reads, { 'alice:bob':{ alice:5 } });
      assert.equal(saved.nextId, 6);
      assert.equal(saved.historyBefore, started+1);
      assert.equal((await poll(2, results[2].revision)).revision, undefined);
    });
    await run(0, async ({ tick, poll, url }) => {
      // Upload expiry is independent of message retention and directory entries.
      async function begin(clientId = randomUUID()) {
        const res = await fetch(url + '/api/files/upload', {
          method:'POST', headers:{ Authorization:'Bearer ' + tokens[0], 'Content-Type':'application/json' },
          body:JSON.stringify({ clientId, size:1024 }),
        });
        assert.equal(res.status, 200);
        const { id } = await res.json();
        return { id, file:path.join(root, 'attachments', id), record:path.join(root, 'upload-progress', id + '.json') };
      }
      const missing = await begin();
      fs.unlinkSync(missing.file);
      await tick('sweep 3599999');
      assert.ok(fs.existsSync(missing.record));
      const recent = await begin();
      await tick('sweep 1');
      assert.ok(!fs.existsSync(missing.record), 'expired progress survives a missing ciphertext');
      assert.ok(fs.existsSync(recent.record) && fs.existsSync(recent.file));

      await tick('sweep ' + 2*day);
      assert.ok(!fs.existsSync(recent.record) && !fs.existsSync(recent.file));
      // A wall-clock rollback must not extend an upload, even before the next sweep.
      const key = randomUUID();
      const original = await begin(key);
      await tick('now -1800000');
      await tick('elapsed 3599999');
      assert.equal((await begin(key)).id, original.id);
      await tick('elapsed 1');
      const stale = await fetch(url + '/api/files/upload?id=' + original.id + '&offset=0', {
        method:'PUT', headers:{ Authorization:'Bearer ' + tokens[0] }, body:Buffer.alloc(1024),
      });
      assert.equal(stale.status, 409);
      assert.equal((await stale.json()).code, 'UPLOAD_EXPIRED');
      const fresh = await begin(key);
      assert.notEqual(fresh.id, original.id);
      await tick('sweep');
      assert.ok(!fs.existsSync(original.record) && !fs.existsSync(original.file));
      assert.ok(fs.existsSync(fresh.record) && fs.existsSync(fresh.file));

      const current = await poll(0);
      assert.equal(current.historyBefore, started+1);
      assert.deepEqual(current.messages.map(m => m.id), [5]);
      assert.equal((await poll(0, current.revision)).revision, undefined);
    });

    // A half-used checkpoint gets only the remaining half hour on restart.
    const restored = randomUUID();
    const record = path.join(root, 'upload-progress', restored + '.json');
    const data = path.join(root, 'attachments', restored);
    fs.writeFileSync(data, '');
    fs.writeFileSync(record, JSON.stringify({ version:1, username:'alice', clientId:randomUUID(),
      size:1024, at:Date.now() - 1800000, offset:0 }));
    await run(0, async ({ tick }) => {
      await tick('sweep -600000');
      assert.ok(fs.existsSync(record) && fs.existsSync(data));
      await tick('elapsed 1800000');
      await tick('sweep');
      assert.ok(!fs.existsSync(record) && !fs.existsSync(data));
    });
  });
