import test from 'node:test';
import assert from 'node:assert/strict';
import { applyReaction, canReference, counts, makeReaction } from '../public/reactions.js';
import { quoteFor, replyReference, quotedMessage } from '../public/quotes.js';
import { initGroupInbox } from '../public/group-inbox.js';
import { draftKey, localDrafts } from '../public/drafts.js';
import { backupEnvelope, readBackup } from '../public/backup.js';
import { generateIdentity, wrapIdentity, unwrapIdentity, sealDraft, openDraft, openSnapshot } from '../public/qcrypto.js';
import { uploadChunks } from '../public/upload.js';
import { browserNotices } from '../public/notifications.js';
import { preferenceKey, readPreferences, savePreference, notificationText } from '../public/preferences.js';

test('per-account notification preferences hide sender names or suppress the notification', () => {
  const records = new Map();
  const storage = { getItem:k => records.get(k) ?? null,
    setItem:(k,v) => records.set(k,v), removeItem:k => records.delete(k) };
  const entries = savePreference(new Map(), 'alice', 'bob', { private:true, pinned:true }, storage);
  assert.equal(records.has(preferenceKey('carol')), false);
  const settings = readPreferences(records.get(preferenceKey('alice')));
  assert.equal(settings.get('bob').pinned, true);
  assert.ok(!notificationText('bob', settings.get('bob')).includes('bob'));
  assert.equal(notificationText('bob', { muted:true }), null);
  assert.equal(notificationText('g:team', { muted:true }), null);
  assert.ok(notificationText('bob').includes('bob'));
  savePreference(entries, 'alice', 'bob', null, storage);
  assert.equal(records.size, 0);
});

test('leaving a group preserves newer privacy settings from another tab', () => {
  const records = new Map();
  const storage = { getItem:k => records.get(k) ?? null,
    setItem:(k,v) => records.set(k,v), removeItem:k => records.delete(k) };
  const stale = savePreference(new Map(), 'alice', 'g:old', { pinned:true }, storage);
  const current = savePreference(stale, 'alice', 'bob', { private:true }, storage);
  savePreference(current, 'alice', 'g:other', { muted:true }, storage);
  const remaining = savePreference(stale, 'alice', 'g:old', null, storage);
  assert.equal(remaining.has('g:old'), false);
  assert.equal(remaining.get('bob')?.private, true);
  assert.equal(remaining.get('g:other')?.muted, true);
  const saved = readPreferences(storage.getItem(preferenceKey('alice')));
  assert.equal(notificationText('bob', saved.get('bob')), '收到一条加密消息');
  assert.equal(notificationText('g:other', saved.get('g:other')), null);
});

const target = () => ({ id:10, clientId:'m1', from:'alice', version:2 });

test('one reaction per member, even if an older acknowledgement follows a removal', () => {
  const m = target();
  const event = (id, from, emoji) => ({ id, from, reaction:makeReaction(m, from, emoji) });
  const first = event(11, 'bob', '👍');
  assert.ok(applyReaction(m, first));
  assert.ok(applyReaction(m, event(12, 'carol', '👍')));
  assert.deepEqual(counts(m).get('👍'), ['bob', 'carol']);
  assert.ok(applyReaction(m, event(13, 'bob', '😂')));
  const remove = event(14, 'bob', '😂');
  assert.equal(remove.reaction.emoji, '');
  assert.ok(applyReaction(m, remove));
  assert.ok(!applyReaction(m, first));
  assert.ok(!applyReaction(m, remove));
  assert.deepEqual([...counts(m)], [['👍', ['carol']]]);
});

test('only match a valid target in this conversation', () => {
  const m = target();
  const event = { id:11, from:'bob', reaction:makeReaction(m, 'bob', '👍') };
  for (const other of [undefined, { ...m, id:12 }, { ...m, clientId:'other' }, { ...m, from:'other' },
    { ...m, bad:true }, { ...m, recalled:true }]) {
    assert.ok(!applyReaction(other, event));
  }
  assert.ok(!applyReaction(m, { ...event, id:9 }));
  for (const change of [{ v:2 }, { emoji:'invalid' }, { emoji:null }]) {
    assert.ok(!applyReaction(m, { ...event, reaction:{ ...event.reaction, ...change } }));
  }
  assert.equal(counts(m).size, 0);
});

