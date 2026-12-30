import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { attachmentLimit, regularLimit, uploadParts, validParts, downloadParts, prepareFile, verifyPreparedFile, fileContext } from '../public/file-parts.js';
import { fileSize } from '../public/file-transfer.js';
import { uploadChunks } from '../public/upload.js';
import { openBytes } from '../public/qcrypto.js';

test('attachment sizes use binary units and keep one decimal for MiB', () => {
  assert.equal(fileSize(0), '0 字节');
  assert.equal(fileSize(1023), '1023 字节');
  assert.equal(fileSize(1024), '1.0 KiB');
  assert.equal(fileSize(1536), '1.5 KiB');
  assert.equal(fileSize(1048576), '1.0 MiB');
  assert.equal(fileSize(regularLimit + 105), '8.0 MiB');
});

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

test('a conflicting PUT chunk size stops progress until a fresh POST confirms the offset', async () => {
  for (const large of [false, true]) {
    const { options, positions, data, remote } = setup();
    const upload = large ? uploadParts : uploadChunks;
    if (!large) {
      remote.fileVersion = undefined;
      remote.size = chunk + 17;
      options.ct = new Uint8Array(remote.size);
      options.expectedChunkSize = chunk;
    }
    const request = async (method, path, body) => {
      if (!large && method === 'POST') return { ...remote };
      return options.request(method, path, body);
    };
    await assert.rejects(upload({ ...options, request:async (...args) => {
      const ack = await request(...args);
      if (args[0] === 'PUT') ack.chunkSize = chunk / 2;
      return ack;
    } }), /进度/);
    assert.deepEqual(positions, [0]);
    assert.equal(data.length, 1);
    const first = data[0];
    const result = await upload({ ...options, request });
    assert.equal(large ? result.id : result, remote.id);
    assert.equal(positions[1], chunk);
    assert.equal(positions.at(-1), remote.size);
    assert.equal(data[0], first);
    if (large) assert.ok(validParts(result));
  }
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

for (const length of [chunk + 123, size]) {
  const version = length > regularLimit ? 2 : undefined;
  test('prepared v' + (version || 1) + ' ciphertext resumes exactly after losing the first acknowledgement', async () => {
    const input = new Blob([bytes.subarray(0, length)]);
    const signal = new AbortController().signal;
    const prepared = await prepareFile({ ...sender, file:input, signal });
    const stored = structuredClone(prepared);
    const check = values => verifyPreparedFile({ ...sender, size:length, signal, ...stored, ...values });
    await check();
    await assert.rejects(check({ clientId:randomUUID() }));
    await assert.rejects(check({ from:'other' }));
    await assert.rejects(check({ blob:stored.blob.slice(1) }));
    const first = new Uint8Array(await stored.blob.slice(0,1).arrayBuffer());
    first[0] ^= 1;
    await assert.rejects(check({ blob:new Blob([first, stored.blob.slice(1)]) }));
    const remote = { id:randomUUID(), offset:0, chunkSize:chunk, size:stored.blob.size, fileVersion:version };
    let persisted = false;
    const blocks = [];
    async function request(method, url, body) {
      if (method === 'POST') {
        assert.equal(body.clientId, sender.clientId);
        assert.equal(body.fileVersion, version);
        assert.equal(body.size, remote.size);
        return { ...remote };
      }
      assert.equal(method, 'PUT');
      assert.ok(persisted);
      assert.equal(url, '/api/files/upload?id=' + remote.id + '&offset=' + remote.offset);
      assert.ok(body instanceof ArrayBuffer);
      blocks.push(body);
      remote.offset += body.byteLength;
      if (blocks.length === 1) throw new TypeError('lost reply');
      return { ...remote };
    }
    const options = { ...sender, request, fileVersion:version, expectedChunkSize:chunk,
      progress:async () => { await Promise.resolve(); persisted = true; } };
    await assert.rejects(uploadChunks({ ...options, ct:prepared.blob }), /lost reply/);
    persisted = false;
    assert.equal(await uploadChunks({ ...options, ct:stored.blob }), remote.id);
    assert.equal(blocks.length, Math.ceil(stored.blob.size / chunk));
    const encrypted = Buffer.concat(blocks.map(block => Buffer.from(block)));
    assert.deepEqual(encrypted, Buffer.from(await prepared.blob.arrayBuffer()));
    const plain = version === 2
      ? await (await downloadParts({ ...sender, signal, attachment:{ id:remote.id, ...stored.keys },
          request:async i => response(blocks[i]), progress:() => {} })).arrayBuffer()
      : await openBytes(stored.keys, encrypted, fileContext(sender.from, sender.clientId));
    assert.deepEqual(Buffer.from(plain), bytes.subarray(0, length));
    await assert.rejects(uploadChunks({ ...options, ct:stored.blob, expectedChunkSize:chunk/2 }), /进度/);
    remote.fileVersion = version ? undefined : 2;
    await assert.rejects(uploadChunks({ ...options, ct:stored.blob }), /进度/);
  });
}

test('a cancelled preparation never publishes a partial file', async () => {
  const control = new AbortController();
  const seen = [];
  await assert.rejects(prepareFile({ ...sender, file, signal:control.signal, progress:i => {
    seen.push(i);
    control.abort();
  } }), { name:'AbortError' });
  assert.deepEqual(seen, [1]);
});

test('manual retries keep authenticated blocks across transport failures only', async () => {
  const { options, data } = setup();
  const attachment = await uploadParts(options);
  const seen = [], waits = [], done = [];
  let retries = 0;
  const download = { ...sender, attachment, signal:options.signal, progress:n => done.push(n),
    wait:async ms => waits.push(ms),
    waitForRetry:async () => { retries++; },
    request:async i => {
      seen.push(i);
      if (i === 2 && retries === 0) return new Response(null, { status:503 });
      if (i === 2 && retries === 1) throw new TypeError('offline');
      return response(data[i]);
    } };
  const blob = await downloadParts(download);
  assert.equal(retries, 2);
  assert.deepEqual(waits, [1000, 2000, 4000, 1000, 2000, 4000]);
  assert.deepEqual(seen, [0, 1, ...Array(9).fill(2), ...Array.from({ length:14 }, (_, i) => i+3)]);
  assert.equal(done.length, data.length);
  assert.ok(Buffer.from(await blob.arrayBuffer()).equals(bytes));

  for (const r of [response(data[0]), response(data[1], 12), new Response(null, { status:401 }),
    new Response(null, { status:404 })]) {
    await assert.rejects(downloadParts({ ...download, request:async i => i ? r : response(data[0]) }));
  }
  assert.equal(retries, 2);
});

test('cancelling while waiting for a manual retry discards the prefix', async () => {
  const { options, data, controller } = setup();
  const attachment = await uploadParts(options);
  const seen = [];
  await assert.rejects(downloadParts({ ...sender, attachment, signal:controller.signal, progress:() => {},
    wait:async () => {}, waitForRetry:async () => controller.abort(),
    request:async i => {
      seen.push(i);
      if (i > 0) throw new TypeError('offline');
      return response(data[i]);
    } }), { name:'AbortError' });
  assert.deepEqual(seen, [0, 1, 1, 1, 1]);
});

test('manual pause interrupts a request and backoff without losing verified blocks', async () => {
  const { options, data } = setup();
  const attachment = await uploadParts(options);
  const seen = [], done = [];
  let pauseDownload, pauses = 0;
  const download = downloadParts({ ...sender, attachment, signal:options.signal,
    onPauseReady:pause => { pauseDownload = pause; },
    waitForRetry:async manual => {
      assert.equal(manual, true);
      pauses++;
      assert.ok(pauses <= 3);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(done.length, pauses === 3 ? data.length : 1);
    },
    progress:n => {
      done.push(n);
      if (n === size) pauseDownload();
    },
    wait:async (ms, signal) => {
      assert.equal(ms, 1000);
      pauseDownload();
      signal.throwIfAborted();
    },
    request:async (i, signal) => {
      seen.push(i);
      if (i === 1 && pauses === 0) {
        pauseDownload();
        signal.throwIfAborted();
      }
      if (i === 1 && pauses === 1) throw new TypeError('offline');
      return response(data[i]);
    } });
  const blob = await download;
  assert.equal(pauses, 3);
  assert.deepEqual(seen, [0, 1, 1, ...data.slice(1).map((_, i) => i + 1)]);
  assert.ok(Buffer.from(await blob.arrayBuffer()).equals(bytes));
});

test('cancellation queued by the final progress callback prevents delivery', async () => {
  const { options, data, controller } = setup();
  const attachment = await uploadParts(options);
  const reason = new DOMException('cancelled at EOF', 'AbortError');
  await assert.rejects(downloadParts({ ...sender, attachment, signal:controller.signal,
    request:async i => response(data[i]),
    progress(done, total) {
      if (done === total) queueMicrotask(() => controller.abort(reason));
    },
  }), error => error === reason);
});

test('cancelling immediately after resuming at EOF discards all verified blocks', async () => {
  const { options, data, controller } = setup();
  const attachment = await uploadParts(options);
  const reason = new DOMException('cancelled on resume', 'AbortError');
  let pauseDownload, requests = 0;
  await assert.rejects(downloadParts({ ...sender, attachment, signal:controller.signal,
    request:async i => { requests++; return response(data[i]); },
    onPauseReady:pause => { pauseDownload = pause; },
    progress(done, total) { if (done === total) pauseDownload(); },
    waitForRetry(manual) {
      assert.equal(manual, true);
      return new Promise(resolve => queueMicrotask(() => {
        resolve();
        controller.abort(reason);
      }));
    },
  }), error => error === reason);
  assert.equal(requests, data.length);
});

test('rate-limited downloads honor Retry-After without repeating verified blocks', async () => {
  const { options, data } = setup();
  const attachment = await uploadParts(options);
  const waits = [], seen = [];
  const headers = { Date:'Wed, 21 Oct 2015 07:28:00 GMT' };
  const replies = [
    [429, '6'], [503, 'Wed, 21 Oct 2015 07:28:09 GMT'], [429, '1'],
  ];
  const blob = await downloadParts({ ...sender, attachment, signal:options.signal, progress:() => {},
    wait:async ms => waits.push(ms),
    request:async i => {
      seen.push(i);
      if (i !== 1 || !replies.length) return response(data[i]);
      const [status, delay] = replies.shift();
      return new Response(null, { status, headers:{ ...headers, 'Retry-After':delay } });
    } });
  assert.deepEqual(waits, [6000, 9000, 4000]);
  assert.deepEqual(seen.slice(0, 6), [0, 1, 1, 1, 1, 2]);
  assert.ok(Buffer.from(await blob.arrayBuffer()).equals(bytes));
});

test('long retry hints stop automatic requests and manual cancellation releases progress', async () => {
  const { options, data, controller } = setup();
  const attachment = await uploadParts(options);
  const seen = [];
  await assert.rejects(downloadParts({ ...sender, attachment, signal:controller.signal, progress:() => {},
    wait:async () => assert.fail('unexpected automatic retry'),
    waitForRetry:async manual => { assert.equal(manual, false); controller.abort(); },
    request:async i => {
      seen.push(i);
      return i === 0 ? response(data[i]) :
        new Response(null, { status:503, headers:{ 'Retry-After':'999999999999' } });
    } }), { name:'AbortError' });
  assert.deepEqual(seen, [0, 1]);
});

test('invalid retry hints use normal backoff and never override an access error', async () => {
  const { options } = setup();
  const attachment = await uploadParts(options);
  const waits = [];
  const replies = [[429, '-1'], [503, 'invalid'], [401, '15']];
  await assert.rejects(downloadParts({ ...sender, attachment, signal:options.signal, progress:() => {},
    wait:async ms => waits.push(ms),
    request:async () => {
      const [status, hint] = replies.shift();
      return new Response(null, { status, headers:{ 'Retry-After':hint } });
    } }), { status:401 });
  assert.deepEqual(waits, [1000, 2000]);
});
