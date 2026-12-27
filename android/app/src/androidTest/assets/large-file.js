// This runs only in the separate instrumentation APK. Exercise the packaged
// encryption and receiving code, with all network responses supplied in memory.
(async () => {
  const Q = await import(location.origin + '/qcrypto.js');
  const { uploadParts } = await import(location.origin + '/file-parts.js');
  const from = 'bob', to = 'androidtest', clientId = crypto.randomUUID(), id = crypto.randomUUID();
  const peer = await Q.generateIdentity();
  const base = await Q.derivePairBase(peer.privateKey, window.fixturePublicKey);
  window.fixtureReadReply = message => Q.decryptMessage(base, { ...message, from:to });
  const bytes = new Uint8Array(8 * 1024 * 1024 + 123);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 251;
  const file = new File([bytes], 'verified.bin', { type:'application/octet-stream' });
  const parts = [];
  const remote = { id, offset:0, chunkSize:524288, fileVersion:2 };
  const attachment = await uploadParts({
    file, from, clientId, state:{}, signal:new AbortController().signal, progress:() => {},
    async request(method, path, body) {
      if (method === 'POST') remote.size = body.size;
      else { parts.push(body); remote.offset += body.byteLength; }
      return { ...remote };
    },
  });
  const message = { from, to, clientId, file:id, fileVersion:2, ts:Date.now(), id:1,
    ...await Q.encryptMessage(base, from, to, '', { attachment }) };
  const previous = window.fetch;
  const json = obj => new Response(JSON.stringify(obj));
  window.fetch = async (path, opts) => {
    if (path === '/api/users') return json({ users:[{ username:to, pubKey:window.fixturePublicKey },
      { username:from, pubKey:peer.pubJwk }] });
    if (path.startsWith('/api/messages?since=0&')) return json({ groups:[], reads:{}, messages:[message],
      revision:'fixture', directory:'fixture' });
    if (path.startsWith('/api/files?message=1&part=')) {
      const part = parts[Number(path.split('part=')[1])];
      return new Response(part, { headers:{ 'Content-Length':String(part.byteLength) } });
    }
    return previous(path, opts);
  };
  window.dispatchEvent(new Event('online'));
})().catch(() => { window.fixtureFailed = true; });
