import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import crypto from 'node:crypto';
import { once, on } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import * as Q from '../public/qcrypto.js';

if (process.send && process.argv[2] === 'isolated-auth-test') {
  // Delay work in this child only. Exercise the real derivation, in a
  // deterministic order, with no timing hooks or test routes in production.
  const original = crypto.scrypt, jobs = new Map();
  let sequence = 0;
  crypto.scrypt = (...args) => {
    const id = ++sequence;
    jobs.set(id, () => original(...args));
    process.send(id);
  };
  process.on('message', id => {
    const job = jobs.get(id);
    jobs.delete(id);
    job();
  });
  await import('../server.js');
} else test('registration, login, reset and revocation recheck state after asynchronous verification',
  { timeout:30000 }, async t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qclb-auth-test-'));
    const service = fork(new URL(import.meta.url), ['isolated-auth-test'], {
      execArgv:[], silent:true, env:{ ...process.env, QCLB_DATA_DIR:root, QCLB_INVITE_FILE:undefined, QCLB_INVITE:'',
        HOST:'127.0.0.1', PORT:'0', QCLB_SESSION_DAYS:'7' },
    });
    const exit = once(service, 'exit');
    const ready = on(service, 'message', { signal:AbortSignal.timeout(22000) });
    t.after(async () => {
      await ready.return();
      service.kill();
      await exit;
      fs.rmSync(root, { recursive:true, force:true });
    });
    const stream = createInterface({ input:service.stdout });
    const [line] = await once(stream, 'line', { signal:AbortSignal.timeout(6000) });
    const origin = line.match(/http:\/\/127\.0\.0\.1:\d+/)[0];
    async function api(endpoint, body, token) {
      const headers = { 'Content-Type':'application/json' };
      if (token) headers.Authorization = 'Bearer ' + token;
      const response = await fetch(origin + '/api/' + endpoint, { headers,
        method:endpoint === 'keys' ? 'PUT' : body ? 'POST' : 'GET',
        body:JSON.stringify(body), signal:AbortSignal.timeout(18000) });
      return { status:response.status, data:await response.json() };
    }
    async function nextJob() {
      const { value } = await ready.next();
      return value[0];
    }
    async function hold(...request) {
      const result = api(...request);
      const id = await nextJob();
      return () => { service.send(id); return result; };
    }
    const auth = await Q.deriveAuth('alice', crypto.randomUUID());
    const credentials = { username:'alice', auth };
    const first = (await Q.generateIdentity()).pubJwk;
    const second = (await Q.generateIdentity()).pubJwk;
    const slow = await hold('register', { ...credentials, pubKey:first });
    const fast = await hold('register', { ...credentials, pubKey:second });
    assert.equal((await api('health')).status, 200);
    assert.equal((await fast()).status, 200);
    assert.equal((await slow()).status, 409);
    const login = await (await hold('login', credentials))();
    assert.deepEqual(login.data.user.pubKey, second);
    const primary = login.data.token;
    const other = (await (await hold('login', credentials))()).data.token;
    const revoke = await hold('sessions/revoke', { auth, others:true }, other);
    assert.equal((await api('logout', {}, other)).status, 200);
    assert.equal((await revoke()).status, 401);
    assert.equal((await api('me', undefined, primary)).status, 200);

    const stale = await hold('login', credentials);
    const reset = await hold('keys', { auth, pubKey:first }, primary);
    assert.equal((await reset()).status, 200);
    assert.equal((await stale()).status, 409);
    assert.equal((await api('sessions', undefined, primary)).data.sessions.length, 1);

    const late = await hold('keys', { auth, pubKey:second }, primary);
    assert.equal((await api('logout', {}, primary)).status, 200);
    assert.equal((await late()).status, 401);
    const current = await (await hold('login', credentials))();
    assert.deepEqual(current.data.user.pubKey, first);

    const bob = { username:'bob', auth:await Q.deriveAuth('bob', crypto.randomUUID()) };
    assert.equal((await (await hold('register', { ...bob, pubKey:second }))()).status, 200);
    const head = await hold('login', credentials);
    const tail = await hold('login', bob);
    // Eight additional valid logins may queue. The next must return a busy
    // response without occupying a third worker or blocking chat traffic.
    const queue = Array.from({ length:9 }, (_, i) => api('login', i % 2 ? bob : credentials));
    const busy = await Promise.race(queue);
    assert.equal(busy.status, 503);
    assert.equal((await api('me', undefined, current.data.token)).status, 200);
    assert.equal((await head()).status, 200);
    assert.equal((await tail()).status, 200);
    for (let i = 0; i < 8; i++) service.send(await nextJob());
    const responses = await Promise.all(queue);
    assert.equal(responses.filter(r => r.status === 200).length, 8);
  });