test('a new or rejoining group member must not receive a reference to older messages', () => {
  const m = target();
  const g = { members:['alice','bob'], version:3, joined:{alice:1,bob:2} };
  assert.ok(canReference(m));
  assert.ok(canReference(m, g));
  assert.ok(!canReference(m, { ...g, joined:{alice:1,bob:3} }));
  assert.ok(!canReference(m, { ...g, joined:undefined }));
  assert.ok(canReference({ ...m, version:3 }, { ...g, joined:undefined }));
  assert.ok(!canReference(m, { ...g, invalid:true }));
  assert.ok(!canReference({ ...m, recalled:true }));
  assert.ok(!canReference({ ...m, bad:true }));
});

test('draft keys are separated by account, peer and storage purpose', async () => {
  const id = await generateIdentity();
  const row = { text:'unsent private text' };
  const box = await sealDraft(id, 'alice', 'bob', row);
  assert.deepEqual(await openDraft(id, 'alice', 'bob', box), row);
  await assert.rejects(openDraft(id, 'alice', 'carol', box));
  await assert.rejects(openDraft(id, 'carol', 'bob', box));
  await assert.rejects(openSnapshot(id, 'alice', box));
  await assert.rejects(openDraft(await generateIdentity(), 'alice', 'bob', box));
});

test('draft store is opt-in, drops expired or changed threads, and cancels obsolete writes', async () => {
  const map = new Map();
  const storage = { getItem:k => map.get(k) ?? null, setItem:(k,v) => map.set(k,v), removeItem:k => map.delete(k) };
  const identity = await generateIdentity();
  const user = 'alice', key = draftKey(user);
  const stamps = { bob:'key1', group:'v1' };
  const statuses = new Map();
  const store = localDrafts({ user, identity, storage, binding:p => stamps[p],
    status:(peer, message) => statuses.set(peer, message), warn:assert.fail });
  store.save('bob', 'disabled');
  assert.equal(map.size, 0);
  store.enable();
  store.save('bob', 'first text');
  store.save('bob', 'latest draft');
  store.save('group', 'group draft');
  await store.flush();
  assert.ok(!map.get(key).includes('draft'));
  assert.equal((await store.restore()).size, 2);
  stamps.group = 'v2';
  assert.deepEqual([...(await store.restore())], [['bob', 'latest draft']]);
  const data = JSON.parse(map.get(key));
  data.rows[0].box = await sealDraft(identity, user, 'bob', { text:'old', stamp:'key1', at:1 });
  map.set(key, JSON.stringify(data));
  assert.equal((await store.restore()).size, 0);
  store.save('bob', 'just sent');
  const pending = store.flush();
  store.forget('bob');
  await pending;
  assert.equal((await store.restore()).size, 0);
  store.save('bob', 'previous epoch');
  const obsolete = store.flush();
  storage.removeItem(key);
  store.enable();
  await obsolete;
  assert.equal(statuses.get('bob'), '');
  assert.deepEqual(JSON.parse(map.get(key)).rows, []);
  store.save('bob', 'cleared');
  const saving = store.flush();
  store.clear();
  await saving;
  assert.equal(map.size, 0);
});

test('queued drafts respect saves and removals from another tab for the same peer', async () => {
  const map = new Map(), user = 'alice', key = draftKey(user);
  const storage = { getItem:k => map.get(k) ?? null, setItem:(k,v) => map.set(k,v), removeItem:k => map.delete(k) };
  const options = { user, identity:await generateIdentity(), storage, locks:null, binding:p => p, warn:assert.fail };
  const statuses = new Map();
  const tab = localDrafts({ ...options, status:(peer, message) => statuses.set(peer, message) });
  const other = localDrafts({ ...options, status:() => {} });
  tab.enable();
  // Prepare real ciphertext ahead of time so the other tab's commit needs no timer.
  const empty = map.get(key);
  other.save('bob', 'other tab');
  await other.flush();
  const saved = map.get(key);
  other.save('bob', 'replacement');
  await other.flush();
  const replacement = map.get(key);
  // The original send cleared its draft. A row that already exists when
  // its quote is recalled belongs to a newer edit in another tab.
  tab.save('bob', 'unsent reply', { onlyIfEmpty:true });
  await tab.flush();
  assert.equal(map.get(key), replacement);
  assert.match(statuses.get('bob'), /其他标签页.*未保存/);
  map.set(key, empty);

  tab.save('bob', 'queued', { onlyIfEmpty:true });
  map.set(key, saved);
  await tab.flush();
  assert.equal(map.get(key), saved);
  assert.match(statuses.get('bob'), /其他标签页.*未保存/);

  tab.save('bob', 'stale edit');
  tab.save('carol', 'independent');
  map.set(key, replacement);
  await tab.flush();
  const restored = await other.restore();
  assert.equal(restored.get('bob'), 'replacement');
  assert.equal(restored.get('carol'), 'independent');
  assert.match(statuses.get('bob'), /其他标签页.*未保存/);

  tab.save('bob', 'queued again');
  const pending = tab.flush();
  other.forget('bob');
  await pending;
  assert.equal((await other.restore()).has('bob'), false);
  assert.match(statuses.get('bob'), /其他标签页.*未保存/);

  tab.save('bob', 'edited after conflict');
  await tab.flush();
  assert.equal((await other.restore()).get('bob'), 'edited after conflict');
  assert.equal(statuses.get('bob'), '已加密保存文字草稿');
});

