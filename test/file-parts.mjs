import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { attachmentLimit, regularLimit, uploadParts, validParts, downloadParts } from '../public/file-parts.js';

const chunk = 524288;
const size = regularLimit + 105;
const bytes = Buffer.alloc(size, 143);
bytes.set([1, 2, 3, 4], size - 4);
const sender = { clientId:randomUUID(), from:'alice' };
const file = {
  size, name:'data.bin', type:'application/octet-stream',
  slice(start, end) {
    assert.equal(end - start, chunk - 16);
    return new Blob([bytes.subarray(start, end)]);
  },
};
function setup() {
  const remote = { id:randomUUID(), offset:0, fileVersion:2, chunkSize:chunk, size:size + 17 * 16 };
  const data = [], positions = [];
  const controller = new AbortController();
  const options = { ...sender, file, state:{}, signal:controller.signal,
    progress(id, offset, total) {
      assert.equal(id, remote.id);
      assert.equal(total, remote.size);
      positions.push(offset);
    },
    async request(method, path, body) {
      if (method === 'POST') {
        assert.deepEqual(body, { clientId:sender.clientId, size:remote.size, fileVersion:2 });
      } else {
        assert.equal(method, 'PUT');
        assert.equal(path, '/api/files/upload?id=' + remote.id + '&offset=' + remote.offset);
        assert.equal(body.byteLength, Math.min(chunk, remote.size - remote.offset));
        data[remote.offset / chunk] = body;
        remote.offset += body.byteLength;
      }
      return { ...remote };
    },
  };
  return { remote, options, data, positions, controller };
}
const response = (ct, length = ct.byteLength) => new Response(ct, { headers:{ 'Content-Length':String(length) } });

test('large attachments require explicit and compatible server limits', () => {
  const max = 64 * 1024 * 1024;
  for (const config of [null, {}, { maxAttachmentBytes:max }, { chunkSize:chunk, maxAttachmentBytes:max+1 },
    { chunkSize:chunk/2, maxAttachmentBytes:max }]) assert.equal(attachmentLimit(config), regularLimit);
  assert.equal(attachmentLimit({ chunkSize:chunk, maxAttachmentBytes:max }), max);
});

test('lost requests reuse the same block, lost acknowledgements advance even at EOF', async () => {
  const { options, remote, positions, data } = setup();
  let missed;
  const request = async (method, path, body) => {
    if (method === 'PUT' && !missed) { missed = body; throw new TypeError(); }
    const result = await options.request(method, path, body);
    if (method === 'PUT' && [chunk, remote.size].includes(result.offset)) throw new TypeError();
    return result;
  };
  for (let n = 0; n < 3; n++) await assert.rejects(uploadParts({ ...options, request }), TypeError);
  const attachment = await uploadParts({ ...options, request });
  assert.equal(missed, data[0]);
  assert.equal(options.state.pending, null);
  assert.equal(positions.at(-1), remote.size);
  assert.equal(data.length, 17);
  assert.ok(validParts(attachment));
  assert.equal(new Set(attachment.parts.map(s => s.key)).size, data.length);
  assert.equal(JSON.stringify(attachment).includes('"ct"'), false);
  const waits = [], seen = [], done = [];
  const blob = await downloadParts({ ...sender, attachment, signal:options.signal, progress:n => done.push(n),
    wait:async ms => waits.push(ms),
    request:async i => {
      seen.push(i);
      if (i === 1 && waits.length < 2) return new Response(null, { status:503 });
      return response(data[i]);
    } });
  assert.deepEqual(waits, [1000, 2000]);
  assert.deepEqual(seen.slice(0, 5), [0, 1, 1, 1, 2]);
  assert.equal(done.at(-1), size);
  assert.ok(Buffer.from(await blob.arrayBuffer()).equals(bytes));
});

test('resumption rejects unknown offsets, restarts with fresh keys and checks every ack', async () => {
  const { remote, options, data } = setup();
  remote.offset = chunk;
  await assert.rejects(uploadParts(options), /缺少/);
  remote.offset = 0;
  await assert.rejects(uploadParts({ ...options, request:async (method, path, body) => {
    const info = await options.request(method, path, body);
    if (method === 'PUT') info.fileVersion = 1;
    return info;
  } }), /进度/);
  const old = data[0];
  remote.id = randomUUID(); remote.offset = 0;
  const before = await uploadParts(options);
  assert.notDeepEqual(old, data[0]);
  remote.offset = 16 * chunk;
  const after = await uploadParts(options);
  assert.deepEqual(before.parts.slice(0, 16), after.parts.slice(0, 16));
  assert.notEqual(before.parts[16].key, after.parts[16].key);
});

test('malformed manifests and responses, mixed blocks and a wrong message context cannot yield a file', async () => {
  const { options, data } = setup();
  const attachment = await uploadParts(options);
  for (const patch of [{ parts:[] }, { size:regularLimit }, { v:1 }, { id:'invalid' },
    { parts:[{ key:'invalid' }, ...attachment.parts.slice(1)] }]) assert.ok(!validParts({ ...attachment, ...patch }));
  const download = { ...sender, attachment, signal:options.signal, progress:() => {}, request:async i => response(data[i]) };
  await assert.rejects(downloadParts({ ...download, clientId:randomUUID() }), { name:'OperationError' });
  await assert.rejects(downloadParts({ ...download, request:async () => response(data[1]) }), { name:'OperationError' });
  for (const r of [response(data[0], chunk+1), response(new Uint8Array(chunk+1), chunk),
    response(new Uint8Array(1), chunk), new Response(null, { status:404 })]) {
    let calls = 0;
    await assert.rejects(downloadParts({ ...download, request:async () => { calls++; return r; } }));
    assert.equal(calls, 1);
  }
  const delays = [];
  await assert.rejects(downloadParts({ ...download, wait:async ms => delays.push(ms),
    request:async () => { throw new TypeError(); } }), TypeError);
  assert.deepEqual(delays, [1000, 2000, 4000]);
});

test('cancelling a transfer prevents subsequent block requests', async () => {
  const { options, controller, data } = setup();
  await assert.rejects(uploadParts({ ...options, progress:(_, offset) => { if (offset) controller.abort(); } }),
    { name:'AbortError' });
  assert.equal(data.length, 1);
  const ctrl = new AbortController();
  const attachment = await uploadParts({ ...options, signal:ctrl.signal });
  let calls = 0;
  await assert.rejects(downloadParts({ ...sender, attachment, signal:ctrl.signal,
    progress:() => ctrl.abort(), request:async i => { calls++; return response(data[i]); } }), { name:'AbortError' });
  assert.equal(calls, 1);
});
