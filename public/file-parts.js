// With v2 each transport chunk is one independently authenticated ciphertext.
import { sealBytes, openBytes } from './qcrypto.js';

export const regularLimit = 8 * 1024 * 1024;
const maxSize = 64 * 1024 * 1024;
export const uploadChunkSize = 512 * 1024;
const chunk = uploadChunkSize;
const segment = chunk - 16;
const path = '/api/files/upload';
const count = size => Math.ceil(size / segment);
const context = (from, clientId, size, i) => 'qclb/file/v2|' + from + '|' + clientId + '|' + size + '|' + i;
const validSize = size => Number.isSafeInteger(size) && size > regularLimit && size <= maxSize;
const validId = id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);

export function attachmentLimit(config) {
  const size = config?.maxAttachmentBytes;
  return config?.chunkSize === chunk && validSize(size) ? size : regularLimit;
}

export function validParts(a) {
  return a?.v === 2 && validId(a.id) && validSize(a.size) &&
    Array.isArray(a.parts) && a.parts.length === count(a.size) &&
    a.parts.every(p => typeof p?.key === 'string' && /^[a-zA-Z0-9+/]{43}=$/.test(p.key) &&
      typeof p.iv === 'string' && /^[a-zA-Z0-9+/]{16}$/.test(p.iv));
}

export const fileContext = (from, id) => 'qclb/file/v1|' + from + '|' + id;

async function sealPart(file, from, clientId, i, signal) {
  const bytes = new Uint8Array(await file.slice(i * segment, (i + 1) * segment).arrayBuffer());
  try {
    signal.throwIfAborted();
    if (bytes.length !== Math.min(segment, file.size - i * segment)) throw new Error('无法读取完整分块');
    return await sealBytes(bytes, context(from, clientId, file.size, i));
  } finally { bytes.fill(0); }
}

// For optional cross-reload recovery, prepare a single immutable ciphertext.
// An interrupted job can then resume at any confirmed transport offset without
// re-reading the original file, reusing a nonce or changing the wire format.
export async function prepareFile({ file, from, clientId, signal, progress }) {
  signal.throwIfAborted();
  if (!validId(clientId) || !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > maxSize)
    throw new Error('附件参数无效');
  if (file.size <= regularLimit) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    try {
      signal.throwIfAborted();
      if (bytes.byteLength !== file.size) throw new Error('无法读取完整文件');
      const { ct, ...keys } = await sealBytes(bytes, fileContext(from, clientId));
      signal.throwIfAborted();
      return { blob:new Blob([ct]), keys };
    } finally { bytes.fill(0); }
  }
  const parts = [], blocks = [];
  for (let i = 0; i < count(file.size); i++) {
    signal.throwIfAborted();
    const { ct, ...keys } = await sealPart(file, from, clientId, i, signal);
    blocks.push(new Blob([ct]));
    parts.push(keys);
    progress?.(i+1, count(file.size));
  }
  signal.throwIfAborted();
  return { blob:new Blob(blocks), keys:{ v:2, size:file.size, parts } };
}

// Check the entire stored copy, including the already uploaded prefix, before
// offering a retry. Do not expose decrypted bytes or keep them in the queue.
export async function verifyPreparedFile({ from, clientId, size, blob, keys, signal }) {
  signal.throwIfAborted();
  const large = size > regularLimit;
  if (!validId(clientId) || !(blob instanceof Blob) || !Number.isSafeInteger(size) ||
      size <= 0 || size > maxSize || blob.size !== size + 16 * (large ? count(size) : 1) ||
      (large ? !validParts({ ...keys, id:clientId }) || keys.size !== size : keys?.v !== undefined))
    throw new Error('保存的附件格式无效');
  for (let i = 0; i < (large ? count(size) : 1); i++) {
    const bytes = await (large ? blob.slice(i*chunk, (i+1)*chunk) : blob).arrayBuffer();
    signal.throwIfAborted();
    const plain = await openBytes(large ? keys.parts[i] : keys, bytes,
      large ? context(from, clientId, size, i) : fileContext(from, clientId));
    new Uint8Array(plain).fill(0);
    signal.throwIfAborted();
  }
}

function ack(state) {
  const { key, iv } = state.pending;
  state.parts.push({ key, iv });
  state.pending = null;
}

// Keep the confirmed keys and at most one unconfirmed ciphertext in this page.
// If the PUT reached the server but its reply was lost, promote the pending key
// on the next POST. Never associate an unknown block with a newly generated key.
export async function uploadParts({ file, from, clientId, state, request, progress, signal }) {
  if (!validSize(file.size) || !validId(clientId)) throw new Error('分块附件参数无效');
  signal.throwIfAborted();
  const size = file.size + count(file.size) * 16;
  const init = await request('POST', path, { clientId, fileVersion:2, size });
  const { id, offset } = init;
  if (!validId(id) || init.size !== size || init.chunkSize !== chunk || init.fileVersion !== 2 ||
      !Number.isSafeInteger(offset) || offset < 0 || offset > size || (offset !== size && offset % chunk))
    throw new Error('无法确认大文件进度');
  const confirmed = Math.ceil(offset / chunk);
  if (state.id !== id) {
    if (confirmed) throw new Error('缺少已上传分块的密钥');
    Object.assign(state, { id, file, clientId, from, parts:[], pending:null });
  }
  if (file !== state.file || state.clientId !== clientId || state.from !== from)
    throw new Error('附件或发送者已变化');
  if (confirmed > state.parts.length) {
    if (!state.pending || confirmed !== state.parts.length + 1) throw new Error('分块进度不匹配');
    ack(state);
  } else if (confirmed < state.parts.length) {
    // Only the confirmed prefix survived. Regenerate the rest with fresh keys.
    state.parts.length = confirmed;
    state.pending = null;
  }
  progress(id, offset, size);
  if (init.busy) throw Object.assign(new Error('等待上一个分块写入'), { code:'UPLOAD_BUSY' });
  for (let i = confirmed; i < count(file.size); i++) {
    signal.throwIfAborted();
    if (!state.pending) state.pending = await sealPart(file, from, clientId, i, signal);
    signal.throwIfAborted();
    const next = await request('PUT', path + '?id=' + id + '&offset=' + i * chunk, state.pending.ct);
    const end = Math.min(size, (i + 1) * chunk);
    if ((next.chunkSize !== undefined && next.chunkSize !== chunk) ||
        next.id !== id || next.fileVersion !== 2 || next.size !== size || next.offset !== end)
      throw new Error('分块进度不匹配');
    ack(state);
    progress(id, end, size);
  }
  signal.throwIfAborted();
  return { id, v:2, size:file.size, name:file.name, type:file.type, parts:state.parts.slice() };
}