test('draft saves recheck the account record and cancellation after acquiring the Web Lock', async () => {
  const user = 'alice', key = draftKey(user), map = new Map(), statuses = [];
  const storage = { getItem:k => map.get(k) ?? null, setItem:(k,v) => map.set(k,v), removeItem:k => map.delete(k) };
  // Hold all encrypted writes until all tabs have requested the same exclusive lock.
  const queue = [];
  let ready;
  const waiting = new Promise(resolve => { ready = resolve; });
  const locks = { request:(name, commit) => new Promise(resolve => {
    queue.push({ name, grant:() => resolve(commit()) });
    if (queue.length === 4) ready();
  }) };
  const options = { user, identity:await generateIdentity(), storage, locks, binding:p => p, warn:assert.fail };
  const tabs = ['first', 'second', 'closed'].map(label => localDrafts({ ...options,
    status:(peer, message) => statuses.push({ label, peer, message }) }));
  const [first, second, closed] = tabs;
  first.enable();
  first.save('bob', 'first');
  second.save('bob', 'second');
  first.save('carol', 'sent');
  closed.save('dave', 'obsolete');
  const pending = Promise.all(tabs.map(tab => tab.flush()));
  await waiting;
  assert.deepEqual(queue.map(entry => entry.name), [key, key, key, key]);
  assert.deepEqual(JSON.parse(map.get(key)).rows, []);
  first.forget('carol');
  closed.close();
  for (const entry of queue) entry.grant();
  await pending;
  const saved = statuses.filter(entry => entry.message === '已加密保存文字草稿');
  assert.equal(saved.length, 1);
  assert.equal(saved[0].peer, 'bob');
  assert.deepEqual([...(await first.restore())], [['bob', saved[0].label]]);
  const conflicts = statuses.filter(entry => /其他标签页.*未保存/.test(entry.message));
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].peer, 'bob');
  assert.notEqual(conflicts[0].label, saved[0].label);
});

test('a resumed file sends only the remaining bytes and verifies each acknowledgement', async () => {
  const id = '87654321-1234-5678-a123-000000000001';
  const state = { id, size:10, chunkSize:4, offset:4 };
  const sent = [], positions = [];
  const options = {
    clientId:'m1', ct:Uint8Array.from({ length:10 }, (_, i) => i).buffer,
    progress:(_, done) => positions.push(done),
    request:async (method, path, body) => {
      if (method === 'POST') return state;
      assert.equal(method, 'PUT');
      sent.push([...new Uint8Array(body)]);
      return { ...state, offset:Number(new URLSearchParams(path.split('?')[1]).get('offset')) + body.byteLength };
    },
  };
  assert.equal(await uploadChunks(options), id);
  assert.deepEqual(positions, [4, 8, 10]);
  assert.deepEqual(sent, [[4, 5, 6, 7], [8, 9]]);
  await assert.rejects(uploadChunks({ ...options, request:async () => ({ ...state, offset:3 }) }), /进度/);
  await assert.rejects(uploadChunks({ ...options, request:async () => state }), /分片进度/);
  await assert.rejects(uploadChunks({ ...options, request:async () => ({ ...state, busy:true }) }),
    err => err.code === 'UPLOAD_BUSY');
});

function notificationTab(reg, client) {
  const opened = [];
  let before = 0;
  const queue = browserNotices({
    historyBefore:() => before,
    registration:() => reg, visible:() => false, identifyWindow:async () => client,
    open:name => { opened.push(name); return true; },
  });
  function click(route, source = reg.active) {
    let result;
    queue.receive({ source, data:{ type:'qclb-open-notice', route },
      ports:[{ postMessage:ok => { result = ok; } }] });
    return result;
  }
  return { ...queue, opened, click, sweep(time) { before = time; queue.expire(); } };
}
function notificationRegistration() {
  const items = new Map();
  return {
    items, active:{},
    async getNotifications({ tag }) { return [...items.values()].filter(n => n.tag === tag); },
    async showNotification(_, info) {
      const { tag } = info;
      const item = { ...info, close() { if (items.get(tag) === this) items.delete(tag); } };
      items.set(tag, item);
    },
  };
}

