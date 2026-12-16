// QCLB 前端：UI、状态、长轮询。所有加密运算在 qcrypto.js 中完成。
// 渲染一律使用 textContent，不使用 innerHTML，防止 XSS 窃取内存中的私钥。
import * as Q from './qcrypto.js';

const $ = (id) => document.getElementById(id);
const LS_ID = (u) => `qclb.identity.${u}`;   // 口令封装后的私钥
const LS_KNOWN = (u) => `qclb.known.${u}`;   // TOFU：已信任的联系人公钥指纹
const LS_BACKUP = (u) => `qclb.backup.${u}`; // 是否已导出过密钥备份
const USERNAME_RE = /^[a-z0-9][a-z0-9_.-]{2,31}$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const S = {
  mode: 'login', config: {}, importedBlob: null,
  token: null, me: null, priv: null, myPub: null, myFp: '',
  users: new Map(),   // name -> {username, pubKey, fp, keyChanged}
  known: {},          // name -> fp
  bases: new Map(),   // name -> Promise<CryptoKey(HKDF)>
  msgs: new Map(),    // name -> [{id, from, to, ts, text, bad}]
  seen: new Set(), lastId: 0,
  unread: new Map(), active: null,
  pollGen: 0, pollAbort: null,
  swReg: null, installPrompt: null,
};

// ---------------- 通用 ----------------
async function api(method, path, body, signal) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (S.token) headers.Authorization = 'Bearer ' + S.token;
  const res = await fetch(path, { method, headers, body: body ? JSON.stringify(body) : undefined, signal, cache: 'no-store' });
  let data = {};
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) {
    const err = new Error(data.error || `请求失败 (${res.status})`);
    err.status = res.status;
    if (res.status === 401 && S.token && path !== '/api/keys') { logout(true); }
    throw err;
  }
  return data;
}

async function withBusy(fn) {
  $('busy').classList.remove('hidden');
  try { return await fn(); } finally { $('busy').classList.add('hidden'); }
}

let toastTimer;
function toast(text) {
  const t = $('toast');
  t.textContent = text; t.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), 3500);
}

function authMsg(text, ok = false) {
  $('auth-msg').textContent = text;
  $('auth-msg').classList.toggle('ok', ok);
}

const fmtTime = (ts) => new Date(ts).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });

// ---------------- 登录 / 注册 ----------------
function setMode(mode) {
  S.mode = mode;
  $('tab-login').classList.toggle('active', mode === 'login');
  $('tab-register').classList.toggle('active', mode === 'register');
  document.querySelectorAll('.reg-only').forEach((el) => el.classList.toggle('hidden', mode !== 'register'));
  if (mode === 'register' && !S.config.inviteRequired) document.querySelector('.invite-row').classList.add('hidden');
  $('f-password').autocomplete = mode === 'register' ? 'new-password' : 'current-password';
  $('auth-submit').textContent = mode === 'register' ? '生成密钥并注册' : '登录';
  authMsg('');
}

async function onAuthSubmit(ev) {
  ev.preventDefault();
  const username = $('f-username').value.trim().toLowerCase();
  const password = $('f-password').value;
  if (!USERNAME_RE.test(username)) return authMsg('用户名需为 3-32 位小写字母/数字/._-');
  if (password.length < 8) return authMsg('口令至少 8 位');
  try {
    if (S.mode === 'register') {
      if (password !== $('f-password2').value) return authMsg('两次输入的口令不一致');
      await withBusy(() => register(username, password, $('f-invite').value.trim()));
    }
    await withBusy(() => login(username, password));
  } catch (e) {
    authMsg(e.message || String(e));
  }
}

async function register(username, password, invite) {
  if (localStorage.getItem(LS_ID(username)) &&
      !confirm(`本浏览器已存有 ${username} 的私钥，继续注册将覆盖它。确定？`)) throw new Error('已取消');
  const id = await Q.generateIdentity();
  const blob = await Q.wrapIdentity(id.privateKey, id.pubJwk, username, password);
  const auth = await Q.deriveAuth(username, password);
  await api('POST', '/api/register', { username, auth, pubKey: id.pubJwk, invite });
  localStorage.setItem(LS_ID(username), JSON.stringify(blob));
}

