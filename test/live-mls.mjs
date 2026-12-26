import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createLiveSession, inspectInvite } from '../public/live-mls.js';
import * as Q from '../public/qcrypto.js';

async function participants() {
  const alice = await Q.generateIdentity(), bob = await Q.generateIdentity();
  const shared = { id:randomUUID(), origin:'https://chat.example' };
  return [
    { ...shared, side:0, me:'alice', peer:'bob', base:await Q.derivePairBase(alice.privateKey,bob.pubJwk) },
    { ...shared, side:1, me:'bob', peer:'alice', base:await Q.derivePairBase(bob.privateKey,alice.pubJwk) },
  ];
}

async function pair(t) {
  const [from, to] = await participants();
  const first = createLiveSession(from), second = createLiveSession(to);
  t.after(() => { first.close(); second.close(); });
  const invite = await first.prepare();
  await inspectInvite(to, invite);
  const accepted = await second.prepare(invite);
  const welcome = await first.establish(accepted);
  await second.establish(welcome);
  assert.equal(await first.open(await second.seal()), null);
  assert.equal(await second.open(await first.seal()), null);
  return { first, second, invite, accepted, welcome };
}

test('MLS establishes two ephemeral members and sends interleaved Unicode text in both directions', async t => {
  const { first, second, invite, accepted, welcome } = await pair(t);
  for (const box of [invite, accepted, welcome]) {
    assert.deepEqual(Object.keys(box).sort(), ['ct','iv','salt']);
    for (const data of Object.values(box)) assert.match(data, /^[a-zA-Z0-9+/]+=*$/);
  }
  for (let i = 0; i < 12; i++) {
    const a = '第一端 · 机密 ' + i, b = '第二端 🌿 ' + i;
    const [left, right] = await Promise.all([first.seal(a), second.seal(b)]);
    assert.deepEqual(Object.keys(left), ['n','packet']);
    assert.equal(left.n, i + 2);
    assert.ok(!Buffer.from(left.packet, 'base64').includes(a));
    assert.ok(!Buffer.from(right.packet, 'base64').includes(b));
    assert.equal(await first.open(right), b);
    assert.equal(await second.open(left), a);
  }
  const long = '汉'.repeat(1600);
  assert.equal(await second.open(await first.seal(long)), long);
});

test('handshake binds identities, action, origin, session and the current key pair', async t => {
  const [from,to] = await participants();
  const first = createLiveSession(from);
  t.after(() => first.close());
  const invite = await first.prepare();
  const [,other] = await participants();
  for (const change of [{ peer:'carol' }, { me:'dave' }, { origin:'https://elsewhere.example' },
    { id:randomUUID() }, { base:other.base }]) await assert.rejects(inspectInvite({ ...to, ...change }, invite));
  await assert.rejects(Q.decryptMessage(to.base, { ...invite, from:from.me, to:to.me }));
  await assert.rejects(inspectInvite(to, await Q.encryptMessage(from.base, 'alice', 'bob', 'normal chat')));
  await assert.rejects(first.establish(invite));
  await assert.rejects(first.prepare());
});

test('only the accepting device can join with its one-time MLS private key', async t => {
  const [from,to] = await participants();
  const first = createLiveSession(from), second = createLiveSession(to), another = createLiveSession(to);
  t.after(() => { first.close(); second.close(); another.close(); });
  const offer = await first.prepare();
  const accepted = await second.prepare(offer);
  await another.prepare(offer);
  const welcome = await first.establish(accepted);
  await assert.rejects(another.establish(welcome));
  await second.establish(welcome);
  await assert.rejects(second.seal('cannot skip confirmation'));
});

test('rejects duplicate, reordered and mismatched frames and closes on errors', async t => {
  const { first, second } = await pair(t);
  const packet = await first.seal('test');
  assert.equal(await second.open(packet), 'test');
  await assert.rejects(second.open(packet));
  await assert.rejects(second.open(await first.seal('next')));
  const other = await pair(t);
  await assert.rejects(other.second.open(packet));
  const ordered = await pair(t);
  await ordered.first.seal('1');
  await assert.rejects(ordered.second.open(await ordered.first.seal('2')));
});

test('session exit and aborts during setup prevent further use', async t => {
  const { first, second } = await pair(t);
  first.close();
  await assert.rejects(first.seal('after closing'));
  await assert.rejects(first.open(await second.seal('after closing')));
  const [from] = await participants();
  const stopped = createLiveSession(from);
  const pending = stopped.prepare();
  stopped.close();
  await assert.rejects(pending);
  await assert.rejects(stopped.prepare());
});