function delayFirstNotification(reg) {
  let release, started;
  const waiting = new Promise(resolve => { started = resolve; });
  const paused = new Promise(resolve => { release = resolve; });
  const show = reg.showNotification;
  let old;
  reg.showNotification = async (title, info) => {
    if (!old) { old = info; started(); await paused; }
    return show(title, info);
  };
  return { waiting, release, route:() => old.data.route };
}

test('notification routes are tab-local, single-use and replaced by the newest unread message', async () => {
  const reg = notificationRegistration();
  const first = notificationTab(reg, 'tab1'), second = notificationTab(reg, 'tab2');
  await first.show('bob', { id:1, ts:1 }, 'hidden', true);
  await second.show('bob', { id:1, ts:1 }, 'hidden', true);
  const [one, two] = reg.items.values();
  assert.notEqual(one.tag, two.tag);
  assert.equal(JSON.stringify(one).includes('bob'), false);
  await first.show('bob', { id:3, ts:3 }, 'hidden', true);
  const latest = reg.items.get(one.tag);
  assert.notEqual(one.data.route, latest.data.route);
  assert.equal(first.click(one.data.route), false);
  assert.equal(first.click(latest.data.route, {}), undefined);
  assert.equal(second.click(latest.data.route), false);
  first.recall('bob', 1);
  first.sync({ bob:{ alice:2 } }, 'alice', new Map());
  assert.equal(first.click(latest.data.route), true);
  assert.equal(first.click(latest.data.route), false);
  assert.deepEqual(first.opened, ['bob']);
  assert.deepEqual(second.opened, []);
  second.clear();
  await Promise.resolve();
  assert.equal(reg.items.size, 0);
  assert.equal(second.click(two.data.route), false);
});

test('retention invalidates expired notices and routes while preserving replacements at the cutoff', async () => {
  const reg = notificationRegistration();
  const tab = notificationTab(reg, 'tab');
  await tab.show('bob', { id:1, ts:90 }, 'bob');
  await tab.show('g:team', { id:2, ts:95 }, 'team');
  await tab.show('g:team', { id:3, ts:100 }, 'team');
  const [old, latest] = reg.items.values();
  tab.sweep(100);
  assert.equal(tab.click(old.data.route), false);
  await tab.show('bob', { id:4, ts:99 }, 'late');
  assert.deepEqual([...reg.items.values()], [latest]);
  assert.equal(tab.click(latest.data.route), true);
  assert.deepEqual(tab.opened, ['g:team']);
});

test('retention during OS delivery closes the late notice without dismissing a fresh one', async () => {
  const reg = notificationRegistration();
  const tab = notificationTab(reg, 'tab');
  const delay = delayFirstNotification(reg);
  const pending = tab.show('bob', { id:1, ts:10 }, 'old');
  await delay.waiting;
  tab.sweep(11);
  assert.equal(tab.click(delay.route()), false);
  await tab.show('bob', { id:2, ts:11 }, 'new');
  delay.release();
  await pending;
  assert.deepEqual([...reg.items.values()].map(n => n.body), ['new']);
});

test('late OS notifications are closed on logout without touching a different login', async () => {
  const reg = notificationRegistration();
  const tab = notificationTab(reg, 'shared-window');
  const delay = delayFirstNotification(reg);
  const pending = tab.show('bob', { id:10, ts:10 }, 'bob', false);
  await delay.waiting;
  tab.clear();
  await tab.show('bob', { id:11, ts:11 }, 'hidden', true);
  delay.release();
  await pending;
  assert.equal(reg.items.size, 1);
  assert.equal(tab.click(delay.route()), false);
  assert.equal([...reg.items.values()][0].body, 'hidden');
  tab.sync({}, 'carol', new Map([['bob', { muted:true }]]));
  await Promise.resolve();
  assert.equal(reg.items.size, 0);
});

test('reply links require an earlier matching source in this conversation', () => {
  const first = { id:11, from:'bob', clientId:'one', text:'same' };
  const last = { ...first, id:24, clientId:'two' };
  const messages = [first, last];
  const draft = { quoteId:11, quote:quoteFor(first) };
  const ref = replyReference(messages, draft);
  const reply = { id:30, quote:draft.quote, replyTo:ref };
  assert.equal(quotedMessage(messages, reply), first);
  assert.equal(quotedMessage([last], reply), undefined);
  for (const mutation of [{ from:'alice' }, { clientId:'two' }, { id:24 }, { id:'11' }])
    assert.equal(quotedMessage(messages, { ...reply, replyTo:{ ...ref, ...mutation } }), undefined);
  for (const mutation of [{ id:10 }, { id:11 }, { quote:'changed' }, { replyTo:undefined }])
    assert.equal(quotedMessage(messages, { ...reply, ...mutation }), undefined);
  for (const mutation of [{ recalled:true }, { bad:true }, { clientId:undefined }, { text:'changed' }]) {
    assert.equal(replyReference([{ ...first, ...mutation }], draft), undefined);
    assert.equal(quotedMessage([{ ...first, ...mutation }], reply), undefined);
  }
});