async function replaceServerKey(username, password) {
  const id = await Q.generateIdentity();
  const blob = await Q.wrapIdentity(id.privateKey, id.pubJwk, username, password);
  await api('PUT', '/api/keys', { auth: await Q.deriveAuth(username, password), pubKey: id.pubJwk });
  localStorage.setItem(LS_ID(username), JSON.stringify(blob));
  return blob;
}

async function login(username, password) {
  const auth = await Q.deriveAuth(username, password);
  const r = await api('POST', '/api/login', { username, auth });
  S.token = r.token;
  try {
    const imported = S.importedBlob && S.importedBlob.username === username ? S.importedBlob : null;
    let blob = imported || JSON.parse(localStorage.getItem(LS_ID(username)) || 'null');

    if (!blob) {
      const ok = confirm(`本浏览器没有 ${username} 的身份私钥。\n\n` +
        `· 如果你有密钥备份文件：点“取消”，再用“导入密钥备份”。\n` +
        `· 点“确定”将生成新密钥并替换服务器上的公钥：之前的消息将无法解密，联系人会看到“密钥已变更”警告。`);
      if (!ok) throw new Error('已取消登录');
      blob = await replaceServerKey(username, password);
    }

    const id = await Q.unwrapIdentity(blob, username, password);
    const localFp = await Q.fingerprint(id.pubJwk);
    const serverFp = await Q.fingerprint(r.user.pubKey);
    if (localFp !== serverFp) {
      const ok = confirm('服务器上登记的公钥与本机私钥不一致（可能你在其他设备重新生成过密钥）。\n\n' +
        '点“确定”：用本机密钥覆盖服务器公钥（其他设备上的密钥随之失效）。\n点“取消”：放弃登录。');
      if (!ok) throw new Error('已取消登录');
      await api('PUT', '/api/keys', { auth, pubKey: id.pubJwk });
    }
    if (imported) {
      localStorage.setItem(LS_ID(username), JSON.stringify(blob));
      localStorage.setItem(LS_BACKUP(username), '1'); // 从备份导入，说明已有备份
    }

    S.me = username; S.priv = id.privateKey; S.myPub = id.pubJwk; S.myFp = localFp;
    S.importedBlob = null; $('import-status').textContent = '';
  } catch (e) {
    try { await api('POST', '/api/logout'); } catch { /* ignore */ }
    S.token = null;
    throw e;
  }
  $('f-password').value = ''; $('f-password2').value = '';
  await enterChat();
}

async function onImport(ev) {
  const file = ev.target.files[0];
  ev.target.value = '';
  if (!file) return;
  try {
    const blob = JSON.parse(await file.text());
    if (blob.v !== 1 || !blob.username || !blob.ct || !blob.pub) throw new Error();
    S.importedBlob = blob;
    $('f-username').value = blob.username;
    setMode('login');
    $('import-status').textContent = `已载入 ${blob.username} 的备份，输入口令登录即可导入本机`;
  } catch {
    $('import-status').textContent = '不是有效的 QCLB 密钥备份文件';
  }
}

