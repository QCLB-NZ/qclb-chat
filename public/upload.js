const path = '/api/files/upload';
const validId = id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id);

// Split the existing AES-GCM ciphertext, never the plaintext. Re-initialize on
// each retry so losing a successful PUT response does not duplicate that block.
export async function uploadChunks({ clientId, ct, request, progress }) {
  const size = ct.byteLength;
  const state = await request('POST', path, { size, clientId });
  const { id, chunkSize } = state;
  let offset = state.offset;
  if (!validId(id) || state.size !== size || !Number.isSafeInteger(chunkSize) || chunkSize < 1 ||
      !Number.isSafeInteger(offset) || offset < 0 || offset > size || (offset !== size && offset % chunkSize))
    throw new Error('无法确认附件进度');
  progress(id, offset, size);
  if (state.busy) throw Object.assign(new Error('等待上一个分片写入'), { code:'UPLOAD_BUSY' });
  while (offset < size) {
    const end = Math.min(offset + chunkSize, size);
    const next = await request('PUT', path + '?id=' + id + '&offset=' + offset, ct.slice(offset, end));
    if (next.id !== id || next.offset !== end || next.size !== size) throw new Error('分片进度不匹配');
    offset = end;
    progress(id, offset, size);
  }
  return id;
}
