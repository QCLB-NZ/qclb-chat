// A separate, disposable loopback server. Never import the demo into server.js.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import * as Q from '../public/qcrypto.js';

const work = mkdtempSync(join(tmpdir(), 'qclb-local-'));
const server = spawn(process.execPath, ['server.js'], {
  cwd:fileURLToPath(new URL('..', import.meta.url)),
  env:{ ...process.env, HOST:'127.0.0.1', PORT:'0', QCLB_INVITE_FILE:undefined, QCLB_INVITE:'', QCLB_TRUST_PROXY:'0',
    QCLB_DATA_DIR:work, QCLB_REQUIRE_DB:'0', QCLB_EXPERIMENTAL_MLS:'0', QCLB_RETENTION_DAYS:'1', QCLB_SESSION_DAYS:'1' },
  stdio:['ignore','pipe','inherit'],
});
const stop = new AbortController();
function close() {
  if (stop.signal.aborted) return;
  stop.abort();
  server.kill();
}
if (process.connected) process.once('disconnect', close);
for (const signal of ['SIGINT','SIGTERM']) process.once(signal, close);
server.once('exit', code => {
  if (!stop.signal.aborted) process.exitCode = code || 1;
  stop.abort();
  rmSync(work, { recursive:true, force:true, maxRetries:3 });
});
const output = createInterface({ input:server.stdout });
const name = 'local.demo';
async function run(origin) {
  let token;
  async function request(path, payload) {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (payload) headers['Content-Type'] = 'application/json';
    const res = await fetch(origin + '/api/' + path, {
      method:payload ? 'POST' : 'GET', redirect:'error', headers,
      body:payload ? JSON.stringify(payload) : undefined, signal:stop.signal,
    });
    // A recall or key change can race a reply. Drop just that reply. In
    // particular, never re-encrypt a message for a replacement identity.
    if ((path === 'read' && res.status === 404) ||
        (path === 'messages' && [409, 429].includes(res.status))) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) throw new Error('Local demo request failed');
    return res.json();
  }
  const { privateKey, pubJwk } = await Q.generateIdentity();
  const account = { username:name, auth:await Q.deriveAuth(name, randomUUID()) };
  await request('register', { ...account, pubKey:pubJwk });
  token = (await request('login', account)).token;
  console.log('QCLB 本机试用  ' + origin);
  console.log('请注册临时账号，给 local.demo 发消息。按 Ctrl+C 结束，服务端临时数据将清除。');
  if (process.platform === 'win32' && process.argv.includes('--open')) {
    spawn('explorer.exe', [origin]).on('error', () => console.log('请在浏览器中打开上方地址。'));
  }
  const peers = new Map();
  const keyId = key => key.x + '.' + key.y;
  async function reply(peer, text) {
    const { base, key } = peers.get(peer);
    const encrypted = await Q.encryptMessage(base, name, peer, text);
    await request('messages', { to:peer, clientId:randomUUID(), ...encrypted,
      keys:{ [name]:keyId(pubJwk), [peer]:key } });
  }
  let since = 0, revision = '', directory;
  while (!stop.signal.aborted) {
    const state = await request('messages?since=' + since + '&revision=' + encodeURIComponent(revision) + '&recalls=1&wait=20');
    if (state.revision) revision = state.revision;
    if (state.directory && state.directory !== directory) {
      directory = state.directory;
      for (const { username, pubKey } of (await request('users')).users) {
        const previous = peers.get(username);
        if (username === name || previous?.key === keyId(pubKey)) continue;
        peers.set(username, { base:await Q.derivePairBase(privateKey, pubKey), key:keyId(pubKey) });
        if (!previous) await reply(username, '你好！我是本机试用助手。发一条文字消息，我会加密回复。请只使用测试内容。');
      }
    }
    for (const row of state.messages) {
      since = row.id;
      if (row.to !== name || row.group || row.recalledId || !peers.has(row.from)) continue;
      let message;
      try { message = await Q.decryptMessage(peers.get(row.from).base, row); }
      catch { continue; } // A new identity must not receive replies to older messages.
      if (message.reaction) continue;
      if (!await request('read', { id:row.id })) continue;
      await reply(row.from, message.attachment ? '收到加密附件，试用助手不会下载附件。' :
        '收到「' + Array.from(message.t).slice(0, 120).join('') + '」');
    }
  }
}
output.once('line', line => {
  const origin = /listening on (http:\/\/127\.0\.0\.1:\d+) /.exec(line)?.[1];
  if (!origin) { process.exitCode = 1; close(); return; }
  run(origin).catch(() => {
    if (stop.signal.aborted) return;
    console.error('本机试用意外中断，请关闭窗口后重试。');
    process.exitCode = 1;
    close();
  });
});