async function logout(expired = false) {
  const token = S.token;
  S.pollGen++; S.pollAbort?.abort();
  S.token = null;
  if (token && !expired) {
    fetch('/api/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + token } }).catch(() => {});
  }
  Object.assign(S, { me: null, priv: null, myPub: null, myFp: '', active: null, lastId: 0, known: {} });
  [S.users, S.bases, S.msgs, S.unread].forEach((m) => m.clear());
  S.seen.clear();
  $('chat-view').classList.add('hidden');
  $('auth-view').classList.remove('hidden');
  if (expired) authMsg('登录已过期，请重新登录');
}

// ---------------- 聊天主界面 ----------------
async function enterChat() {
  S.known = JSON.parse(localStorage.getItem(LS_KNOWN(S.me)) || '{}');
  $('me-name').textContent = S.me;
  $('me-fp').textContent = S.myFp;
  $('auth-view').classList.add('hidden');
  $('chat-view').classList.remove('hidden');
  closeConv();
  refreshBanners();
  // 请求持久化存储，降低安卓系统在空间不足时清掉 localStorage（连同私钥）的概率
  navigator.storage?.persist?.().catch(() => {});
  await loadDirectory();
  pollLoop();
}

function refreshBanners() {
  if (!S.me) return;
  $('backup-warn').classList.toggle('hidden', !!localStorage.getItem(LS_BACKUP(S.me)));
  $('notify-tip').classList.toggle('hidden', !('Notification' in window) || Notification.permission !== 'default' || !S.swReg);
  $('install-tip').classList.toggle('hidden', !S.installPrompt);
}

// 新消息系统通知：只显示发送者，不显示明文（锁屏可见）
function notifyIncoming(from) {
  if (!S.swReg || !('Notification' in window) || Notification.permission !== 'granted') return;
  if (!document.hidden) return; // 前台时只用未读红点
  S.swReg.showNotification('QCLB 加密聊天', {
    body: `${from} 发来一条加密消息`,
    tag: 'qclb-' + from, renotify: true, icon: '/icon-192.png', badge: '/icon-192.png',
    data: { peer: from }, vibrate: [120, 60, 120],
  }).catch(() => {});
}

const saveKnown = () => localStorage.setItem(LS_KNOWN(S.me), JSON.stringify(S.known));

async function loadDirectory() {
  const r = await api('GET', '/api/users');
  for (const u of r.users) {
    if (u.username === S.me) continue;
    const fp = await Q.fingerprint(u.pubKey);
    const prev = S.users.get(u.username);
    if (prev && prev.fp !== fp) S.bases.delete(u.username);
    if (!S.known[u.username]) { S.known[u.username] = fp; saveKnown(); } // TOFU：首次见到即信任
    S.users.set(u.username, { ...u, fp, keyChanged: S.known[u.username] !== fp });
  }
  renderContacts();
  if (S.active) renderConvHead();
}

function getBase(peer) {
  if (!S.bases.has(peer)) {
    const u = S.users.get(peer);
    if (!u) return Promise.reject(new Error('未知联系人'));
    const p = Q.derivePairBase(S.priv, u.pubKey);
    p.catch(() => S.bases.delete(peer));
    S.bases.set(peer, p);
  }
  return S.bases.get(peer);
}

async function handleMessages(list, initial = false) {
  let touched = false;
  for (const m of list) {
    if (S.seen.has(m.id)) continue;
    S.seen.add(m.id);
    S.lastId = Math.max(S.lastId, m.id);
    const peer = m.from === S.me ? m.to : m.from;
    if (!S.users.has(peer)) { try { await loadDirectory(); } catch { /* ignore */ } }
    let text, bad = false;
    try {
      text = (await Q.decryptMessage(await getBase(peer), m)).t;
    } catch {
      text = '⚠ 无法解密（密钥不匹配或内容被篡改）'; bad = true;
    }
    const item = { id: m.id, from: m.from, to: m.to, ts: m.ts, text, bad };
    if (!S.msgs.has(peer)) S.msgs.set(peer, []);
    S.msgs.get(peer).push(item);
    if (peer === S.active) appendMessage(item, true);
    else if (m.from !== S.me) S.unread.set(peer, (S.unread.get(peer) || 0) + 1);
    if (m.from !== S.me && !initial) notifyIncoming(peer);
    touched = true;
  }
  if (touched) renderContacts();
}

async function pollLoop() {
  const gen = ++S.pollGen;
  S.pollAbort?.abort();
  let lastDir = Date.now();
  let initial = S.lastId === 0;
  while (S.token && gen === S.pollGen) {
    try {
      const ctrl = new AbortController();
      S.pollAbort = ctrl;
      const r = await api('GET', `/api/messages?since=${S.lastId}&wait=${initial ? 0 : 25}`, null, ctrl.signal);
      if (gen !== S.pollGen) break;
      await handleMessages(r.messages, initial);
      if (initial && r.messages.length < 200) initial = false; // 历史拉完后进入长轮询
      if (Date.now() - lastDir > 60_000) { lastDir = Date.now(); await loadDirectory(); } // 定期刷新公钥目录
    } catch {
      if (!S.token || gen !== S.pollGen) break;
      await sleep(3000);
    }
  }
}

function lastTs(name) {
  const arr = S.msgs.get(name);
  return arr && arr.length ? arr[arr.length - 1].ts : 0;
}

function renderContacts() {
  const filter = $('contact-filter').value.trim().toLowerCase();
  const ul = $('contacts');
  ul.textContent = '';
  const names = [...S.users.keys()]
    .filter((n) => !filter || n.includes(filter))
    .sort((a, b) => lastTs(b) - lastTs(a) || a.localeCompare(b));
  if (!names.length) {
    const li = document.createElement('li');
    li.className = 'muted';
    li.textContent = S.users.size ? '没有匹配的联系人' : '暂无其他用户';
    ul.append(li);
  }
  for (const name of names) {
    const u = S.users.get(name);
    const li = document.createElement('li');
    if (name === S.active) li.classList.add('active');
    const n = document.createElement('span'); n.className = 'name'; n.textContent = name;
    li.append(n);
    if (u.keyChanged) { const w = document.createElement('span'); w.className = 'warn-dot'; w.title = '公钥已变更'; w.textContent = '⚠'; li.append(w); }
    const c = S.unread.get(name);
    if (c) { const b = document.createElement('span'); b.className = 'badge'; b.textContent = c > 99 ? '99+' : c; li.append(b); }
    li.addEventListener('click', () => openConv(name));
    ul.append(li);
  }
}

function renderConvHead() {
  const u = S.users.get(S.active);
  $('peer-name').textContent = S.active;
  $('peer-fp').textContent = u ? u.fp : '';
  const changed = !!(u && u.keyChanged);
  $('key-warn').classList.toggle('hidden', !changed);
  $('send-text').disabled = changed;
  $('send-btn').disabled = changed;
  $('send-text').placeholder = changed ? '对方公钥已变更，核对指纹并信任后才能发送' : '输入消息';
}

function openConv(name, push = true) {
  if (push && S.active !== name) history.pushState({ conv: name }, ''); // 安卓返回键回到联系人列表
  S.active = name;
  S.unread.delete(name);
  $('conv-empty').classList.add('hidden');
  $('conv-box').classList.remove('hidden');
  $('chat-view').classList.add('in-conv');
  renderConvHead();
  const ol = $('messages');
  ol.textContent = '';
  for (const m of S.msgs.get(name) || []) appendMessage(m, false);
  ol.scrollTop = ol.scrollHeight;
  renderContacts();
  if (!$('send-text').disabled && !matchMedia('(pointer: coarse)').matches) $('send-text').focus();
}

function closeConv() {
  S.active = null;
  $('chat-view').classList.remove('in-conv');
  $('conv-box').classList.add('hidden');
  $('conv-empty').classList.remove('hidden');
  renderContacts();
}

function autoGrow() {
  const ta = $('send-text');
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight + 2, 140) + 'px';
}

