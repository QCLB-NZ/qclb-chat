// v2 only. A transport chunk is one independently authenticated ciphertext.
// The small-file v1 implementation and its wire format remain in upload.js.
import { sealBytes, openBytes } from './qcrypto.js';

export const regularLimit = 8 * 1024 * 1024;
const maxSize = 64 * 1024 * 1024;
const chunk = 512 * 1024;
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
    if (!state.pending) {
      const bytes = new Uint8Array(await file.slice(i * segment, (i + 1) * segment).arrayBuffer());
      try {
        signal.throwIfAborted();
        if (bytes.length !== Math.min(segment, file.size - i * segment)) throw new Error('无法读取完整分块');
        state.pending = await sealBytes(bytes, context(from, clientId, file.size, i));
      } finally { bytes.fill(0); }
    }
    signal.throwIfAborted();
    const next = await request('PUT', path + '?id=' + id + '&offset=' + i * chunk, state.pending.ct);
    const end = Math.min(size, (i + 1) * chunk);
    if (next.id !== id || next.fileVersion !== 2 || next.size !== size || next.offset !== end)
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
      throw Object.assign(new Error(r.ok ? '分块长度不匹配' : '无法下载分块'), { status:r.status });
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

// Retry only the current transport request. A failed authentication or invalid
// manifest ends the whole download, with no partial result exposed to the UI.
export async function downloadParts({ attachment:a, from, clientId, request, signal, progress, wait = pause }) {
  if (!validParts(a) || !validId(clientId)) throw new Error('附件分块信息无效');
  const blobs = [];
  for (let i = 0; i < a.parts.length; i++) {
    const length = Math.min(segment, a.size - i * segment);
    let encrypted;
    for (let attempt = 0; ; attempt++) {
      try {
        encrypted = await fetchBlock(request, i, length + 16, signal);
        break;
      } catch (e) {
        signal.throwIfAborted();
        const transient = e instanceof TypeError || e.name === 'TimeoutError' ||
          [408, 500, 502, 503, 504].includes(e.status);
        if (!transient || attempt === 3) throw e;
        await wait(1000 * 2 ** attempt, signal);
      }
    }
    signal.throwIfAborted();
    const data = new Uint8Array(await openBytes(a.parts[i], encrypted, context(from, clientId, a.size, i)));
    try {
      signal.throwIfAborted();
      if (data.length !== length) throw new Error('解密长度不匹配');
      blobs.push(new Blob([data]));
    } finally { data.fill(0); }
    progress(i * segment + length, a.size);
  }
  signal.throwIfAborted();
  return new Blob(blobs, { type:'application/octet-stream' });
}
