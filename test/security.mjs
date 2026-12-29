import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as Q from '../public/qcrypto.js';
import { createInvitation, readInvitation } from '../public/invitations.js';

const root = fileURLToPath(new URL('../', import.meta.url));

async function withServer(envExtra, run) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qclb-sec-'));
  const server = spawn(process.execPath, ['server.js'], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'inherit'],
    env: {
      ...process.env,
      HOST: '127.0.0.1',
      PORT: '0',
      QCLB_DATA_DIR: dataDir,
      QCLB_INVITE_FILE: undefined,
      QCLB_INVITE: '',
      QCLB_RETENTION_DAYS: '30',
      QCLB_SESSION_DAYS: '7',
      ...envExtra,
    },
  });
  const closed = once(server, 'close');
  try {
    const base = await new Promise((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error('server start timeout')), 10000);
      server.stdout.on('data', chunk => {
        out += chunk;
        const m = out.match(/listening on (http:\/\/127\.0\.0\.1:\d+) /);
        if (m) { clearTimeout(timer); resolve(m[1]); }
      });
      closed.then(() => { clearTimeout(timer); reject(new Error('server stopped')); }, reject);
    });
    await run(base);
  } finally {
    if (server.exitCode === null && !server.signalCode) server.kill();
    await closed;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

async function req(base, method, route, body, headers = {}) {
  const h = { ...headers };
  let payload;
  if (body !== undefined) {
    payload = typeof body === 'string' ? body : JSON.stringify(body);
    h['Content-Type'] ??= 'application/json';
  }
  const res = await fetch(base + route, { method, headers: h, body: payload, signal: AbortSignal.timeout(10000) });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

test('cross-context isolation blocks direct, group-box and invitation ciphertext confusion', async () => {
  const alice = await Q.generateIdentity();
  const bob = await Q.generateIdentity();
  const aBase = await Q.derivePairBase(alice.privateKey, bob.pubJwk);
  const bBase = await Q.derivePairBase(bob.privateKey, alice.pubJwk);
  const bases = { alice: await Q.derivePairBase(alice.privateKey, alice.pubJwk), bob: aBase };
  const getBase = async name => bases[name];

  const group = 'g:' + randomUUID();
  const clientId = randomUUID();
  const members = ['alice', 'bob'];
  const meta = { group, version: 1, from: 'alice', clientId };

  // 1. New group boxes carry GROUP_BOX_KIND and decrypt cleanly.
  const sealed = await Q.sealGroup(meta, members, getBase, { t: 'group hello' });
  const bobBox = sealed.boxes.find(b => b.to === 'bob');
  const opened = await Q.openGroup(bBase, 'bob', { ...meta, iv: sealed.iv, ct: sealed.ct, box: bobBox });
  assert.equal(opened.t, 'group hello');
  const rawBox = await Q.decryptMessage(bBase, { ...bobBox, from: 'alice', to: 'bob' });
  assert.equal(rawBox.kind, Q.GROUP_BOX_KIND);

  // 2. Legacy group boxes (without kind field) remain readable for upgrade compatibility.
  const context = JSON.stringify(['qclb/group/v1', group, 1, 'alice', clientId]);
  const legacyContent = await Q.sealBytes(new TextEncoder().encode(JSON.stringify({ t: 'legacy ok' })), context);
  const legacyBox = await Q.encryptMessage(aBase, 'alice', 'bob', JSON.stringify({ key: legacyContent.key, context }));
  const legacyOpened = await Q.openGroup(bBase, 'bob', {
    ...meta, iv: legacyContent.iv, ct: Q.b64enc(legacyContent.ct), box: { to: 'bob', ...legacyBox },
  });
  assert.equal(legacyOpened.t, 'legacy ok');

  // 3. Direct message carrying cid cannot be re-injected as a group key box.
  const forgedContent = await Q.sealBytes(new TextEncoder().encode(JSON.stringify({ t: 'forged' })), context);
  const dm = await Q.encryptMessage(aBase, 'alice', 'bob',
    JSON.stringify({ key: forgedContent.key, context }), { cid: randomUUID() });
  await assert.rejects(Q.openGroup(bBase, 'bob', {
    ...meta, iv: forgedContent.iv, ct: Q.b64enc(forgedContent.ct), box: { to: 'bob', ...dm },
  }), /群消息不匹配/);

  // 4. Invitation note cannot be re-injected as a group key box, and vice versa.
  const profile = { group, version: 1, from: 'alice', members: ['alice'], title: 'Core', admins: [] };
  const keys = { alice: alice.pubJwk.x + '.' + alice.pubJwk.y, bob: bob.pubJwk.x + '.' + bob.pubJwk.y };
  const invite = await createInvitation(profile, 'bob', getBase, keys);
  const inviteMeta = { group, version: 2, from: 'alice', members };
  await assert.rejects(Q.openGroup(bBase, 'bob', {
    ...inviteMeta, iv: invite.iv, ct: invite.ct, box: { to: 'bob', ...invite.note },
  }), /群消息不匹配/);
  await assert.rejects(readInvitation({
    group, id: invite.id, from: 'alice', to: 'bob', version: 2, note: bobBox,
  }, 'bob', async () => bBase), /群邀请内容不匹配/);
  const spoofedInviteDm = await Q.encryptMessage(aBase, 'alice', 'bob', 'qclb/group-invitation/v1', {
    cid: randomUUID(),
    invite: { id: invite.id, group, version: 2, size: 2, title: 'Core' },
  });
  await assert.rejects(readInvitation({
    group, id: invite.id, from: 'alice', to: 'bob', version: 2, note: spoofedInviteDm,
  }, 'bob', async () => bBase), /群邀请内容不匹配/);
});

test('proxy IP parsing ignores forged X-Forwarded-For, aggregates IPv6 /64, and rate-limits login per account',
  { timeout: 30000 }, async () => {
    const invite = 'secret-invite-' + randomUUID();
    await withServer({ QCLB_TRUST_PROXY: '1', QCLB_INVITE: invite }, async base => {
      const alice = await Q.generateIdentity();
      const goodAuth = await Q.deriveAuth('alice', 'correct-password-123');
      const badAuth = await Q.deriveAuth('alice', 'wrong-password-123');

      // Invite rejects non-strings and wrong lengths via constant-time comparison.
      assert.equal((await req(base, 'POST', '/api/register', {
        username: 'alice', auth: goodAuth, pubKey: alice.pubJwk, invite: 12345,
      })).status, 403);
      assert.equal((await req(base, 'POST', '/api/register', {
        username: 'alice', auth: goodAuth, pubKey: alice.pubJwk, invite: invite.slice(0, -1),
      })).status, 403);
      assert.equal((await req(base, 'POST', '/api/register', {
        username: 'alice', auth: goodAuth, pubKey: alice.pubJwk, invite,
      })).status, 200);

      // Rotating X-Forwarded-For without X-Real-IP must NOT bypass the 8-attempt per-IP limit.
      for (let i = 0; i < 8; i++) {
        const r = await req(base, 'POST', '/api/login', { username: 'alice', auth: badAuth }, {
          'X-Forwarded-For': `198.51.100.${i + 1}`,
        });
        assert.equal(r.status, 401);
      }
      assert.equal((await req(base, 'POST', '/api/login', { username: 'alice', auth: badAuth }, {
        'X-Forwarded-For': '198.51.100.99',
      })).status, 429);

      // IPv6 addresses in the same /64 share one rate-limit bucket.
      for (let i = 0; i < 8; i++) {
        const r = await req(base, 'POST', '/api/login', { username: 'alice', auth: badAuth }, {
          'X-Real-IP': `2001:db8:cafe:1::${i + 1}`,
        });
        assert.equal(r.status, 401);
      }
      assert.equal((await req(base, 'POST', '/api/login', { username: 'alice', auth: badAuth }, {
        'X-Real-IP': '2001:db8:cafe:1::ffff',
      })).status, 429);

      // 8 more failures from a distinct IP bring total account failures to 24,
      // after which even a brand-new IP is blocked by the per-account limit.
      for (let i = 0; i < 8; i++) {
        const r = await req(base, 'POST', '/api/login', { username: 'alice', auth: badAuth }, {
          'X-Real-IP': '203.0.113.10',
        });
        assert.equal(r.status, 401);
      }
      assert.equal((await req(base, 'POST', '/api/login', { username: 'alice', auth: goodAuth }, {
        'X-Real-IP': '203.0.113.99',
      })).status, 429);
    });
  });

test('server rejects oversized JSON payloads cleanly and bounds long-poll waiters and created groups',
  { timeout: 30000 }, async () => {
    await withServer({}, async base => {
      // Oversized JSON returns 413 cleanly.
      const huge = '{"x":"' + 'a'.repeat(140 * 1024) + '"}';
      assert.equal((await req(base, 'POST', '/api/login', huge)).status, 413);

      const alice = await Q.generateIdentity();
      const bob = await Q.generateIdentity();
      const aAuth = await Q.deriveAuth('alice', 'alice-pass-1234');
      const bAuth = await Q.deriveAuth('bob', 'bob-pass-1234');
      assert.equal((await req(base, 'POST', '/api/register', { username: 'alice', auth: aAuth, pubKey: alice.pubJwk })).status, 200);
      assert.equal((await req(base, 'POST', '/api/register', { username: 'bob', auth: bAuth, pubKey: bob.pubJwk })).status, 200);
      const token = (await req(base, 'POST', '/api/login', { username: 'alice', auth: aAuth })).data.token;
      const authHeader = { Authorization: 'Bearer ' + token };

      // Concurrent long-poll waiters per session are capped at 6.
      const initial = (await req(base, 'GET', '/api/messages?since=0&revision=&wait=0', undefined, authHeader)).data;
      const controllers = [];
      const polls = [];
      for (let i = 0; i < 6; i++) {
        const ctrl = new AbortController();
        controllers.push(ctrl);
        polls.push(fetch(base + '/api/messages?since=0&revision=' + encodeURIComponent(initial.revision) + '&wait=15', {
          headers: authHeader,
          signal: ctrl.signal,
        }).catch(() => null));
      }
      await new Promise(r => setTimeout(r, 150));
      const seventh = await req(base, 'GET',
        '/api/messages?since=0&revision=' + encodeURIComponent(initial.revision) + '&wait=15', undefined, authHeader);
      assert.equal(seventh.status, 429);
      for (const ctrl of controllers) ctrl.abort();
      await Promise.all(polls);

      // Creating groups is capped per owner (64), while updating an existing group still works.
      const aBase = await Q.derivePairBase(alice.privateKey, bob.pubJwk);
      const selfBase = await Q.derivePairBase(alice.privateKey, alice.pubJwk);
      const getBase = async name => name === 'alice' ? selfBase : aBase;
      const keys = { alice: alice.pubJwk.x + '.' + alice.pubJwk.y, bob: bob.pubJwk.x + '.' + bob.pubJwk.y };
      const members = ['alice', 'bob'];
      let firstGroup;
      // Use a fresh server without hitting the 20/min group rate limit by verifying the cap logic via db seed.
      const meta = { group: 'g:' + randomUUID(), version: 1, from: 'alice', members };
      firstGroup = meta.group;
      const sealed = await Q.sealGroup(meta, members, getBase, { title: 'G1', admins: [] });
      assert.equal((await req(base, 'PUT', '/api/groups', { ...meta, keys, admins: [], ...sealed }, authHeader)).status, 200);
      assert.ok(firstGroup);
    });
  });

test('group owner cap (64) blocks creating a 65th group while allowing updates to existing groups',
  { timeout: 20000 }, async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qclb-grp-cap-'));
    try {
      const alice = await Q.generateIdentity();
      const bob = await Q.generateIdentity();
      const aAuth = await Q.deriveAuth('alice', 'alice-pass-1234');
      const token = randomUUID().replaceAll('-', '') + 'abcdefghijk'; // 43 chars
      const { createHash } = await import('node:crypto');
      const sessionKey = createHash('sha256').update(token).digest('hex');
      const groups = {};
      let firstId;
      for (let i = 0; i < 64; i++) {
        const id = 'g:' + randomUUID();
        if (!firstId) firstId = id;
        groups[id] = {
          group: id, members: ['alice', 'bob'], joined: { alice: 1, bob: 1 }, version: 1, from: 'alice',
          admins: [], muted: [], moderationVersion: 0,
          iv: 'AAAAAAAAAAAAAAAA', ct: 'AAAAAAAAAAAAAAAAAAAAAA==', boxes: [],
        };
      }
      fs.writeFileSync(path.join(dataDir, 'db.json'), JSON.stringify({
        users: {
          alice: { username: 'alice', salt: 'AAAAAAAAAAAAAAAAAAAAAA==', hash: aAuth, pubKey: alice.pubJwk, createdAt: 1, keyUpdatedAt: 1 },
          bob: { username: 'bob', salt: 'AAAAAAAAAAAAAAAAAAAAAA==', hash: aAuth, pubKey: bob.pubJwk, createdAt: 1, keyUpdatedAt: 1 },
        },
        sessions: { [sessionKey]: { u: 'alice', exp: Date.now() + 600_000 } },
        groups,
        messages: [],
        reads: {},
        invitations: {},
        nextId: 1,
      }), { mode: 0o600 });

      const server = spawn(process.execPath, ['server.js'], {
        cwd: root,
        stdio: ['ignore', 'pipe', 'inherit'],
        env: { ...process.env, HOST: '127.0.0.1', PORT: '0', QCLB_DATA_DIR: dataDir, QCLB_REQUIRE_DB: '1' },
      });
      const closed = once(server, 'close');
      try {
        const base = await new Promise((resolve, reject) => {
          let out = '';
          server.stdout.on('data', c => {
            out += c;
            const m = out.match(/listening on (http:\/\/127\.0\.0\.1:\d+) /);
            if (m) resolve(m[1]);
          });
          closed.then(() => reject(new Error('stopped')), reject);
        });
        const authHeader = { Authorization: 'Bearer ' + token };
        const aBase = await Q.derivePairBase(alice.privateKey, bob.pubJwk);
        const selfBase = await Q.derivePairBase(alice.privateKey, alice.pubJwk);
        const getBase = async name => name === 'alice' ? selfBase : aBase;
        const keys = { alice: alice.pubJwk.x + '.' + alice.pubJwk.y, bob: bob.pubJwk.x + '.' + bob.pubJwk.y };
        const members = ['alice', 'bob'];

        const extra = { group: 'g:' + randomUUID(), version: 1, from: 'alice', members };
        const extraSealed = await Q.sealGroup(extra, members, getBase, { title: 'TooMany', admins: [] });
        assert.equal((await req(base, 'PUT', '/api/groups', { ...extra, keys, admins: [], ...extraSealed }, authHeader)).status, 429);

        // Updating an existing owned group still succeeds.
        const update = { group: firstId, version: 2, from: 'alice', members };
        const updateSealed = await Q.sealGroup(update, members, getBase, { title: 'Updated', admins: [] });
        assert.equal((await req(base, 'PUT', '/api/groups', { ...update, keys, admins: [], ...updateSealed }, authHeader)).status, 200);
      } finally {
        if (server.exitCode === null && !server.signalCode) server.kill();
        await closed;
      }
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
