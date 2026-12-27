import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import * as Q from '../public/qcrypto.js';

test('local demo replies under the current identity, stays isolated and cleans up', { timeout:30000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'qclb-isolated-demo-'));
  const service = fork(new URL('../tools/demo.mjs', import.meta.url), [], {
    execArgv:[], silent:true, env:{ ...process.env, TMPDIR:root, TEMP:root, TMP:root,
      QCLB_DATA_DIR:join(root, 'must-not-use'), QCLB_REQUIRE_DB:'1', QCLB_INVITE_FILE:join(root, 'not-used'), QCLB_INVITE:'must-not-use', QCLB_EXPERIMENTAL_MLS:'1', PORT:'1' },
  });
  const exit = once(service, 'exit');
  t.after(async () => {
    if (service.connected) service.disconnect();
    const timer = setTimeout(() => service.kill(), 5000);
    try {
      const [code] = await exit;
      assert.equal(code, 0);
      assert.deepEqual(readdirSync(root), []);
    } finally { clearTimeout(timer); rmSync(root, { recursive:true, force:true }); }
  });
  const output = createInterface({ input:service.stdout });
  const [line] = await once(output, 'line', { signal:AbortSignal.timeout(10000) });
  const origin = line.match(/http:\/\/127\.0\.0\.1:\d+$/)?.[0];
  assert.ok(origin);
  let token;
  async function request(path, body, method = body ? 'POST' : 'GET') {
    const headers = { 'Content-Type':'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const res = await fetch(origin + '/api/' + path, { method, headers, body:JSON.stringify(body),
      redirect:'error', signal:AbortSignal.timeout(7000) });
    assert.equal(res.status, 200);
    return res.json();
  }
  assert.equal((await request('config')).experimentalMls, false);
  const username = 'tester', demo = 'local.demo';
  const auth = await Q.deriveAuth(username, randomUUID());
  const identity = await Q.generateIdentity();
  await request('register', { username, auth, pubKey:identity.pubJwk });
  token = (await request('login', { username, auth })).token;
  const key = (await request('users')).users.find(u => u.username === demo).pubKey;
  const keyId = pub => pub.x + '.' + pub.y;
  const readFromBot = async (since, base) => {
    const rows = (await request('messages?since=' + since + '&wait=4')).messages;
    const reply = rows.find(m => m.from === demo && m.to === username);
    assert.ok(reply, 'expected an encrypted reply from local.demo');
    return (await Q.decryptMessage(base, reply)).t;
  };
  const first = await Q.derivePairBase(identity.privateKey, key);
  assert.match(await readFromBot(0, first), /试用助手/);
  const send = async (id, base, value) => {
    const row = await request('messages', { to:demo, clientId:randomUUID(),
      keys:{ [username]:keyId(id.pubJwk), [demo]:keyId(key) },
      ...await Q.encryptMessage(base, username, demo, value) });
    return readFromBot(row.id, base);
  };
  assert.equal(await send(identity, first, 'before'), '收到「before」');
  const replacement = await Q.generateIdentity();
  await request('keys', { auth, previous:keyId(identity.pubJwk), pubKey:replacement.pubJwk }, 'PUT');
  const second = await Q.derivePairBase(replacement.privateKey, key);
  assert.equal(await send(replacement, second, 'after'), '收到「after」');
  assert.equal(await send(replacement, second, 'again'), '收到「again」');
});