test('inbox expires in deadline order, reschedules after clock correction and cancels on logout', t => {
  const nodes = {};
  globalThis.document = { getElementById:id => nodes[id] ??= { replaceChildren() {}, close() {} } };
  t.after(() => { delete globalThis.document; });
  const timers = new Map();
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => {
    const id = Symbol();
    timers.set(id, { fn, delay });
    return id;
  });
  t.mock.method(globalThis, 'clearTimeout', id => timers.delete(id));
  const delays = () => [...timers.values()].map(timer => timer.delay);
  let time = 100, token = 'session';
  const inbox = initGroupInbox({
    account:() => ({ me:'alice', token }), now:() => time, onChange() {},
  });
  const items = [300, 100, 200].map(id => ({ id, group:'g:' + id, from:'alice', expiresAt:id }));
  inbox.sync(items);
  assert.equal(nodes['invites-open'].textContent, '群邀请 · 2');
  assert.deepEqual(delays(), [100]);
  time = 180;
  inbox.sync(items);
  assert.deepEqual(delays(), [20]);
  time = 200;
  timers.values().next().value.fn();
  assert.equal(inbox.outgoing('g:200'), undefined);
  assert.equal(inbox.outgoing('g:300'), items[0]);
  assert.deepEqual(delays(), [100]);
  token = null;
  inbox.sync([]);
  assert.equal(timers.size, 0);
  assert.equal(nodes['invites-open'].hidden, true);
});

async function sampleBackup() {
  const { privateKey, pubJwk } = await generateIdentity();
  return wrapIdentity(privateKey, pubJwk, 'alice', 'test-only');
}

test('backup file size is checked before reading and includes exactly 16 KiB', async t => {
  const backup = await sampleBackup();
  const text = JSON.stringify(backup).padEnd(16384);
  assert.deepEqual(await readBackup(new Blob([text])), backup);
  const oversized = new Blob([text, ' ']);
  const read = t.mock.method(oversized, 'text');
  await assert.rejects(readBackup(oversized), /请选择有效的 QCLB 密钥备份文件/);
  assert.equal(read.mock.callCount(), 0);
  await assert.rejects(readBackup(null), /请选择有效的 QCLB 密钥备份文件/);
});

test('backup import rejects malformed JSON and invalid envelope fields', async () => {
  const backup = await sampleBackup();
  const invalid = /不是有效的 QCLB 密钥备份文件/;
  for (const text of ['', '{', 'null', '[]']) {
    await assert.rejects(readBackup(new Blob([text])), invalid);
  }
  for (const change of [
    { v:2 }, { proto:'unknown' }, { iter:1 }, { username:' Alice ' }, { username:123 },
    { pub:null }, { pub:{ ...backup.pub, d:'unexpected' } }, { pub:{ ...backup.pub, crv:'P-384' } },
    { pub:{ ...backup.pub, x:'short' } }, { pub:{ ...backup.pub, y:'+'.repeat(43) } },
    { salt:backup.iv }, { iv:backup.salt }, { ct:backup.iv }, { ct:'!' }, { ct:'A'.repeat(4100) },
  ]) {
    const input = { ...backup, ...change };
    assert.throws(() => backupEnvelope(input));
    await assert.rejects(readBackup(new Blob([JSON.stringify(input)])), invalid);
  }
});

test('backup export strips extra fields and v1 files without a timestamp still unlock', async () => {
  const backup = await sampleBackup();
  const input = { ...backup, extra:'discard', pub:{ ...backup.pub, ext:true, key_ops:[] } };
  assert.deepEqual(backupEnvelope(input), backup);
  assert.equal(backupEnvelope({ ...input, createdAt:'invalid' }).createdAt, undefined);
  delete input.createdAt;
  const restored = await readBackup(new Blob([JSON.stringify(input)]));
  assert.deepEqual(restored, { ...backup, createdAt:undefined });
  const identity = await unwrapIdentity(restored, 'alice', 'test-only');
  assert.deepEqual(identity.pubJwk, backup.pub);
});