function appendMessage(m, scroll) {
  const ol = $('messages');
  const nearBottom = ol.scrollHeight - ol.scrollTop - ol.clientHeight < 80;
  const li = document.createElement('li');
  if (m.from === S.me) li.classList.add('mine');
  const b = document.createElement('div');
  b.className = 'bubble' + (m.bad ? ' bad' : '');
  b.textContent = m.text;
  const meta = document.createElement('div');
  meta.className = 'meta';
  meta.textContent = fmtTime(m.ts);
  li.append(b, meta);
  ol.append(li);
  if (scroll && (nearBottom || m.from === S.me)) ol.scrollTop = ol.scrollHeight;
}

async function onSend(ev) {
  ev.preventDefault();
  const peer = S.active;
  const ta = $('send-text');
  const text = ta.value.replace(/\s+$/, '');
  if (!peer || !text.trim()) return;
  const u = S.users.get(peer);
  if (!u || u.keyChanged) return toast('对方公钥已变更，请先核对指纹');
  $('send-btn').disabled = true;
  try {
    const enc = await Q.encryptMessage(await getBase(peer), S.me, peer, text);
    await api('POST', '/api/messages', { to: peer, ...enc });
    ta.value = ''; autoGrow(); // 消息会经由长轮询回到自己这里并显示
  } catch (e) {
    toast('发送失败：' + e.message);
  } finally {
    $('send-btn').disabled = false;
    ta.focus();
  }
}