function pause(ms, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    function cancel() { clearTimeout(timer); reject(signal.reason); }
    signal.addEventListener('abort', cancel, { once:true });
  });
}

function retryDelay(response) {
  if (response.status !== 429 && response.status !== 503) return 0;
  const hint = response.headers.get('Retry-After');
  if (!hint) return 0;
  if (/^[0-9]+$/.test(hint)) return Number(hint) * 1000;
  // Compare HTTP dates on the server's clock when available.
  const until = Date.parse(hint);
  if (!Number.isFinite(until) || new Date(until).toUTCString() !== hint) return 0;
  const sent = Date.parse(response.headers.get('Date'));
  return Math.max(0, until - (Number.isFinite(sent) ? sent : Date.now()));
}

async function fetchBlock(request, i, expected, signal) {
  signal.throwIfAborted();
  const ctrl = new AbortController();
  const cancel = () => ctrl.abort(signal.reason);
  signal.addEventListener('abort', cancel, { once:true });
  const timer = setTimeout(() => ctrl.abort(new DOMException('分块下载超时', 'TimeoutError')), 60000);
  let reader;
  try {
    const r = await request(i, ctrl.signal);
    if (!r.ok || r.headers.get('content-length') !== String(expected) || !r.body) {
      await r.body?.cancel().catch(() => {});
      throw Object.assign(new Error(r.ok ? '分块长度不匹配' : '无法下载分块'), {
        status:r.status, retryAfter:retryDelay(r),
      });
    }
    // Check bytes as they arrive, even if the response uses content encoding.
    const bytes = new Uint8Array(expected);
    reader = r.body.getReader();
    let position = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (position + value.length > expected) throw new Error('分块过长');
      bytes.set(value, position);
      position += value.length;
    }
    if (position !== expected) throw new Error('分块不完整');
    return bytes;
  } catch (e) {
    await reader?.cancel().catch(() => {});
    ctrl.signal.throwIfAborted();
    throw e;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
  }
}

// Only temporary transport failures may offer a retry. Invalid lengths, access
// errors and authentication failures always discard the entire download.
async function requestBlock(request, i, expected, signal, wait, canRetry) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetchBlock(request, i, expected, signal);
    } catch (e) {
      signal.throwIfAborted();
      const transient = e instanceof TypeError || e.name === 'TimeoutError' ||
        [408, 429, 500, 502, 503, 504].includes(e.status);
      if (!transient) throw e;
      const delay = Math.max(1000 * 2 ** attempt, e.retryAfter || 0);
      // Never shorten a long server delay or overflow a browser timer.
      if (attempt === 3 || delay > 60000) {
        if (canRetry) return null;
        throw e;
      }
      await wait(delay, signal);
    }
  }
}

export async function downloadParts({ attachment:a, from, clientId, request, signal, progress,
  wait = pause, waitForRetry, onPauseReady }) {
  if (!validParts(a) || !validId(clientId)) throw new Error('附件分块信息无效');
  const blobs = [];
  // Pausing interrupts network I/O and backoff, never the lifetime signal.
  const paused = new DOMException('下载已暂停', 'AbortError');
  while (blobs.length < a.parts.length) {
    signal.throwIfAborted();
    const transport = new AbortController();
    const cancel = () => transport.abort(signal.reason);
    signal.addEventListener('abort', cancel, { once:true });
    try {
      if (waitForRetry) onPauseReady?.(() => transport.abort(paused));
      while (blobs.length < a.parts.length) {
        const i = blobs.length;
        const length = Math.min(segment, a.size - i * segment);
        const encrypted = await requestBlock(request, i, length + 16, transport.signal, wait, i && waitForRetry);
        if (!encrypted) break;
        signal.throwIfAborted();
        const data = new Uint8Array(await openBytes(a.parts[i], encrypted, context(from, clientId, a.size, i)));
        try {
          signal.throwIfAborted();
          if (data.length !== length) throw new Error('解密长度不匹配');
          blobs.push(new Blob([data]));
        } finally { data.fill(0); }
        await progress(i * segment + length, a.size);
        transport.signal.throwIfAborted();
      }
    } catch (error) {
      if (error !== paused) throw error;
    } finally {
      signal.removeEventListener('abort', cancel);
    }
    signal.throwIfAborted();
    const manual = transport.signal.reason === paused;
    if (manual || blobs.length < a.parts.length) await waitForRetry(manual);
  }
  signal.throwIfAborted();
  return new Blob(blobs, { type:'application/octet-stream' });
}
