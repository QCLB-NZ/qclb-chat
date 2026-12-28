import test from 'node:test';
import assert from 'node:assert/strict';
import { androidDocuments } from '../public/android-documents.js';

function client() {
  const handlers = {}, messages = [];
  const page = { addEventListener:(type, fn) => handlers[type] = fn };
  const bridge = androidDocuments(page);
  const port = { postMessage:raw => messages.push(JSON.parse(raw)) };
  const link = source => handlers.message({ data:'qclb-documents-v1', ports:[port], source });
  const ack = (op, offset = 0, id = 1) => port.onmessage({ data:JSON.stringify({ id, op, offset }) });
  return { bridge, messages, link, ack, close:() => handlers.pagehide() };
}

test('Android waits for the system destination and completion before confirming a save', async () => {
  const { bridge, messages, link, ack } = client();
  const bytes = Buffer.alloc(102400, 219);
  const file = new Blob([bytes], { type:'image/png' });
  link({});
  await assert.rejects(bridge.save(file, 'picture.png', () => true));
  link(null);
  const saved = bridge.save(file, 'picture.png', () => true);
  assert.deepEqual(messages, [{ op:'open', id:1, name:'picture.png', type:'image/png', size:bytes.length }]);
  await assert.rejects(bridge.save(file, 'other.png', () => true));
  await ack('next', 0, 20);
  assert.equal(messages.length, 1);
  for (const offset of [0, 49152, 98304]) await ack('next', offset);
  const parts = messages.slice(1).map(v => Buffer.from(v.data, 'base64'));
  assert.deepEqual(parts.map(v => v.length), [49152, 49152, 4096]);
  assert.deepEqual(Buffer.concat(parts), bytes);
  await ack('saved');
  assert.equal(await saved, true);
});

test('Android handles cancellation, stale sessions, incomplete output and invalid offsets', async () => {
  const { bridge, messages, link, ack, close } = client();
  link(null);
  const file = new Blob(['test']);
  let valid = true;
  const save = () => bridge.save(file, 'a.json', () => valid);
  const first = save();
  await ack('cancel');
  assert.equal(await first, false);
  const second = save();
  valid = false;
  await ack('next', 0, 2);
  assert.equal(await second, false);
  valid = true;
  for (const [id, op] of [[3, 'next'], [4, 'saved'], [5, 'error']]) {
    const failure = assert.rejects(save());
    await ack(op, 2, id);
    await failure;
  }
  const last = save();
  close();
  await ack('next', 0, 6);
  assert.equal(await last, false);
  assert.ok(messages.every(m => m.op !== 'chunk'));
  await assert.rejects(bridge.save({ size:64 * 1024 * 1024 + 1 }, 'big', () => true));
});

test('Android streams large verified documents on request and cancels only the matching job', async () => {
  const { bridge, messages, link, ack } = client();
  link(null);
  const size = 64 * 1024 * 1024;
  const ranges = [];
  const file = {
    size, type:'application/octet-stream',
    slice(first, last) {
      assert.equal(last - first, 49152);
      ranges.push(first);
      return new Blob([new Uint8Array(last - first)]);
    },
  };
  const confirmed = [];
  const first = new AbortController();
  const task = bridge.save(file, 'large.bin', () => true, {
    signal:first.signal, progress:(offset, length) => confirmed.push([offset, length]),
  });
  assert.deepEqual(ranges, []);
  await ack('next', 0);
  await ack('next', 49152);
  assert.deepEqual(ranges, [0, 49152]);
  assert.deepEqual(confirmed, [[0, size], [49152, size]]);
  first.abort();
  assert.equal(await task, false);
  assert.deepEqual(messages.at(-1), { op:'cancel', id:1 });
  const second = bridge.save(new Blob([]), 'empty', () => true);
  await ack('next', 98304, 1);
  await ack('next', 0, 2);
  assert.deepEqual(messages.at(-1), { op:'chunk', id:2, offset:0, data:'' });
  await ack('saved', 0, 2);
  assert.equal(await second, true);
  assert.equal(await bridge.save(file, 'cancelled', () => true, { signal:first.signal }), false);
  assert.deepEqual(ranges, [0, 49152]);
});

test('Android ignores late system replies when WebView timers were suspended', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const { bridge, messages, link, ack } = client();
  link(null);
  const save = () => bridge.save(new Blob(['test']), 'a.txt', () => true);
  const first = save();
  now += 300000;
  await ack('next');
  await ack('saved');
  await assert.rejects(first, /文件未保存/);
  assert.deepEqual(messages.map(m => m.op), ['open', 'cancel']);

  const second = save();
  now += 299999;
  await ack('next', 0, 2);
  now += 300000;
  await ack('saved', 0, 2);
  await assert.rejects(second, /文件未保存/);
  assert.deepEqual(messages.slice(2).map(m => m.op), ['open', 'chunk', 'cancel']);
});

function delayedRead(bridge, ack) {
  let release;
  const read = new Promise(resolve => { release = resolve; });
  const file = { size:1, slice:() => ({ arrayBuffer:() => read }) };
  const task = bridge.save(file, 'old.bin', () => true);
  const sending = ack('next');
  return { task, async complete() {
    const bytes = Uint8Array.of(42);
    release(bytes.buffer);
    await sending;
    assert.equal(bytes[0], 0);
  } };
}

test('Android discards a read that completes after the deadline', async t => {
  let now = 0;
  t.mock.method(Date, 'now', () => now);
  const { bridge, messages, link, ack } = client();
  link(null);
  const read = delayedRead(bridge, ack);
  now += 300000;
  await read.complete();
  await ack('saved');
  await assert.rejects(read.task, /文件未保存/);
  assert.deepEqual(messages.map(m => m.op), ['open', 'cancel']);
});

test('Android does not send a cancelled read or disturb the next save', async () => {
  const { bridge, messages, link, ack } = client();
  link(null);
  const read = delayedRead(bridge, ack);
  bridge.cancel();
  assert.equal(await read.task, false);
  const replacement = bridge.save(new Blob(['new']), 'new.txt', () => true);
  await read.complete();
  await ack('saved');
  await ack('next', 0, 2);
  await ack('saved', 0, 2);
  assert.equal(await replacement, true);
  assert.deepEqual(messages.filter(m => m.op === 'chunk').map(m => m.id), [2]);
});

test('Android stops before reading if progress triggers cancellation', async () => {
  const { bridge, messages, link, ack } = client();
  link(null);
  let reads = 0;
  const file = { size:1, slice() { reads++; return new Blob(['x']); } };
  const task = bridge.save(file, 'a.txt', () => true, { progress:() => bridge.cancel() });
  await ack('next');
  assert.equal(await task, false);
  assert.equal(reads, 0);
  assert.deepEqual(messages.map(m => m.op), ['open', 'cancel']);
});