function onTrust() {
  const u = S.users.get(S.active);
  if (!u) return;
  if (!confirm(`确认已与 ${S.active} 线下核对新指纹：\n${u.fp}`)) return;
  S.known[S.active] = u.fp; saveKnown();
  u.keyChanged = false;
  renderConvHead(); renderContacts();
}

function onExport() {
  const raw = localStorage.getItem(LS_ID(S.me));
  if (!raw) return toast('本机没有密钥');
  const url = URL.createObjectURL(new Blob([raw], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url; a.download = `qclb-key-${S.me}.json`;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  localStorage.setItem(LS_BACKUP(S.me), '1');
  refreshBanners();
  toast('已导出到“下载”目录（文件仍受口令保护），建议另存到电脑或网盘');
}

// ---------------- 启动 ----------------
async function init() {
  if (!globalThis.crypto?.subtle) {
    authMsg('当前环境不支持 WebCrypto（需要 HTTPS 或 localhost）');
    $('auth-submit').disabled = true;
    return;
  }
  try { S.config = await api('GET', '/api/config'); } catch { /* ignore */ }
  $('tab-login').addEventListener('click', () => setMode('login'));
  $('tab-register').addEventListener('click', () => setMode('register'));
  $('auth-form').addEventListener('submit', onAuthSubmit);
  $('f-import').addEventListener('change', onImport);
  $('btn-logout').addEventListener('click', () => logout(false));
  $('btn-export').addEventListener('click', onExport);
  $('btn-trust').addEventListener('click', onTrust);
  $('btn-back').addEventListener('click', () => { if (history.state?.conv) history.back(); else closeConv(); });
  window.addEventListener('popstate', () => { if (S.active) closeConv(); });
  $('btn-backup-now').addEventListener('click', onExport);
  $('btn-notify').addEventListener('click', async () => {
    try { await Notification.requestPermission(); } catch { /* ignore */ }
    refreshBanners();
  });
  $('btn-install').addEventListener('click', async () => {
    const p = S.installPrompt; S.installPrompt = null; refreshBanners();
    if (p) { p.prompt(); try { await p.userChoice; } catch { /* ignore */ } }
  });
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); S.installPrompt = e; refreshBanners(); });
  window.addEventListener('appinstalled', () => { S.installPrompt = null; refreshBanners(); });
  // 从后台切回：安卓会冻结后台页面导致长轮询挂死，立即重建
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !S.token) return;
    pollLoop();
    if (S.active) { S.unread.delete(S.active); renderContacts(); }
  });
  // 软键盘弹出时保持消息列表贴底
  window.visualViewport?.addEventListener('resize', () => {
    const ol = $('messages');
    if (S.active) ol.scrollTop = ol.scrollHeight;
  });
  $('send-text').addEventListener('input', autoGrow);
  $('contact-filter').addEventListener('input', renderContacts);
  $('send-form').addEventListener('submit', onSend);
  $('send-text').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('send-form').requestSubmit(); }
  });
  setMode('login');
  if ('serviceWorker' in navigator) {
    try {
      S.swReg = await navigator.serviceWorker.register('/sw.js');
      navigator.serviceWorker.addEventListener('message', (e) => {
        if (e.data?.type === 'open-peer' && e.data.peer && S.users.has(e.data.peer)) openConv(e.data.peer);
      });
    } catch { /* 非 HTTPS 时会失败，不影响聊天 */ }
  }
}

init();
