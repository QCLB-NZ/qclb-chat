// The test APK drives the bundled composer. No real document or network.
(async () => {
  const Q = await import(location.origin + '/qcrypto.js');
  const { uploadChunkSize:chunk, fileContext } = await import(location.origin + '/file-parts.js');
  const size = 2 * chunk + 83;
  const status = window.pauseFixture = { starts:0, puts:0, sends:0 };
  const remote = { id:crypto.randomUUID(), chunkSize:chunk, offset:0, size:size + 16 };
  const bytes = Uint8Array.from({ length:size }, (_, i) => i % 233);
  const previous = window.fetch, parts = [];
  const json = data => new Response(JSON.stringify(data));
  const check = ok => { if (!ok) throw new Error(); };
  let clientId;
  window.fetch = async (path, opts) => {
    try {
      if (path === '/api/files/upload' && opts.method === 'POST') {
        const body = JSON.parse(opts.body);
        if (!clientId) clientId = body.clientId;
        check(clientId && clientId === body.clientId && body.size === remote.size && ++status.starts <= 2);
        return json(remote);
      }
      if (path.startsWith('/api/files/upload?')) {
        check(opts.method === 'PUT' && path === '/api/files/upload?id=' + remote.id + '&offset=' + remote.offset);
        check(opts.body.byteLength === Math.min(chunk, remote.size - remote.offset));
        parts.push(opts.body);
        remote.offset += opts.body.byteLength;
        if (++status.puts === 2) {
          // Commit the bytes but hold the ACK until the user pauses.
          return new Promise((resolve, reject) => {
            opts.signal.addEventListener('abort', () => {
              status.aborted = true;
              reject(opts.signal.reason);
            }, { once:true });
          });
        }
        return json(remote);
      }
      if (path.startsWith('/api/messages?since=1&') && path.endsWith('&wait=0')) {
        status.synced = true;
        return json({ messages:[] });
      }
      if (path === '/api/messages' && opts.method === 'POST') {
        const body = JSON.parse(opts.body);
        check(++status.sends === 1 && body.clientId === clientId && body.file === remote.id && body.to === 'bob');
        check(status.starts === 2 && status.puts === 3 && remote.offset === remote.size);
        const { attachment, t } = await window.fixtureReadReply(body);
        check(t === 'test caption' && attachment.name === 'pause.bin' && attachment.id === remote.id);
        const data = await new Blob(parts).arrayBuffer();
        const plain = new Uint8Array(await Q.openBytes(attachment, data, fileContext('androidtest', clientId)));
        check(plain.length === size && plain.every((value, i) => value === i % 233));
        plain.fill(0);
        status.verified = true;
        return json({ id:2, ts:Date.now() });
      }
      return previous(path, opts);
    } catch (e) { window.fixtureFailed = true; throw e; }
  };
  const transfer = new DataTransfer();
  transfer.items.add(new File([bytes], 'pause.bin', { type:'application/octet-stream' }));
  bytes.fill(0);
  const input = document.querySelector('#file');
  input.files = transfer.files;
  input.dispatchEvent(new Event('change'));
  const caption = document.querySelector('#send-text');
  caption.value = 'test caption';
  caption.dispatchEvent(new Event('input'));
  document.querySelector('#send-btn').click();
})().catch(() => { window.fixtureFailed = true; });
