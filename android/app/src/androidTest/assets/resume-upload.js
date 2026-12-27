// Instrumentation APK only. All responses and file bytes are local fixtures.
(async phase => {
  const Q = await import(location.origin + '/qcrypto.js');
  const { prepareFile, fileContext, uploadChunkSize } = await import(location.origin + '/file-parts.js');
  const { localUploads, canStoreUploads } = await import(location.origin + '/upload-store.js');
  const { uploadChunks } = await import(location.origin + '/upload.js');
  const check = pass => { if (!pass) throw new Error(); };
  const from = 'androidtest', signal = new AbortController().signal;
  const size = 2 * uploadChunkSize + 83;
  check(canStoreUploads());
  const identity = await Q.unwrapIdentity(JSON.parse(localStorage['qclb.identity.' + from]), from, 'emulator-only');
  const store = localUploads({ user:from, identity, expired:() => {}, warn:() => {} });
  if (phase === 'save') {
    const bytes = Uint8Array.from({ length:size }, (_, i) => i % 239);
    const file = new File([bytes], 'resume.bin', { type:'application/octet-stream' });
    const id = crypto.randomUUID(), prepared = await prepareFile({ from, file, clientId:id, signal });
    bytes.fill(0);
    await store.enable();
    const job = { id, from, name:'bob', text:'local fixture', file, prepared };
    check(await store.save(job, signal));
    job.uploadId = crypto.randomUUID();
    check(await store.checkpoint(job));
    // Intentionally leave the first page holding the job until WebView.reload.
    window.uploadFixture = 'saved';
    return;
  }

  let recovered;
  await store.restore(job => { recovered = job; return true; });
  check(recovered?.file.name === 'resume.bin' && recovered.text === 'local fixture');
  const { id:clientId, uploadId:id, prepared } = recovered;
  check(store.owns(clientId));
  const remote = { id, chunkSize:uploadChunkSize, size:prepared.blob.size, offset:uploadChunkSize };
  const blocks = [prepared.blob.slice(0, uploadChunkSize)];
  await uploadChunks({ clientId, ct:prepared.blob, expectedChunkSize:uploadChunkSize, progress:() => {},
    async request(method, path, body) {
      if (method === 'POST') check(body.clientId === clientId && body.size === remote.size);
      else {
        check(method === 'PUT' && path === '/api/files/upload?id=' + id + '&offset=' + remote.offset);
        blocks.push(body);
        remote.offset += body.byteLength;
      }
      return { ...remote };
    },
  });
  check(remote.offset === remote.size && blocks.length === 3);
  const ct = await new Blob(blocks).arrayBuffer();
  const bytes = new Uint8Array(await Q.openBytes(prepared.keys, ct, fileContext(from, clientId)));
  check(bytes.length === size && bytes.every((byte, i) => byte === i % 239));
  bytes.fill(0);
  await store.forget(clientId);
  check(!store.owns(clientId));
  await store.clear();
  check(!store.enabled());
  store.close();
  window.uploadFixture = 'restored';
})(window.uploadPhase).catch(() => { window.uploadFixture = 'failed'; });
