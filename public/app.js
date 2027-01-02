// QCLB 前端：UI、状态、长轮询。所有加密运算在 qcrypto.js 中完成。
// 渲染一律使用 textContent，不使用 innerHTML，防止 XSS 窃取内存中的私钥。
import { identityCode, drawCode, readCode } from './verify.js';
import { parseLink, unpackLink } from './device-link.js';
import { createInvitation } from './invitations.js';
import { initGroupInbox } from './group-inbox.js';
import { groupMembers } from './group-members.js';
import { initLiveChat } from './live-chat.js';
import { initMessageSearch } from './message-search.js';
import { initTimeline } from './timeline.js';
import { initContacts } from './contacts.js';
import { attachmentKind, initEmojiPanel, messageAction, portrait } from './chat-ui.js';
import { initDevices } from './devices.js';
import { androidAlerts } from './android-alerts.js';
import { androidDocuments } from './android-documents.js';
import { initVoice } from './voice.js';
import { uploadChunks } from './upload.js';
import { localUploads, canStoreUploads, clearStoredUploads, uploadPreference } from './upload-store.js';
import { attachmentLimit, regularLimit, uploadParts, validParts, fileContext, prepareFile, uploadChunkSize } from './file-parts.js';
import { fileTransfers, fileSize } from './file-transfer.js';
import { browserNotices } from './notifications.js';
import { preferenceKey, readPreferences, savePreference, notificationText } from './preferences.js';
import { quoteFor, replyReference, quotedMessage } from './quotes.js';
import { draftKey, localDrafts } from './drafts.js';
import { reactionText, emojis, canReference, makeReaction, applyReaction, counts } from './reactions.js';
import { backupEnvelope, readBackup, initBackupCheck } from './backup.js';
import * as Q from './qcrypto.js';

const $ = (id) => document.getElementById(id);
const androidShell = /\bQCLBAndroid\/1\b/.test(navigator.userAgent);
const documents = androidShell ? androidDocuments(window) : null;
let reminders, inbox;
const LS_ID = (u) => `qclb.identity.${u}`;   // 口令封装后的私钥
const LS_KNOWN = (u) => `qclb.known.${u}`;   // TOFU：已信任的联系人公钥指纹
const LS_BACKUP = (u) => `qclb.backup.${u}`; // 最近实际验证过的备份指纹
const LS_GROUP_VER = (u) => `qclb.group-ver.v1.${u}`; // 已验证群资料的最高版本号（防回滚）
const USERNAME_RE = /^[a-z0-9][a-z0-9_.-]{2,31}$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const S = {
  mode: 'login', config: {}, importedBlob: null, incomingLink: null,
  token: null, me: null, priv: null, myPub: null, myFp: '',
  users: new Map(),   // name -> {username, pubKey, fp, keyChanged}
  known: {},          // name -> fp
  groupVersions: {},  // groupId -> highest verified version
  bases: new Map(),   // name -> Promise<CryptoKey(HKDF)>
  msgs: new Map(),    // name -> [{id, from, to, ts, text, bad}]
  seen: new Set(), seenKeys: new Map(), lastId: 0, historyBefore: 0,
  groups: new Map(), drafts: new Map(), queue: new Map(), reading: new Set(),
  recoveredReplies: new Map(), // Never submitted, memory only, no original quote.
  preferences: new Map(),
  active: null, reads: {}, revision: '', directory: '', ready: false, nextGroup: null,
  recallWindowMs: 0, clockOffset: 0,
  pollGen: 0, pollAbort: null, syncBeforeRetry:false, checkSavedUploads:false,
  swReg: null, installPrompt: null,
};

// ---------------- 通用 ----------------
async function api(method, path, body, signal) {
  const headers = {};
  const binary = body instanceof ArrayBuffer;
  if (body) headers['Content-Type'] = binary ? 'application/octet-stream' : 'application/json';
  const requestToken = S.token;
  if (S.token) headers.Authorization = 'Bearer ' + S.token;
  const res = await fetch(path, { method, headers, body:binary ? body : body ? JSON.stringify(body) : undefined, signal, cache:'no-store' });
  let data = {};
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) {
    const err = new Error(data.error || `请求失败 (${res.status})`);
    err.status = res.status;
    err.code = data.code;
    if (res.status === 401 && current(requestToken) && path !== '/api/keys') { logout(true); }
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
let importVersion = 0;
function clearImport() {
  importVersion++;
  S.incomingLink = null;
  S.importedBlob = null;
  $('import-status').textContent = '';
  $('cancel-import').classList.add('hidden');
}
function revealPassword(show) {
  $('f-password').type = show ? 'text' : 'password';
  const toggle = $('show-pass');
  toggle.setAttribute('aria-pressed', String(show));
  toggle.title = show ? '隐藏口令' : '显示口令';
  toggle.setAttribute('aria-label', toggle.title);
}
function renderInviteField() {
  // A slow or failed config request must not lock users out of invite-only sites.
  const required = S.config.inviteRequired;
  const visible = S.mode === 'register' && required !== false;
  const field = $('f-invite');
  field.closest('.invite-row').classList.toggle('hidden', !visible);
  field.required = visible && required === true;
  field.placeholder = field.required ? '请输入邀请码' : '站点要求时填写';
  if (required === false) field.value = '';
}
function setMode(mode) {
  revealPassword(false);
  $('tab-login').setAttribute('aria-pressed', String(mode === 'login'));
  $('tab-register').setAttribute('aria-pressed', String(mode === 'register'));
  $('f-username').placeholder = mode === 'register' ? '3–32 位，字母或数字开头' : '请输入用户名';
  $('f-password').placeholder = mode === 'register' ? '至少 8 位，请妥善保存' : '请输入口令';
  $('f-password2').disabled = mode !== 'register';
  $('f-password2').required = mode === 'register';
  if (mode === 'login') $('f-password2').value = '';
  $('offline-read').classList.toggle('hidden', mode !== 'login');
  if (mode === 'register') clearImport();
  S.mode = mode;
  $('tab-login').classList.toggle('active', mode === 'login');
  $('tab-register').classList.toggle('active', mode === 'register');
  document.querySelectorAll('.reg-only').forEach((el) => el.classList.toggle('hidden', mode !== 'register'));
  renderInviteField();
  $('f-password').autocomplete = mode === 'register' ? 'new-password' : 'current-password';
  $('auth-submit').textContent = mode === 'register' ? '生成密钥并注册' : '登录';
  authMsg('');
}

function authFieldError(field, text) {
  authMsg(text);
  $(field).focus();
}

async function onAuthSubmit(ev) {
  ev.preventDefault();
  revealPassword(false);
  if ($('auth-submit').disabled) return;
  const username = $('f-username').value.trim().toLowerCase();
  const password = $('f-password').value;
  // Validate after normalization so browser and WebView accept pasted account names.
  if (!username) return authFieldError('f-username', '请输入用户名');
  if (!USERNAME_RE.test(username))
    return authFieldError('f-username', '用户名需为 3–32 位，以英文字母或数字开头，只能包含英文字母、数字和 . _ -');
  $('f-username').value = username;
  const source = S.incomingLink || S.importedBlob;
  if (source && source.username !== username)
    return authFieldError('f-username', '账号不一致，请先取消导入或改用关联的账号');
  if (!password) return authFieldError('f-password', '请输入口令');
  if (password.length < 8) return authFieldError('f-password', '口令至少 8 位');
  const invite = $('f-invite').value.trim();
  if (S.mode === 'register') {
    if (!$('f-password2').value) return authFieldError('f-password2', '请再次输入口令');
    if (password !== $('f-password2').value) return authFieldError('f-password2', '两次输入的口令不一致');
    if (S.config.inviteRequired && !invite) return authFieldError('f-invite', '请输入邀请码');
  }
  $('auth-submit').disabled = true;
  $('auth-view').inert = true;
  let registered = false;
  try {
    if (S.mode === 'register') {
      await withBusy(() => register(username, password, invite, () => {
        // The account exists even if moving the staged identity into place fails.
        registered = true;
        $('f-invite').value = '';
        setMode('login');
      }));
    }
    await withBusy(() => login(username, password));
  } catch (e) {
    authMsg((registered ? '注册成功，请重试登录。' : '') + (e.message || String(e)));
  } finally {
    $('auth-view').inert = false;
    $('auth-submit').disabled = false;
    if (registered && !S.me) $('auth-submit').focus();
  }
}

// A browser may lose the response *after* a key change reached the server.
// Stage the password-wrapped copy first. Match by the returned public key on retry.
const pendingIdentity = (user, pub) => 'qclb.pending.' + user + '.' + pub.x + '.' + pub.y;
// A different key may still be awaiting a response in another tab. Even the
// same public key can have a newer wrapped copy by the time our request ends.
function clearPendingIdentity(key, staged) {
  try {
    if (localStorage.getItem(key) === staged) localStorage.removeItem(key);
  } catch { /* A matching login can retry cleanup. */ }
}
function identityRecord(key) {
  try { return localStorage.getItem(key); }
  catch { throw new Error('无法读取本机密钥。请保留本站数据，检查本机存储后重试。'); }
}
function parseIdentity(raw) {
  try { return JSON.parse(raw); }
  catch { return null; } // Never display stored contents from a JSON error.
}
function sameIdentity(blob, pub) {
  return blob?.pub?.x === pub.x && blob?.pub?.y === pub.y;
}
async function unlockLocalIdentity(username, password, pub, staged) {
  const saved = identityRecord(LS_ID(username));
  if (staged === null && saved === null) return null;
  for (const raw of new Set([staged, saved])) {
    if (raw === null) continue;
    const blob = parseIdentity(raw);
    // A pending record is for automatic recovery only. Neither it nor a
    // fallback may offer to replace the account key with a different one.
    if (staged !== null && (blob?.username !== username || !sameIdentity(blob, pub))) continue;
    try {
      const id = await Q.unwrapIdentity(blob, username, password);
      return { blob, id, raw, saved };
    } catch { /* A damaged pending copy may still have a usable saved counterpart. */ }
  }
  throw new Error('无法恢复本机密钥。请保留本站数据，通过密钥备份或已登录设备恢复。');
}
function clearRecoveredIdentity(key, staged, blob) {
  // A misfiled copy may be the only one left for another account or key.
  const copy = parseIdentity(staged);
  if (copy?.username && copy.username !== blob.username) return;
  if (copy?.pub && !sameIdentity(copy, blob.pub)) return;
  clearPendingIdentity(key, staged);
}
function readKnown(username) {
  try {
    const raw = localStorage.getItem(LS_KNOWN(username));
    // Only a missing record means no pins. Keep unfamiliar, nonempty pins
    // so that a different fingerprint still requires explicit confirmation.
    const known = raw === null ? {} : JSON.parse(raw);
    if (known && typeof known === 'object' && !Array.isArray(known) &&
        Object.entries(known).every(([name, fp]) => USERNAME_RE.test(name) && typeof fp === 'string' && fp.trim()))
      return { raw, known };
  } catch { /* A parser or storage exception can include local data. */ }
  throw new Error('无法读取本机联系人指纹记录，已停止登录。请保留本站数据，检查本机存储后重试。');
}
function storeIdentity(blob, clearIfMissing) {
  const { username, pub } = blob;
  let changed;
  // Do not discard the old identity's data or the recovery copy to make room.
  try {
    // Publishing the current local key again changes only the server.
    const saved = localStorage.getItem(LS_ID(username));
    changed = saved ? !sameIdentity(parseIdentity(saved), pub) : clearIfMissing;
    localStorage.setItem(LS_ID(username), JSON.stringify(blob));
  } catch {
    throw new Error('本机保存密钥失败。请释放存储空间后重新登录，不要清除本站数据。');
  }
  if (changed) {
    for (const key of [LS_BACKUP(username), cacheKey(username), draftKey(username)]) {
      try { localStorage.removeItem(key); }
      catch { toast('密钥已保存，但旧数据清理不完整，请检查本机存储。'); }
    }
    clearStoredUploads(username).catch(() => toast('旧续传副本清理失败，请检查本机存储'));
  }
}
function storeLinkedIdentity(transfer, clearIfMissing, existing) {
  // Save pins first. A failed write must not replace the old identity or clear its drafts.
  const key = LS_KNOWN(transfer.blob.username);
  const known = { ...transfer.known, ...existing.known };
  const merged = JSON.stringify(known);
  try { localStorage.setItem(key, merged); }
  catch { throw new Error('无法保存关联的联系人指纹记录。请保留本站数据，检查本机存储。'); }
  try { storeIdentity(transfer.blob, clearIfMissing); }
  catch {
    try {
      if (localStorage.getItem(key) === merged) {
        if (existing.raw === null) localStorage.removeItem(key);
        else localStorage.setItem(key, existing.raw);
      }
    } catch { throw new Error('本机保存密钥失败，联系人指纹记录未能还原。请保留本站数据并核对指纹。'); }
    throw new Error('本机保存密钥失败。请保留本站数据，检查本机存储。');
  }
  return known;
}
async function publishIdentity(blob, request, { generated = false, onConfirmed } = {}) {
  readKnown(blob.username);
  const key = pendingIdentity(blob.username, blob.pub);
  const staged = JSON.stringify(blob);
  let created;
  try {
    const previous = localStorage.getItem(key);
    created = previous === null;
    // Reuse an identical copy, but never rely on a stale or damaged envelope.
    if (previous !== staged) localStorage.setItem(key, staged);
  } catch { throw new Error('本机存储空间不足或不可用，未向服务器提交新密钥'); }
  try {
    const response = await request();
    if (response.user?.pubKey?.x !== blob.pub.x || response.user?.pubKey?.y !== blob.pub.y)
      throw new Error('密钥确认响应无效');
  } catch (err) {
    if (err.status >= 400 && err.status < 500 && err.status !== 408) {
      // A failed re-publication says nothing about another request for the
      // same imported key, which could have succeeded without a response.
      if (generated && created) clearPendingIdentity(key, staged);
      throw err;
    }
    throw new Error('未确认密钥保存结果。请在此浏览器重新登录，暂勿清除本站数据。');
  }
  onConfirmed?.();
  const { known } = readKnown(blob.username);
  storeIdentity(blob, true);
  clearPendingIdentity(key, staged);
  return known;
}

function confirmKeyChange(username, serverFp, localFp) {
  const dialog = $('recovery-dialog');
  const name = $('recovery-name');
  const submit = $('recovery-submit');
  $('recovery-heading').textContent = localFp ? '核对身份密钥' : '在本机恢复身份';
  $('recovery-description').textContent = localFp ?
    '此密钥与账号当前指纹不一致。请先确认是否已在其他设备更换密钥。' :
    '本机没有 ' + username + ' 的密钥。请通过登录中的设备或密钥备份恢复，保留已有聊天记录。';
  $('recovery-server').textContent = '账号指纹 ' + serverFp;
  $('recovery-local').textContent = localFp ? '待使用指纹 ' + localFp : '';
  $('recovery-more').open = false;
  $('recovery-summary').textContent = localFp ? '仍要用此密钥替换账号身份' : '无法恢复，重置身份密钥';
  $('recovery-account').textContent = username;
  submit.textContent = localFp ? '替换账号密钥' : '生成新密钥';
  name.value = '';
  submit.disabled = true;
  name.oninput = () => { submit.disabled = name.value !== username; };
  dialog.returnValue = '';
  dialog.showModal();
  return new Promise(resolve => {
    dialog.onclose = () => {
      const outcome = dialog.returnValue;
      const accepted = outcome === 'replace' && name.value === username && $('recovery-more').open;
      name.value = '';
      if (outcome === 'link' || outcome === 'file') {
        clearImport();
        $(outcome === 'link' ? 'link-file' : 'f-import').click();
      }
      resolve(accepted);
    };
  });
}

async function register(username, password, invite, onConfirmed) {
  if (localStorage.getItem(LS_ID(username)) &&
      !confirm(`本浏览器已存有 ${username} 的私钥，继续注册将覆盖它。确定？`)) throw new Error('已取消');
  const id = await Q.generateIdentity();
  const blob = await Q.wrapIdentity(id.privateKey, id.pubJwk, username, password);
  const auth = await Q.deriveAuth(username, password);
  await publishIdentity(blob, () => api('POST', '/api/register',
    { username, auth, pubKey: id.pubJwk, invite }, AbortSignal.timeout(30000)), { generated:true, onConfirmed });
}

async function login(username, password) {
  const link = S.incomingLink;
  const backup = S.importedBlob;
  importVersion++;
  const auth = await Q.deriveAuth(username, password);
  const r = await api('POST', '/api/login', { username, auth }, AbortSignal.timeout(30000)).catch(err => {
    if (err.name === 'TimeoutError') throw new Error('登录超时，请稍后重试');
    if (err instanceof TypeError) throw new Error('无法连接服务器，请检查网络');
    throw err;
  });
  S.token = r.token;
  let backupRecordMissing = false;
  let transfer;
  try {
    const serverFp = await Q.fingerprint(r.user.pubKey);
    // Check before consuming a one-time link or offering a key change.
    readKnown(username);
    if (link) {
      // Never turn a failed link into an account key replacement.
      if (link.username !== username || link.fp !== serverFp) {
        clearImport();
        throw new Error('关联码与服务器当前身份不符，请在原设备核对指纹');
      }
      clearImport();
      const payload = await api('POST', '/api/links/receive', { id:link.id }, AbortSignal.timeout(15000));
      transfer = await unpackLink(link, payload);
    }
    const imported = transfer?.blob || backup;
    const pending = pendingIdentity(username, r.user.pubKey);
    const staged = identityRecord(pending);
    const local = imported ? null : await unlockLocalIdentity(username, password, r.user.pubKey, staged);
    let blob = imported || local?.blob;

    const previousKey = r.user.pubKey.x + '.' + r.user.pubKey.y;
    const creating = !blob;
    if (creating) {
      if (!await confirmKeyChange(username, serverFp)) throw new Error('未更改密钥');
      const fresh = await Q.generateIdentity();
      blob = await Q.wrapIdentity(fresh.privateKey, fresh.pubJwk, username, password);
      await publishIdentity(blob, () => api('PUT', '/api/keys',
        { auth, pubKey:fresh.pubJwk, previous:previousKey }, AbortSignal.timeout(30000)), { generated:true });
    }

    const id = local?.id || await Q.unwrapIdentity(blob, username, password);
    const localFp = await Q.fingerprint(id.pubJwk);
    // A pending copy left after a successful save is not another key change.
    const saved = (imported || staged !== null) && identityRecord(LS_ID(username));
    if (imported && saved && !sameIdentity(parseIdentity(saved), id.pubJwk)) {
      if (!confirm('此备份将覆盖本机另一把私钥。请确保旧私钥已另行备份。继续恢复？'))
        throw new Error('已取消恢复');
    }
    if (link && localFp !== serverFp) throw new Error('关联身份不匹配');
    // Re-read after the request, local unlock and any overwrite confirmation.
    const existing = readKnown(username);
    let known = existing.known;
    if (!creating && localFp !== serverFp) {
      if (!await confirmKeyChange(username, serverFp, localFp)) throw new Error('未更改密钥');
      known = await publishIdentity(blob, () => api('PUT', '/api/keys',
        { auth, pubKey:id.pubJwk, previous:previousKey }, AbortSignal.timeout(30000)));
    } else if (imported || staged !== null) {
      // Another tab can change the saved identity while we unlock it.
      if (local && saved !== local.saved && saved !== local.raw)
        throw new Error('本机密钥已变更，请重新登录。');
      if (transfer) known = storeLinkedIdentity(transfer, staged !== null, existing);
      else if (imported || saved !== local.raw) storeIdentity(blob, staged !== null);
      if (staged !== null) clearRecoveredIdentity(pending, staged, blob);
    }
    if (imported && !transfer) backupRecordMissing = !recordVerifiedBackup(username, localFp);

    S.known = known;
    S.me = username; S.priv = id.privateKey; S.myPub = id.pubJwk; S.myFp = localFp;
    clearImport();
  } catch (e) {
    try { await api('POST', '/api/logout', null, AbortSignal.timeout(5000)); } catch { /* ignore */ }
    S.token = null;
    if (transfer) throw new Error(e.message + ' 请在原设备重新生成关联码。');
    throw e;
  }
  $('f-password').value = ''; $('f-password2').value = '';
  await enterChat();
  if (backupRecordMissing && current(r.token))
    toast('备份已恢复，但未保存验证记录。请释放本机空间后重新验证。');
}

async function onImport(ev) {
  const file = ev.target.files[0];
  ev.target.value = '';
  if (!file) return;
  clearImport();
  const version = importVersion;
  try {
    if (ev.target.id === 'link-file') {
      const link = parseLink(await readCode(file), location.origin);
      if (version !== importVersion) return;
      S.incomingLink = link;
      $('cancel-import').classList.remove('hidden');
      $('f-username').value = link.username;
      setMode('login');
      $('import-status').textContent = '即将关联 ' + link.username + '，请核对原设备指纹 ' + link.fp + '，然后输入口令登录。';
      $('f-password').focus();
      return;
    }
    const blob = await readBackup(file);
    const fp = await Q.fingerprint(blob.pub);
    if (version !== importVersion) return;
    S.importedBlob = blob;
    $('cancel-import').classList.remove('hidden');
    $('f-username').value = blob.username;
    setMode('login');
    $('import-status').textContent = `已载入 ${blob.username} 的备份，指纹 ${fp}。登录后验证并恢复`;
  } catch (err) {
    if (version !== importVersion) return;
    $('import-status').textContent = ev.target.id === 'link-file'
      ? (err.name === 'Error' ? err.message : '关联码无法识别，请重新拍摄')
      : '不是有效的 QCLB 密钥备份文件';
  }
}

// Only cache direct text. Never restore cached entries into the live poll cursor.
const cacheKey = name => 'qclb.cache.v1.' + name;
const recent = row => row.ts > Date.now() - 7 * 86400000;
let cacheTimer, cacheRevision = 0;
function cacheActive() {
  return localStorage.getItem(cacheKey(S.me)) !== null;
}
function renderCacheButton() {
  $('cache-toggle').textContent = cacheActive() ? '清除缓存' : '开启缓存';
}
function invalidateCache() {
  // Drop the old snapshot before sign-out or an in-flight encryption can leave
  // a readable copy of a recalled or expired direct message behind.
  ++cacheRevision;
  clearTimeout(cacheTimer);
  try { if (cacheActive()) localStorage.setItem(cacheKey(S.me), ''); }
  catch { toast('无法清理旧缓存，请手动清除'); }
}
function scheduleCache() {
  if (!S.ready || !cacheActive()) return;
  clearTimeout(cacheTimer);
  const revision = ++cacheRevision;
  const token = S.token;
  cacheTimer = setTimeout(async () => {
    try {
      const rows = [];
      for (const [peer, list] of S.msgs) {
        if (isGroup(peer)) continue;
        for (const m of list.slice(-100)) {
          if (recent(m) && !m.bad && !m.recalled && m.text)
            rows.push({ id:m.id, ts:m.ts, peer, from:m.from, text:m.text });
        }
      }
      rows.sort((a,b) => b.id - a.id);
      rows.length = Math.min(rows.length, 100);
      const encoder = new TextEncoder();
      let size = 0;
      const bounded = rows.filter(row => (size += encoder.encode(JSON.stringify(row)).length) <= 196608);
      const raw = await Q.sealSnapshot({ privateKey:S.priv, pubJwk:S.myPub }, S.me, bounded);
      if (current(token) && revision === cacheRevision && cacheActive())
        localStorage.setItem(cacheKey(S.me), raw);
    } catch {
      if (current(token)) toast('无法写入缓存，请检查浏览器存储空间');
    }
  }, 250);
}
function toggleCache() {
  try {
    if (cacheActive()) {
      if (!confirm('关闭并删除本机此账号的离线缓存？')) return;
      ++cacheRevision;
      clearTimeout(cacheTimer);
      localStorage.removeItem(cacheKey(S.me));
    } else {
      if (!confirm('在此浏览器加密缓存近 7 天最多 100 条单聊文字？退出后仍可用口令查看，共用设备请勿开启。')) return;
      localStorage.setItem(cacheKey(S.me), '');
      scheduleCache();
    }
    renderCacheButton();
  } catch { toast('浏览器存储不可用'); }
}
async function offlineRead() {
  const user = $('f-username').value.trim().toLowerCase();
  const password = $('f-password').value;
  if (!USERNAME_RE.test(user) || !password) return authMsg('请输入本机账号和口令');
  try {
    await withBusy(async () => {
      const raw = localStorage.getItem(cacheKey(user));
      if (!raw) throw new Error('本机没有该账号的可用缓存');
      const id = await Q.unwrapIdentity(JSON.parse(localStorage.getItem(LS_ID(user))), user, password);
      const rows = (await Q.openSnapshot(id, user, raw)).filter(recent);
      $('f-password').value = '';
      const list = $('offline-list');
      list.replaceChildren();
      for (const row of rows) {
        const li = document.createElement('li');
        const meta = document.createElement('small');
        meta.textContent = fmtTime(row.ts) + ' · ' + (row.from === user ? '我 → ' + row.peer : row.from);
        li.append(meta, document.createElement('br'), row.text);
        list.append(li);
      }
      if (!rows.length) list.textContent = '没有近 7 天的单聊文字';
      $('offline-clear').onclick = () => {
        if (!confirm('删除本机 ' + user + ' 的离线缓存并停止缓存？')) return;
        localStorage.removeItem(cacheKey(user));
        $('offline-dialog').close();
      };
      $('offline-dialog').showModal();
    });
  } catch (err) { authMsg(err.name === 'Error' ? err.message : '缓存无法解锁，可能已损坏或更换密钥'); }
}

let closeDevices, closeBackup, cancelVoice, draftStore, uploadStore;
function draftBinding(name) {
  const g = S.groups.get(name);
  if (g?.invalid || (isGroup(name) && !g)) return;
  const members = g?.members || [name];
  if (members.some(n => !S.users.has(n) || S.users.get(n).keyChanged)) return;
  return JSON.stringify([g?.version, ...members.map(n => [n, S.users.get(n).fp])]);
}
function draftStatus(name, value) {
  const draft = S.drafts.get(name);
  if (!draft) return;
  draft.status = value;
  if (name === S.active) $('draft-state').textContent = value;
}
function storageButtons() {
  renderCacheButton();
  const enabled = uploadStore.enabled(), clearing = uploadStore.pendingClear();
  $('upload-setting').hidden = !enabled && !clearing && (!canStoreUploads() || !supportsCheckpoints(S.config));
  $('upload-toggle').textContent = clearing ? '重试清除续传副本' : enabled ? '清除并停用续传保存' : '开启续传保存';
  $('draft-toggle').textContent = draftStore.enabled() ? '清除并停用草稿' : '开启草稿';
}
function clearDraftStatuses() {
  for (const [name, draft] of S.drafts) {
    // Keep warnings about changed recipients, independent of local storage.
    if (draft.stamp && draft.stamp !== draftBinding(name)) continue;
    delete draft.status;
  }
  $('draft-state').textContent = S.drafts.get(S.active)?.status || '';
}
function toggleDrafts() {
  try {
    if (draftStore.enabled()) {
      if (!confirm('删除本机已保存的文字草稿并停用保存？当前输入框不受影响。')) return;
      draftStore.clear();
      clearDraftStatuses();
    } else {
      if (!confirm('在此浏览器加密保存单聊和群聊的文字草稿？退出后仍保留，共用设备请勿开启。')) return;
      draftStore.enable();
      for (const [name, draft] of S.drafts) {
        if (draft.text && draft.stamp === draftBinding(name)) draftStore.save(name, draft.text);
      }
    }
    storageButtons();
  } catch { toast('浏览器存储不可用'); }
}
async function logout(expired = false) {
  liveChat.reset();
  notices.clear();
  reminders?.stop();
  documents?.cancel();
  S.preferences.clear();
  for (const jobs of S.queue.values()) {
    for (const job of jobs) { clearTimeout(job.retryTimer); job.uploadAbort?.abort(); }
  }
  uploadStore?.close();
  uploadStore = null;
  draftStore?.close();
  draftStore = null;
  $('storage-dialog').close();
  closeResumePicker();
  $('account-dialog').close();
  $('me-avatar').textContent = '';
  closeDevices?.();
  closeBackup?.();
  ++cacheRevision;
  clearTimeout(cacheTimer);
  const token = S.token;
  S.pollGen++; S.pollAbort?.abort();
  S.token = null;
  inbox.sync([]);
  if (token && !expired) {
    fetch('/api/logout', { method: 'POST', headers: { Authorization: 'Bearer ' + token } }).catch(() => {});
  }
  Object.assign(S, { me: null, priv: null, myPub: null, myFp: '', active: null, lastId: 0, historyBefore: 0, known: {}, groupVersions: {} });
  [S.users, S.bases, S.msgs, S.groups, S.queue, S.reading, S.drafts, S.recoveredReplies, S.seenKeys].forEach((m) => m.clear());
  S.seen.clear();
  Object.assign(S, { reads:{}, revision:'', directory:'', ready:false, nextGroup:null, recallWindowMs:0, clockOffset:0,
    syncBeforeRetry:false, checkSavedUploads:false });
  $('group-dialog').close(); editing = memberControls = null;
  for (const id of ['group-title','member-search','contact-filter','file']) $(id).value = '';
  for (const id of ['members','member-count','member-results','draft-summary','draft-size','me-name','me-fp','peer-name','peer-fp']) $(id).replaceChildren();
  closeConv();
  contactList.reset();
  $('chat-view').classList.add('hidden');
  $('auth-view').classList.remove('hidden');
  setMode('login');
  if (expired) authMsg('登录已过期，请重新登录');
}

// ---------------- 聊天主界面 ----------------
async function enterChat() {
  startUploads();
  S.preferences = readPreferences(localStorage.getItem(preferenceKey(S.me)));
  draftStore = localDrafts({ user:S.me, identity:{ privateKey:S.priv, pubJwk:S.myPub },
    binding:draftBinding, status:draftStatus, warn:toast });
  renderCacheButton();
  $('me-name').textContent = S.me;
  $('me-avatar').textContent = S.me[0].toUpperCase();
  $('me-fp').textContent = S.myFp;
  $('auth-view').classList.add('hidden');
  $('chat-view').classList.remove('hidden');
  closeConv();
  refreshBanners();
  // 请求持久化存储，降低安卓系统在空间不足时清掉 localStorage（连同私钥）的概率
  navigator.storage?.persist?.().catch(() => {});
  connection("正在同步");
  $("create-group").disabled = true;
  pollLoop();
}

// This reminder is optional. Failure to record it must not undo a successful
// restore or turn a valid backup into a password error.
function recordVerifiedBackup(username, fp) {
  try { localStorage.setItem(LS_BACKUP(username), fp); }
  catch { return false; }
  return true;
}

function refreshBanners() {
  if (!S.me) return;
  const verified = localStorage.getItem(LS_BACKUP(S.me)) === S.myFp;
  $('backup-warn').classList.toggle('hidden', verified);
  $('backup-open').textContent = verified ? '备份已验证' : '验证备份';
  $('notify-tip').classList.toggle('hidden', !('Notification' in window) || Notification.permission !== 'default' || !S.swReg);
  $('install-tip').classList.toggle('hidden', !S.installPrompt);
}

const notices = browserNotices({
  registration:() => S.swReg,
  historyBefore:() => S.historyBefore,
  visible:() => !document.hidden,
  open(name) {
    if (!S.me || !S.token || !(S.users.has(name) || S.groups.has(name))) return false;
    openConv(name);
    return true;
  },
});
function notifyIncoming(from, item) {
  if (!('Notification' in window) || Notification.permission !== 'granted' ||
      (S.reads[from]?.[S.me] || 0) >= item.id) return;
  const pref = S.preferences.get(from);
  notices.show(from, item, notificationText(from, pref), pref?.private);
}

class FingerprintStorageError extends Error {}
function storedPins() {
  try { return readKnown(S.me).known; }
  catch { throw new FingerprintStorageError('无法读取本机联系人指纹记录，请保留本站数据'); }
}
function saveKnown(users, { verified = false, stored = storedPins() } = {}) {
  // Preserve other tabs' writes without silently changing this session's pins.
  const session = { ...stored, ...S.known };
  const next = { ...S.known, ...stored };
  let changed = false;
  for (const { username, fp } of users) {
    if (!verified && Object.hasOwn(session, username)) continue;
    if (verified && Object.hasOwn(stored, username) &&
        stored[username] !== S.known[username] && stored[username] !== fp)
      throw new FingerprintStorageError('本机指纹已在其他页面更新，请重新登录');
    next[username] = session[username] = fp;
    changed = true;
  }
  if (changed) {
    try { localStorage.setItem(LS_KNOWN(S.me), JSON.stringify(next)); }
    catch (err) {
      throw new FingerprintStorageError(err?.name === 'QuotaExceededError' ? '本机空间不足' : '本机存储不可用');
    }
  }
  S.known = session;
}
function rollbackWarning(g) {
  return { ...g, title:'⚠ 群资料版本异常，已禁止发送', invalid:true, rolledBack:true };
}

function readGroupVersions(key) {
  const versions = S.groupVersions;
  const saved = JSON.parse(localStorage.getItem(key) || '{}');
  for (const [name, version] of Object.entries(saved)) {
    if (isGroup(name) && Number.isSafeInteger(version) && version > (versions[name] || 0))
      versions[name] = version;
  }
  return saved;
}

function groupVersionsChanged(event) {
  if (!S.token || event.key !== LS_GROUP_VER(S.me)) return;
  try {
    if (event.storageArea !== localStorage) return;
    readGroupVersions(event.key);
  } catch { return; }
  inbox.recheckVersions();
  let stale = false;
  for (const [name, group] of S.groups) {
    if (group.rolledBack || !(group.version < S.groupVersions[name])) continue;
    stale = true;
    S.groups.set(name, rollbackWarning(group));
    // The next poll may be offline. Stop an in-flight PUT immediately, but
    // leave paused jobs and possibly committed messages for reconciliation.
    for (const job of S.queue.get(name) || []) {
      if (job.file && !job.body && !job.paused && (job.busy || job.retryOnline))
        cancelStaleUpload(job);
    }
    closeRolledBackEditor(name);
    if (S.active === name) renderConvHead();
  }
  if (!stale) return;
  renderContacts();
  // Force a fresh profile even if the server's revision has not changed.
  S.revision = '';
  pollLoop();
}

// Profile decryption can outlive a login or another tab's version update.
// Commit only verified versions, including profiles reused from this tab.
async function reconcileGroupVersions(groups, token, gen) {
  const key = LS_GROUP_VER(S.me);
  function commit() {
    if (!current(token) || gen !== S.pollGen) return;
    const versions = S.groupVersions;
    let changed = false, readable = false;
    try {
      const saved = readGroupVersions(key);
      readable = true;
      changed = Object.keys(versions).some(name => saved[name] !== versions[name]);
    } catch { /* Never overwrite a record we could not read. */ }
    for (const [name, profile] of groups) {
      if (profile.invalid) continue;
      const highest = versions[name] || 0;
      if (profile.version < highest) groups.set(name, rollbackWarning(profile));
      else if (profile.version > highest) {
        versions[name] = profile.version;
        changed = true;
      }
    }
    if (readable && changed) {
      try { localStorage.setItem(key, JSON.stringify(versions)); } catch { /* Session only. */ }
    }
  }
  if (navigator.locks) {
    try { return await navigator.locks.request(key, commit); }
    catch { /* WebView may deny access to Web Locks. */ }
  }
  commit();
}

const isGroup = name => name?.startsWith('g:');
const title = name => S.groups.get(name)?.title || name;
const peers = name => isGroup(name) ? S.groups.get(name).members : [S.me, name];
const label = m => m.text || m.attachment?.name || '附件';
const current = token => token && S.token === token;
function check(token) {
  if (!current(token)) throw new Error('会话已结束');
}
function button(text, fn) {
  const b = document.createElement('button');
  b.type = 'button'; b.textContent = text; b.onclick = fn;
  return b;
}
function connection(text, waiting = false) {
  $('connection').textContent = text;
  $('connection').classList.toggle('wait', waiting);
}
function applyDirectory(users, stored = S.known, { blockOnly = false } = {}) {
  for (const u of users) {
    const keyChanged = S.known[u.username] !== u.fp ||
      (Object.hasOwn(stored, u.username) && stored[u.username] !== u.fp);
    if (blockOnly && (!keyChanged || !S.users.has(u.username))) continue;
    if (S.users.get(u.username)?.fp !== u.fp) S.bases.delete(u.username);
    S.users.set(u.username, { ...u, keyChanged });
  }
}
async function loadDirectory(token, gen) {
  const { users } = await api('GET', '/api/users', null, S.pollAbort.signal);
  for (const u of users) {
    u.fp = await Q.fingerprint(u.pubKey);
    if (!current(token) || gen !== S.pollGen) return;
    if (u.username === S.me && S.myFp !== u.fp) {
      logout();
      authMsg('本账号的密钥已更换，请重新登录');
      throw new Error('密钥已更换');
    }
  }
  // Re-read after the request and all fingerprint computations.
  let stored;
  try {
    stored = storedPins();
    saveKnown(users, { stored });
  } catch (err) {
    // Still block changed keys immediately, without trusting any new contacts.
    applyDirectory(users, stored, { blockOnly:true });
    if (S.active) renderConvHead();
    renderContacts();
    throw err;
  }
  applyDirectory(users, stored);
}

function getBase(peer) {
  if (!S.bases.has(peer)) {
    const u = S.users.get(peer);
    if (!u) throw new Error('联系人尚未同步');
    const p = Q.derivePairBase(S.priv, u.pubKey);
    p.catch(() => { if (p === S.bases.get(peer)) S.bases.delete(peer); });
    S.bases.set(peer, p);
  }
  return S.bases.get(peer);
}

function trustedPeer(name) {
  const u = S.users.get(name);
  return !!u && (name === S.me || !u.keyChanged);
}
function getTrustedBase(peer) {
  if (!trustedPeer(peer)) throw new Error('发件人公钥待核验');
  return getBase(peer);
}

function checkedKeys(names) {
  return Object.fromEntries(names.map(name => {
    const u = S.users.get(name);
    if (!u || (name !== S.me && u.keyChanged)) throw new Error('请先在单聊中核对 ' + name + ' 的指纹');
    return [name, u.pubKey.x + '.' + u.pubKey.y];
  }));
}
const liveChat = initLiveChat({
  session:() => ({ enabled:S.config.experimentalMls === true, ready:S.ready, active:S.active,
    token:S.token, me:S.me, myFp:S.myFp }),
  fingerprint:peer => {
    const member = S.users.get(peer);
    return member && !member.keyChanged && member.fp === S.known[peer] ? member.fp : null;
  },
  getBase, checkedKeys, api, toast,
});

async function syncState(r, token, gen) {
  if (r.directory !== S.directory) {
    await loadDirectory(token, gen);
    if (!current(token) || gen !== S.pollGen) return;
  }
  const groups = new Map();
  for (const g of r.groups) {
    const prev = S.groups.get(g.group);
    const minVersion = Math.max(
      Number.isSafeInteger(S.groupVersions[g.group]) ? S.groupVersions[g.group] : 0,
      prev && !prev.invalid ? prev.version : 0,
    );
    if (!Number.isSafeInteger(g.version) || g.version < 1 || g.version < minVersion) {
      groups.set(g.group, rollbackWarning(g));
      continue;
    }
    if (prev && !prev.invalid && prev.version === g.version && r.directory === S.directory &&
        prev.moderationVersion === g.moderationVersion &&
        JSON.stringify(prev.admins) === JSON.stringify(g.admins)) {
      groups.set(g.group, prev);
      continue;
    }
    try {
      const data = await Q.openGroupProfile(getTrustedBase, S.me, g);
      if (typeof data.title !== 'string') throw new Error();
      groups.set(g.group, { ...g, title: data.title });
    } catch {
      groups.set(g.group, { ...g, title: '群资料无法解密', invalid: true });
    }
  }
  if (!current(token) || gen !== S.pollGen) return;
  if (groups.size) await reconcileGroupVersions(groups, token, gen);
  if (!current(token) || gen !== S.pollGen) return;
  for (const [name, previous] of S.groups) {
    // Removal and re-entry may both have happened while offline.
    const next = groups.get(name);
    if (next?.rolledBack) closeRolledBackEditor(name);
    if (editing?.group === name && next?.version !== editing.version && $('group-dialog').open &&
        !$('group-save').disabled && !$('group-leave').disabled) {
      $('group-dialog').close();
      toast('群成员已更新，请重新打开群资料');
    }
    if (next?.version === previous.version && editing?.group === name && $('group-dialog').open) {
      memberControls.sync(next);
      updateMemberList();
    }
    if (next?.muted?.includes(S.me) && !previous.muted?.includes(S.me)) {
      for (const job of S.queue.get(name) || []) {
        clearTimeout(job.retryTimer);
        job.retryOnline = false;
        job.error = '你已被本群禁言';
        job.uploadAbort?.abort(new Error(job.error));
      }
    }
    if (next && (next.joined?.[S.me] ?? 1) === (previous.joined?.[S.me] ?? 1)) {
      if (next.version !== previous.version || next.invalid) checkGroupReferences(name, next);
      continue;
    }
    if (S.active === name) closeConv();
    notices.dismiss(name);
    for (const job of S.queue.get(name) || []) abandon(job);
    S.msgs.delete(name); S.drafts.delete(name); S.recoveredReplies.delete(name); S.queue.delete(name);
    draftStore.forget(name);
    try { saveConversationPreference(name, null); }
    catch { S.preferences.delete(name); }
    if (editing?.group === name) $('group-dialog').close();
  }
  S.groups = groups;
  for (const jobs of S.queue.values()) {
    for (const job of jobs) {
      // A prepared message may already be committed. Only cancel an active
      // transfer while it is still unbound, even if a PUT is awaiting an ACK.
      if ((!job.paused && (!job.file || job.body)) || matchesDestination(job)) continue;
      cancelStaleUpload(job);
    }
  }
  inbox.sync(r.invitations || []);
  if (!S.revision) {
    const stored = await draftStore.restore();
    if (!current(token) || gen !== S.pollGen) return;
    for (const [name, text] of stored) {
      if (!S.drafts.has(name)) S.drafts.set(name, { text, stamp:draftBinding(name), status:'已恢复本机文字草稿' });
    }
  }
  for (const [name, draft] of S.drafts) {
    if (draft.stamp && draft.stamp !== draftBinding(name)) {
      draftStore.forget(name);
      draftStatus(name, '会话已变化，请核对后再发送');
    }
  }
  if (r.historyBefore <= r.serverTime) applyRetention(r.historyBefore);
  S.directory = r.directory;
  S.reads = r.reads;
  notices.sync(S.reads, S.me, S.preferences);
  timeline.refresh();
  S.revision = r.revision;
  if (S.active) {
    renderConvHead();
    for (const node of $('messages').querySelectorAll('[data-sent]')) {
      updateReceipt(node, sentMessages.get(node));
    }
  }
  renderContacts();
}

function messageDedupKey(name, m) {
  if (typeof m.clientId === 'string' && m.clientId) return 'cid:' + name + '|' + m.from + '|' + m.clientId;
  if (!m.group && typeof m.salt === 'string' && typeof m.iv === 'string')
    return 'raw:' + m.from + '|' + m.to + '|' + m.salt + '|' + m.iv;
  return null;
}

function remember(name, m) {
  // An acknowledgement can follow the poll that already delivered or expired it.
  if (m.ts < S.historyBefore || S.seen.has(m.id) || (!m.recalled && m.id <= S.lastId)) return;
  const dedupKey = m.dedupKey || messageDedupKey(name, m);
  if (dedupKey && !m.recalled && S.seenKeys.has(dedupKey) && S.seenKeys.get(dedupKey) !== m.id) return;
  if (m.id > S.lastId) S.seen.add(m.id);
  if (dedupKey && !m.bad) S.seenKeys.set(dedupKey, m.id);
  if (m.reaction) {
    const target = S.msgs.get(name)?.find(item => item.id === m.reaction.id);
    if (applyReaction(target, m) && name === S.active) {
      const row = $('messages').querySelector('[data-message="' + target.id + '"]');
      if (row) drawReactions(row, target);
      if (reactionTarget === target) drawPicker();
    }
    return;
  }
  if (!isGroup(name)) scheduleCache();
  const list = S.msgs.get(name) || [];
  S.msgs.set(name, list);
  if (m.replyTo && !quotedMessage(list, m)) hideLinkedQuote(m);
  const outOfOrder = list.length && list.at(-1).id > m.id;
  list.push(m);
  if (outOfOrder) list.sort((a,b) => a.id - b.id);
  if (name === S.active) {
    if (outOfOrder) renderMessages(timeline.position());
    else appendMessage(m, true);
    messageSearch.refresh();
  }
}

async function receive(m, initial, token, gen) {
  const mine = m.from === S.me;
  const name = m.group || (mine ? m.to : m.from);
  if (m.recalledId) return applyRecall(name, m);
  if (S.seen.has(m.id)) return;
  const dedupKey = messageDedupKey(name, m);
  if (dedupKey && S.seenKeys.has(dedupKey) && S.seenKeys.get(dedupKey) !== m.id) return;
  const peer = m.group ? m.from : name;
  const peerTrusted = trustedPeer(peer);
  const item = { id: m.id, from: m.from, ts: m.ts, clientId: m.clientId, version:m.version,
    recipients:m.recipients, dedupKey };
  try {
    const base = await getBase(peer);
    const data = m.group ? await Q.openGroup(base, S.me, m) : await Q.decryptMessage(base, m);
    if (!m.group && (data.kind !== undefined || data.invite !== undefined ||
        (data.cid !== undefined && data.cid !== m.clientId))) throw new Error();
    if (typeof data.t !== 'string' || data.attachment?.id !== m.file ||
        (data.attachment && typeof data.attachment.name !== 'string') ||
        data.attachment?.v !== m.fileVersion ||
        (m.fileVersion !== undefined && !validParts(data.attachment))) throw new Error();
    item.text = data.t;
    item.attachment = data.attachment;
    item.quote = typeof data.quote === 'string' ? data.quote : '';
    if (item.quote && data.replyTo) item.replyTo = data.replyTo;
    if (data.reaction && data.t === reactionText && !m.file && !item.quote) item.reaction = data.reaction;
    if (!peerTrusted && !item.reaction) item.unverifiedKey = true;
  } catch {
    item.text = '⚠ 无法解密（密钥不匹配或内容被篡改）'; item.bad = true;
  }
  if (!current(token) || gen !== S.pollGen || S.seen.has(m.id)) return;
  remember(name, item);
  if (mine && m.clientId) clearPending(name, m.clientId);
  if (!mine && !initial && !item.reaction && !item.bad && peerTrusted) notifyIncoming(name, item);
}

const retryLimit = 3;
// An online event does not mean that recipients, recalls and delivery ACKs are
// up to date. Keep this barrier across poll restarts until the last short page.
function deferRetries() {
  S.syncBeforeRetry = true;
  for (const queue of S.queue.values()) {
    for (const job of queue) clearTimeout(job.retryTimer);
  }
  if (S.queue.get(S.active)?.some(job => job.file && job.retryOnline)) renderQueue();
}
function resumeRetries() {
  if (!S.syncBeforeRetry || !navigator.onLine) return;
  S.syncBeforeRetry = false;
  for (const queue of S.queue.values()) {
    for (const job of queue) if (job.retryOnline) transmit(job);
  }
}

async function pollLoop() {
  const token = S.token;
  const gen = ++S.pollGen;
  let immediate = true;
  S.pollAbort?.abort();
  while (current(token) && gen === S.pollGen) {
    try {
      const ctrl = S.pollAbort = new AbortController();
      const url = '/api/messages?since=' + S.lastId + '&revision=' +
        encodeURIComponent(S.revision) + liveChat.query() + '&recalls=1&wait=' + (S.ready && !immediate ? 25 : 0);
      const r = await api('GET', url, null, ctrl.signal);
      if (!current(token) || gen !== S.pollGen) break;
      S.recallWindowMs = r.recallWindowMs || 0;
      S.clockOffset = r.serverTime ? r.serverTime - Date.now() : 0;
      if (r.revision) await syncState(r, token, gen);
      else inbox.expireDue();
      if (!current(token) || gen !== S.pollGen) break;
      for (const m of r.messages) {
        await receive(m, !S.ready, token, gen);
        if (!current(token) || gen !== S.pollGen) return;
        S.lastId = m.id; // Only advance after processing this ordered poll result.
      }
      // Only sends ahead of the ordered poll cursor still need deduplication.
      for (const id of S.seen) if (id <= S.lastId) S.seen.delete(id);
      immediate = r.messages.length >= 200;
      if (!S.ready && !immediate) {
        S.ready = true;
        scheduleCache();
        S.checkSavedUploads = true;
      }
      // A background tab may have missed the original owner's exit. Only
      // offer its files after consuming every page of membership and recalls.
      if (!immediate && S.checkSavedUploads) {
        S.checkSavedUploads = false;
        recoverUploads(token);
      }
      await liveChat.sync(r.live);
      if (!current(token) || gen !== S.pollGen) break;
      if (!immediate) resumeRetries();
      connection(immediate ? '同步历史消息…' : '已连接 · 端到端加密');
      $('create-group').disabled = !S.directory;
      if (r.messages.length) renderContacts();
      if (S.ready && S.nextGroup && S.groups.has(S.nextGroup)) {
        openConv(S.nextGroup); S.nextGroup = null;
      }
      markRead();
    } catch (err) {
      if (!current(token) || gen !== S.pollGen) break;
      immediate = true;
      deferRetries();
      connection(err instanceof FingerprintStorageError ? err.message + ' · 正在重试' : '连接中断 · 正在重连', true);
      await sleep(2500);
    }
  }
}

function unread(name) {
  const list = S.msgs.get(name) || [];
  const last = S.reads[name]?.[S.me] || 0;
  let count = 0;
  for (let i = list.length - 1; i >= 0 && list[i].id > last; i--) {
    if (list[i].from !== S.me && !list[i].recalled) count++;
  }
  return count;
}
const searching = () => messageSearch.open();
const timeline = initTimeline({ unread:() => unread(S.active), read:markRead, searching,
  locate:id => messageSearch.close({ id }) });
const messageSearch = initMessageSearch({
  timeline, collapseReaders, group:() => isGroup(S.active), messages:() => S.msgs.get(S.active) || [], active:() => !!S.active, read:markRead,
});
function markRead() {
  const name = S.active;
  if (!name || !S.ready || document.hidden || searching() || document.querySelector('dialog[open]') ||
      !$('messages').clientHeight || !timeline.atEnd()) return;
  const last = (S.msgs.get(name) || []).findLast(m => m.from !== S.me && !m.bad && !m.recalled);
  if (!last || last.id <= (S.reads[name]?.[S.me] || 0) || S.reading.has(name)) return;
  const token = S.token;
  S.reading.add(name);
  // A stalled response must not block newer read positions for this thread.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  api('POST', '/api/read', { id: last.id }, controller.signal).then(ack => {
    if (!current(token)) return;
    if (controller.signal.aborted || ack?.ok !== true) {
      S.reading.delete(name);
      return; // Retry on the next sync or visibility change.
    }
    if (last.ts < S.historyBefore || !S.msgs.get(name)?.includes(last)) {
      S.reading.delete(name);
      return markRead();
    }
    const read = S.reads[name] ??= {};
    read[S.me] = Math.max(last.id, read[S.me] || 0);
    notices.dismiss(name, read[S.me]);
    S.reading.delete(name); renderContacts(); timeline.refresh(); markRead();
  }).catch(() => { if (current(token)) S.reading.delete(name); })
    .finally(() => clearTimeout(timeout));
}
const sentMessages = new WeakMap();
function collapseReaders() {
  const lists = $('messages').querySelectorAll('.readers');
  if (!lists.length) return;
  const saved = timeline.position();
  for (const list of lists) {
    list.closest('li').querySelector('[data-sent] button').setAttribute('aria-expanded', 'false');
    list.remove();
  }
  timeline.restore(saved);
}
function updateReceipt(node, message) {
  const group = S.groups.get(S.active);
  const readers = Object.entries(S.reads[S.active] || {}).filter(([name, last]) => {
    if (name === S.me || last < message.id) return false;
    return !group || (group.members.includes(name) && message.recipients?.includes(name) &&
      message.version >= (group.joined?.[name] ?? 1));
  }).map(([name]) => name);
  const control = node.firstElementChild;
  if (!group || !readers.length) {
    if (control) node.closest('li').querySelector('.readers')?.remove();
    node.textContent = readers.length ? '已读' : '已发送';
    return;
  }
  const label = readers.length + ' 人已读';
  if (!control) {
    const toggle = button(label, () => {
      const saved = timeline.position();
      const open = toggle.getAttribute('aria-expanded') === 'true';
      toggle.setAttribute('aria-expanded', String(!open));
      if (open) node.closest('li').querySelector('.readers').remove();
      else updateReceipt(node, message);
      timeline.restore(saved);
    });
    toggle.setAttribute('aria-expanded', 'false');
    toggle.title = '查看已读成员';
    node.replaceChildren(toggle);
    return;
  }
  if (control.textContent !== label) control.textContent = label;
  if (control.getAttribute('aria-expanded') === 'false') return;
  const row = node.closest('li');
  let list = row.querySelector('.readers');
  if (!list) {
    list = document.createElement('div');
    list.className = 'readers';
    row.append(list);
  }
  const names = readers.sort().join('、');
  if (list.textContent !== names) list.textContent = names;
}

const preferenceFields = new Map([
  ['pref-pin', 'pinned'], ['pref-mute', 'muted'], ['pref-private', 'private'],
]);
function loadConversationSettings() {
  const pref = S.preferences.get(S.active);
  $('conversation-name').textContent = title(S.active);
  for (const [id, field] of preferenceFields) $(id).checked = !!pref?.[field];
}
function saveConversationPreference(name, change) {
  // A cached v0.4.1 preferences.js expects the current map and a complete value.
  // Keep this snapshot even if writing the requested change fails.
  S.preferences = readPreferences(localStorage.getItem(preferenceKey(S.me)));
  if (!change && !S.preferences.has(name)) return;
  const pref = change && { ...S.preferences.get(name), ...change };
  S.preferences = savePreference(S.preferences, S.me, name, pref);
}
function updateConversationSettings({ target }) {
  const field = preferenceFields.get(target.id);
  if (!field || !S.active || !S.me) return;
  try {
    // Other checkboxes may still reflect a previous tab's state.
    saveConversationPreference(S.active, { [field]:target.checked });
  } catch {
    toast('会话设置未保存，请检查本机空间');
  }
  loadConversationSettings();
  reminders?.update();
  renderContacts();
  notices.sync(S.reads, S.me, S.preferences);
}
function contactRows() {
  return [...S.groups.keys(), ...S.users.keys()].filter(name => name !== S.me).map(name => {
    const pref = S.preferences.get(name), group = S.groups.get(name);
    const m = S.msgs.get(name)?.at(-1);
    const draft = (S.drafts.has(name) || S.recoveredReplies.has(name)) && !pref?.private;
    const by = m?.from === S.me ? '我 · ' : group && m ? m.from + ' · ' : '';
    const preview = pref?.private ? '已隐藏预览' : draft ? '草稿' :
      S.queue.get(name)?.some(job => job.paused === 'restored') ? '附件待确认续传' :
      S.queue.get(name)?.some(job => job.paused) ? '附件已暂停' :
      S.queue.get(name)?.length ? '有待发送的消息' :
      m ? by + label(m).slice(0,60) : group ? group.members.length + ' 位成员' : '发起加密会话';
    return {
      name, title:title(name), group:!!group, active:name === S.active, draft, preview,
      pinned:pref?.pinned, muted:pref?.muted, changed:S.users.get(name)?.keyChanged,
      unread:unread(name), last:m?.id || 0, ts:m?.ts,
    };
  });
}

function showContactList(focus) {
  if (S.active && matchMedia('(max-width:700px)').matches) {
    if (history.state?.conv) {
      window.addEventListener('popstate', focus, { once:true });
      history.back();
      return;
    }
    closeConv();
  }
  focus();
}
const contactList = initContacts({ rows:contactRows, open:openConv, showList:showContactList });
function closeResumePicker() {
  $('resume-dialog').close();
  $('resume-list').replaceChildren();
}
function openPaused(name) {
  closeResumePicker();
  if (!S.queue.get(name)?.some(job => job.paused)) return;
  openConv(name);
  const row = $('queue').querySelector('.paused-upload');
  row?.scrollIntoView({ block:'nearest' });
  row?.querySelector('button')?.focus({ preventScroll:true });
}
function copyExpiry(until, earliest = false) {
  const expiry = document.createElement('time'), date = new Date(until);
  expiry.dateTime = date.toISOString();
  expiry.textContent = (earliest ? '本机副本最早 ' : '本机副本 ') + date.toTimeString().slice(0, 8) + ' 到期';
  return expiry;
}
function pausedThreads() {
  const threads = [];
  for (const [name, jobs] of S.queue) {
    let count = 0, earliest = null;
    for (const job of jobs) {
      if (!job.paused) continue;
      count++;
      const until = job.saved && uploadStore?.expiresAt(job.id);
      if (until && (!earliest || until < earliest)) earliest = until;
    }
    if (count) threads.push({ name, count, earliest });
  }
  return threads;
}
function drawResumePicker(threads) {
  const list = $('resume-list');
  // Keep keyboard focus and tap targets stable while other chats sync.
  const existing = new Map([...list.children].map(b => [b.dataset.threadKey, b]));
  for (const { name, count, earliest } of threads) {
    let item = existing.get(name);
    if (!item) {
      item = button('', () => openPaused(name));
      item.dataset.threadKey = name;
      item.append(document.createElement('bdi'), document.createElement('small'));
      list.append(item);
    }
    existing.delete(name);
    item.firstChild.textContent = title(name);
    item.querySelector('small').textContent = (isGroup(name) ? '群聊' : '单聊') + ' · ' + count + ' 件';
    item.querySelector('time')?.remove();
    if (earliest) item.append(copyExpiry(earliest, true));
  }
  for (const stale of existing.values()) stale.remove();
}
$('resume-close').onclick = closeResumePicker;
$('resume-dialog').oncancel = closeResumePicker;
$('resume-inbox').onclick = () => {
  uploadStore?.expireDue();
  const threads = pausedThreads();
  if (threads.length === 1) return openPaused(threads[0].name);
  if (!threads.length) return;
  drawResumePicker(threads);
  $('resume-dialog').showModal();
};
function renderContacts() {
  contactList.draw();
  const control = $('resume-inbox');
  const threads = pausedThreads();
  const count = threads.reduce((n, t) => n + t.count, 0);
  control.hidden = !count;
  control.textContent = count ? '待续传附件 · ' + count : '';
  if (threads.length > 1) control.setAttribute('aria-haspopup', 'dialog');
  else control.removeAttribute('aria-haspopup');
  if ($('resume-dialog').open) {
    if (!count) closeResumePicker();
    else drawResumePicker(threads);
  }
}
const closeEmoji = initEmojiPanel({
  toggle:$('emoji-toggle'), panel:$('emoji-panel'), input:$('send-text'), warn:toast,
});

function renderConvHead() {
  const name = S.active, g = S.groups.get(name);
  portrait($('peer-avatar'), name, title(name), !!g);
  $('peer-name').textContent = title(name);
  $('peer-fp').textContent = g ? g.members.length + ' 位成员 · 群主 ' + g.from : '对方指纹 ' + S.users.get(name).fp;
  $('verify').classList.toggle('hidden', !!g);
  if (verification && !stillCurrent(verification)) closeVerification();
  $('group-edit').classList.toggle('hidden', !g);
  $('group-edit').disabled = !!g?.rolledBack;
  const changed = peers(name).filter(n => n !== S.me && S.users.get(n)?.keyChanged);
  const alone = g?.members.length === 1;
  const muted = !!g?.muted?.includes(S.me);
  const disabled = !!g?.invalid || !!changed.length || alone || muted;
  $('key-warn').classList.toggle('hidden', !disabled);
  $('btn-trust').classList.toggle('hidden', !!g);
  $('key-warn').firstChild.textContent = g?.invalid ? '群资料无法验证，请联系群主更新。' :
    alone ? '群里只剩你了，请先添加其他成员。' :
    muted ? '你已被本群禁言，仍可阅读消息。' :
    g ? '请先在单聊核对以下成员的新指纹：' + changed.join('、') : '对方公钥已变更，请通过其他渠道核对指纹。';
  for (const id of ['send-text','send-btn','attach','emoji-toggle']) $(id).disabled = disabled;
  if (disabled) { cancelVoice?.(); closeEmoji(); }
  if (disabled || !canReference(reactionTarget, g)) closeReactions();
  $('voice').disabled = disabled || !!S.drafts.get(name)?.file;
  $('send-text').placeholder = muted ? '已禁言' : alone ? '请添加成员' : disabled ? '核对密钥后才能发送' : '输入消息';
  renderQueue();
}
function openConv(name, push = true) {
  closeEmoji();
  $('conversation-dialog').close();
  closeReactions();
  if (S.active !== name) cancelVoice?.();
  if (push && S.active !== name) history.pushState({ conv: name }, '');
  S.active = name;
  $('conv-empty').classList.add('hidden');
  $('conv-box').classList.remove('hidden');
  $('chat-view').classList.add('in-conv');
  timeline.clearReply();
  messageSearch.reset();
  const last = S.reads[name]?.[S.me] || 0;
  const first = S.msgs.get(name)?.find(m => m.id > last && m.from !== S.me && !m.recalled);
  renderConvHead(); renderDraft(); renderMessages(first && { id:first.id, offset:12 });
  renderContacts(); markRead();
  if (!$('send-text').disabled && !matchMedia('(pointer: coarse)').matches) $('send-text').focus();
}
function closeConv() {
  closeEmoji();
  $('peer-avatar').removeAttribute('data-initial');
  $('peer-avatar').removeAttribute('data-tint');
  $('peer-name').textContent = $('peer-fp').textContent = '';
  $('conversation-dialog').close();
  $('conversation-name').textContent = '';
  closeReactions();
  cancelVoice?.();
  closeVerification();
  S.active = null;
  timeline.clearReply();
  $('chat-view').classList.remove('in-conv');
  $('conv-box').classList.add('hidden');
  $('conv-empty').classList.remove('hidden');
  clearUrls();
  $('messages').replaceChildren(); $('queue').replaceChildren();
  timeline.end();
  $('send-text').value = ''; messageSearch.reset();
  $('draft-state').textContent = '';
  renderRecoveredReplies();
  renderContacts();
}

function autoGrow() {
  const ta = $('send-text');
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight + 2, 140) + 'px';
}
let reactionTarget;
function closeReactions() {
  if (!reactionTarget) return;
  reactionTarget = null;
  $('reaction-options').replaceChildren();
  $('reaction-people').replaceChildren();
  $('reaction-dialog').close();
}
function drawPicker() {
  const m = reactionTarget;
  const options = $('reaction-options'), people = $('reaction-people');
  options.replaceChildren(); people.replaceChildren();
  for (const emoji of emojis) {
    const option = button(emoji, () => {
      closeReactions();
      const name = S.active;
      if (!name || $('send-btn').disabled || !canReference(m, S.groups.get(name)) || !S.msgs.get(name)?.includes(m)) return;
      if (S.queue.get(name)?.some(job => job.reaction?.id === m.id)) return toast('此消息已有待发送的回应');
      enqueue(name, { text:reactionText, reaction:makeReaction(m, S.me, emoji) });
    });
    option.setAttribute('aria-pressed', String(m.reactions?.get(S.me)?.emoji === emoji));
    options.append(option);
  }
  for (const [emoji, names] of counts(m)) {
    const line = document.createElement('p');
    line.textContent = emoji + '　' + names.join('、');
    people.append(line);
  }
}
function openReactions(m) {
  if (S.groups.get(S.active)?.muted?.includes(S.me)) return toast('你已被本群禁言');
  if ($('send-btn').disabled) return toast('请先核对会话密钥');
  if (!canReference(m, S.groups.get(S.active))) return toast('新成员无法查看这条历史消息，不能发送回应');
  reactionTarget = m;
  drawPicker();
  $('reaction-dialog').showModal();
}
function drawReactions(row, m) {
  const el = row.querySelector('.reactions');
  const saved = row.isConnected && timeline.position();
  el.replaceChildren();
  for (const [emoji, names] of counts(m)) {
    const chip = button(emoji + ' ' + names.length, () => openReactions(m));
    chip.title = names.join('、');
    chip.setAttribute('aria-pressed', String(names.includes(S.me)));
    el.append(chip);
  }
  if (row.isConnected) timeline.restore(saved);
}
function checkGroupReferences(name, group) {
  const stale = new Set();
  for (const item of [S.drafts.get(name), ...(S.queue.get(name) || [])]) {
    const id = item?.quoteId || item?.reaction?.id;
    if (id && !canReference(S.msgs.get(name)?.find(m => m.id === id), group)) stale.add(id);
  }
  if (stale.size) discardReferences(name, stale);
}
function validQuote(name, draft) {
  const source = S.msgs.get(name)?.find(m => m.id === draft.quoteId);
  return canReference(source, S.groups.get(name)) && quoteFor(source) === draft.quote;
}
function restoreDraft(name, { stamp, text, file }) {
  S.drafts.set(name, { stamp, text, file });
  if (stamp && stamp !== draftBinding(name)) draftStatus(name, '会话已变化，请核对后再发送');
  else if (text && stamp)
    draftStore.save(name, text, { onlyIfEmpty:true });
  if (S.active === name) renderDraft();
  renderContacts();
}
function canRecoverText(job) {
  return !job.body && !!job.text?.trim() && (job.file ? job.file instanceof Blob : !!job.quoteId);
}
function keepUnsentDraft(job) {
  const { name, file, text, stamp } = job;
  // Restored jobs have encrypted bytes and file metadata, not a source File.
  if (job.body || (file && !(file instanceof Blob))) return;
  // A free composer can retain the original File. Never queue a second
  // copy of it or its expired quote behind a newer draft.
  if (canRecoverText(job) && (S.drafts.has(name) || (!file && S.recoveredReplies.has(name)))) {
    const replies = S.recoveredReplies.get(name) || [];
    replies.push({ stamp, text, caption:!!file });
    S.recoveredReplies.set(name, replies);
    if (S.active === name) renderRecoveredReplies();
    renderContacts();
  } else if (!S.drafts.has(name)) restoreDraft(name, job);
}
function renderRecoveredReplies() {
  const count = S.recoveredReplies.get(S.active)?.length || 0;
  if (!count) return $('recovered-replies')?.remove();
  // The PWA can load a newer script alongside an older cached HTML page.
  if (!$('recovered-replies')) {
    const bar = document.createElement('div'), label = document.createElement('span');
    bar.id = 'recovered-replies';
    bar.setAttribute('role', 'group');
    bar.setAttribute('aria-label', '待取回的文字');
    label.id = 'recovered-count';
    label.setAttribute('role', 'status');
    const recover = button('取回', () => takeReply(false));
    const discard = button('放弃', () => takeReply(true));
    recover.id = 'recover-reply';
    discard.id = 'discard-reply';
    recover.title = '将第一条文字放回输入框';
    discard.title = '放弃第一条文字';
    for (const control of [recover, discard]) control.setAttribute('aria-describedby', label.id);
    bar.append(label, recover, discard);
    $('queue').after(bar);
  }
  const occupied = S.drafts.has(S.active);
  $('recover-reply').disabled = occupied;
  const caption = S.recoveredReplies.get(S.active)[0].caption;
  const status = count + ' 条待取回 · ' + (occupied ? '请先处理草稿' : caption ? '仅取回说明' : '仅本页');
  if ($('recovered-count').textContent !== status) $('recovered-count').textContent = status;
}
function takeReply(discard) {
  const name = S.active, replies = S.recoveredReplies.get(name);
  if (!replies?.length) return;
  if (discard) {
    if (!confirm('放弃最早一条未发送的文字？放弃后无法恢复。')) return;
  } else if (S.drafts.has(name) || $('send-text').value) return toast('请先处理当前草稿');
  const reply = replies.shift();
  if (!replies.length) S.recoveredReplies.delete(name);
  if (discard) {
    renderRecoveredReplies();
    renderContacts();
  } else {
    restoreDraft(name, reply);
    $('send-text').focus();
  }
}
function discardReferences(name, removed) {
  if (S.active === name) timeline.clearReply(removed);
  if (removed.has(reactionTarget?.id)) closeReactions();
  for (const job of S.queue.get(name) || []) {
    if (removed.has(job.reaction?.id)) clearPending(name, job.id);
    if (!removed.has(job.quoteId)) continue;
    // An existing envelope might already have reached the server. Do not
    // silently change the quoted text and retry under the same clientId.
    abandon(job);
    keepUnsentDraft(job);
    toast('原引用已失效，已取消相关待发任务，请核对后再发送');
  }
  const draft = S.drafts.get(name);
  if (!removed.has(draft?.quoteId)) return;
  delete draft.quote;
  delete draft.quoteId;
  if (!draft.text && !draft.file) S.drafts.delete(name);
  if (S.active === name) renderDraft();
}

function hideLinkedQuote(m) {
  delete m.replyTo;
  delete m.quote;
  m.quoteHidden = true;
}
function hideSourcePreviews(name, removed) {
  for (const m of S.msgs.get(name) || []) {
    if (!m.replyTo || !removed.has(m.replyTo.id)) continue;
    hideLinkedQuote(m);
    if (S.active === name) {
      const q = $('messages').querySelector('[data-message="' + m.id + '"] blockquote');
      if (q) q.textContent = '原消息不可用';
    }
  }
}
function applyRetention(before) {
  if (!Number.isSafeInteger(before) || before <= S.historyBefore) return;
  S.historyBefore = before;
  notices.expire();
  // Initial sync does not load the old offline snapshot into S.msgs.
  let updateCache = !S.revision && before > Date.now() - 7 * 86400000;
  for (const [name, list] of S.msgs) {
    const removed = new Set();
    const kept = list.filter(m => {
      if (m.ts >= before) return true;
      removed.add(m.id);
      return false;
    });
    if (!removed.size) continue;
    if (!isGroup(name)) updateCache = true;
    if (kept.length) S.msgs.set(name, kept);
    else S.msgs.delete(name);
    discardReferences(name, removed);
    hideSourcePreviews(name, removed);
    if (S.active !== name) continue;
    const saved = timeline.position();
    // Leave unaffected players, previews and transfers mounted.
    for (const row of $('messages').querySelectorAll('[data-message]')) {
      const id = Number(row.dataset.message);
      if (!removed.has(id)) continue;
      releaseMedia(row, id);
      row.remove();
    }
    timeline.restore(saved);
    messageSearch.refresh();
  }
  if (updateCache) {
    invalidateCache();
    scheduleCache();
  }
}

function applyRecall(name, event) {
  if (event.ts < S.historyBefore) return;
  const { recalledId:id, from, ts, clientId } = event;
  if (typeof clientId === 'string' && clientId) S.seenKeys.set('cid:' + name + '|' + from + '|' + clientId, id);
  notices.recall(name, id);
  const list = S.msgs.get(name);
  const index = list?.findIndex(m => m.id === id) ?? -1;
  if (index >= 0 && list[index].recalled) return;
  const notice = { id, from, ts, clientId, recalled:true, text:(from === S.me ? '我' : from) + '撤回了一条消息' };
  if (from === S.me && clientId) clearPending(name, clientId);
  const removed = new Set([id]);
  discardReferences(name, removed);
  hideSourcePreviews(name, removed);
  if (!isGroup(name)) invalidateCache();
  if (index < 0) remember(name, notice);
  else {
    list[index] = notice;
    if (!isGroup(name)) scheduleCache();
    if (S.active === name) {
      const row = $('messages').querySelector('[data-message="' + id + '"]');
      if (row) {
        const saved = timeline.position();
        releaseMedia(row, id);
        showRecall(row, notice);
        timeline.restore(saved);
        messageSearch.refresh();
      }
    }
  }
  renderContacts();
}
function showRecall(row, m) {
  row.className = 'recalled';
  row.removeAttribute('data-initial');
  row.removeAttribute('data-tint');
  row.textContent = m.text + ' · ' + fmtTime(m.ts);
}
async function recallMessage(name, m, control) {
  if (!confirm('撤回这条消息？对方已保存的内容和已发送的引用仍可能保留。')) return;
  const token = S.token;
  control.disabled = true;
  try {
    const event = await api('POST', '/api/messages/recall', { id:m.id, clientId:m.clientId }, AbortSignal.timeout(15000));
    if (current(token) && S.msgs.get(name)?.includes(m)) applyRecall(name, event);
  } catch (err) {
    if (!current(token)) return;
    control.disabled = false;
    toast(err.status ? err.message : '未收到撤回确认，请检查同步结果后重试');
  }
}
let recallTimer;
function expireControls() {
  recallTimer = null;
  let pending = false;
  for (const node of $('messages').querySelectorAll('[data-recall]')) {
    if (Number(node.dataset.recall) <= Date.now() + S.clockOffset) node.remove();
    else pending = true;
  }
  if (pending) recallTimer = setTimeout(expireControls, 1000);
}
function renderMessages(saved) {
  clearUrls();
  const ol = $('messages');
  ol.replaceChildren();
  for (const m of S.msgs.get(S.active) || []) appendMessage(m, false);
  timeline.restore(saved);
}
const chatClock = new Intl.DateTimeFormat('zh-CN', { hour:'2-digit', minute:'2-digit', hourCycle:'h23' });
function appendMessage(m, scroll) {
  const ol = $('messages'), follow = scroll && timeline.atEnd();
  const li = document.createElement('li');
  li.dataset.message = m.id;
  if (m.recalled) {
    showRecall(li, m);
    ol.append(li);
    if (follow) timeline.end();
    return;
  }
  const mine = m.from === S.me;
  if (mine) li.classList.add('mine');
  if (!mine && isGroup(S.active)) {
    portrait(li, m.from, m.from);
    const sender = document.createElement('span');
    sender.className = 'sender';
    sender.textContent = m.from;
    li.append(sender);
  }
  const b = document.createElement('div');
  b.className = 'bubble' + (m.bad ? ' bad' : '');
  if (m.quote || m.quoteHidden) {
    const q = document.createElement('blockquote');
    if (m.replyTo) {
      const link = button(m.quote, () => {
        const source = quotedMessage(S.msgs.get(S.active), m);
        if (!source || !li.isConnected) return toast('原消息不可用');
        messageSearch.close(source);
        timeline.rememberReply(source.id, m.id);
      });
      link.title = '定位原消息';
      link.setAttribute('aria-label', '定位原消息 · ' + m.quote);
      q.append(link);
    } else q.textContent = m.quoteHidden ? '原消息不可用' : m.quote;
    b.append(q);
  }
  b.append(m.text);
  if (m.attachment) addAttachment(b, m);
  const meta = document.createElement('div');
  meta.className = 'meta';
  const time = document.createElement('time');
  time.dateTime = new Date(m.ts).toISOString();
  time.title = fmtTime(m.ts);
  time.textContent = new Date(m.ts).toDateString() === new Date().toDateString() ? chatClock.format(m.ts) : time.title;
  meta.append(time);
  if (m.unverifiedKey) {
    const warn = document.createElement('span');
    warn.className = 'unverified-key';
    warn.textContent = '密钥未核验';
    meta.append(warn);
  }
  if (mine) {
    const state = document.createElement('span'); state.dataset.sent = m.id;
    sentMessages.set(state, m);
    updateReceipt(state, m); meta.append(state);
  }
  if (!m.bad) meta.append(messageAction('回复', 'reply', () => {
    const group = S.groups.get(S.active);
    if (group?.muted?.includes(S.me)) return toast('你已被本群禁言');
    if ($('send-btn').disabled) return toast('请先核对会话密钥');
    if (!S.msgs.get(S.active)?.includes(m) || !canReference(m, group))
      return toast('新成员无法查看这条历史消息，不能引用');
    updateDraft({ quote:quoteFor(m), quoteId:m.id });
    $('send-text').focus();
  }));
  if (!m.bad) meta.append(messageAction('回应', 'react', () => openReactions(m)));
  const expires = m.ts + S.recallWindowMs;
  if (mine && S.recallWindowMs && expires > Date.now() + S.clockOffset) {
    const name = S.active;
    const control = messageAction('撤回', 'undo', () => recallMessage(name, m, control));
    control.dataset.recall = expires;
    meta.append(control);
    if (!recallTimer) recallTimer = setTimeout(expireControls, 1000);
  }
  const reactions = document.createElement('div');
  reactions.className = 'reactions';
  li.append(b, reactions, meta);
  if (m.reactions) drawReactions(li, m);
  ol.append(li);
  if (follow) timeline.end();
  else if (scroll) timeline.refresh();
}

const transfers = fileTransfers({ token:() => S.token, expired:() => logout(true), toast, documents });
const maxFileSize = () => attachmentLimit(S.config);
const urls = new Map();
const attachmentDownloads = new Map();
let viewingImage;
function setImageZoom(actual) {
  const view = $('image-view');
  view.classList.toggle('actual', actual);
  view.tabIndex = actual ? 0 : -1;
  view.scrollTo(0, 0);
  $('image-zoom').textContent = actual ? '适应屏幕' : '实际像素';
}
function closeImage() {
  viewingImage = undefined;
  setImageZoom(false);
  $('image-dialog').close();
  $('image-full').removeAttribute('src');
  $('image-name').textContent = '';
}
function releaseMedia(root, id) {
  if (id === undefined || id === viewingImage) closeImage();
  transfers.clear(id);
  if (id === undefined) {
    for (const controller of attachmentDownloads.values()) controller.abort();
  } else attachmentDownloads.get(id)?.abort();
  for (const player of root.querySelectorAll('audio')) {
    player.pause(); player.removeAttribute('src'); player.load();
  }
  if (urls.has(id)) {
    URL.revokeObjectURL(urls.get(id));
    urls.delete(id);
  }
}
function clearUrls() {
  releaseMedia($('messages'));
  for (const url of urls.values()) URL.revokeObjectURL(url);
  urls.clear();
}
function pauseVoices(except) {
  for (const player of document.querySelectorAll('#messages audio, #voice-preview')) {
    if (player !== except && !player.paused) player.pause();
  }
}
function onVoicePlay({ currentTarget:player }) {
  if (!player.paused && player.isConnected) pauseVoices(player);
}
function playbackSpeeds(player) {
  const speeds = document.createElement('div');
  speeds.className = 'voice-speeds';
  speeds.setAttribute('role', 'group');
  speeds.setAttribute('aria-label', '语音播放速度');
  for (const rate of [1, 1.5, 2]) {
    const option = button(rate + ' 倍', () => { player.playbackRate = rate; });
    option.addEventListener('keydown', event => {
      if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      let target;
      switch (event.key) {
        case 'ArrowLeft': target = option.previousElementSibling || speeds.lastElementChild; break;
        case 'ArrowRight': target = option.nextElementSibling || speeds.firstElementChild; break;
        case 'Home': target = speeds.firstElementChild; break;
        case 'End': target = speeds.lastElementChild; break;
        default: return;
      }
      event.preventDefault();
      target.focus();
      target.click();
    });
    const sync = () => option.setAttribute('aria-pressed', String(player.playbackRate === rate));
    player.addEventListener('ratechange', sync);
    sync();
    speeds.append(option);
  }
  return speeds;
}
function addAttachment(b, m) {
  const a = m.attachment;
  if (a.v === 2) return transfers.add(b, m);
  const kind = attachmentKind(a.type);
  const preview = kind === 'image', audio = kind === 'voice';
  const label = (preview ? '查看图片 · ' : audio ? '解密收听 · ' : '下载 · ') + a.name;
  const btn = button(label, async () => {
    const pending = attachmentDownloads.get(m.id);
    if (pending) return pending.abort();
    const token = S.token;
    const controller = new AbortController();
    const { signal } = controller;
    attachmentDownloads.set(m.id, controller);
    btn.textContent = '取消下载 · ' + a.name;
    // Bound both the response wait and body read, but not local decryption.
    const timer = setTimeout(() => {
      if (attachmentDownloads.get(m.id) !== controller) return;
      controller.abort();
      if (current(token) && b.isConnected) toast('附件下载超时，请重试');
    }, 120000);
    // Restore synchronously so a retry needn't wait for decryption to settle.
    function reset() {
      clearTimeout(timer);
      attachmentDownloads.delete(m.id);
      btn.textContent = label;
    }
    signal.addEventListener('abort', reset, { once:true });
    try {
      const r = await fetch('/api/files?message=' + m.id, {
        headers: { Authorization: 'Bearer ' + token }, cache:'no-store', signal,
      });
      if (signal.aborted) return;
      if (!r.ok) throw new Error();
      const bytes = await r.arrayBuffer();
      clearTimeout(timer);
      if (signal.aborted) return;
      const data = await Q.openBytes(a, bytes, fileContext(m.from,m.clientId));
      if (signal.aborted || !current(token) || !b.isConnected) return;
      const blob = new Blob([data], { type: preview || audio ? a.type : 'application/octet-stream' });
      const url = URL.createObjectURL(blob);
      urls.set(m.id, url);
      if (preview) {
        const img = document.createElement('img');
        img.alt = a.name; img.src = url;
        const follow = timeline.atEnd();
        img.onload = () => { if (follow && b.isConnected && $('jump-latest').hidden && !searching()) timeline.end(); };
        const open = button('', () => {
          if (!current(token) || !b.isConnected || urls.get(m.id) !== url) return;
          viewingImage = m.id;
          setImageZoom(false);
          $('image-name').textContent = a.name;
          $('image-full').src = url;
          $('image-dialog').showModal();
        });
        open.className = 'image-open';
        open.setAttribute('aria-label', '查看大图 · ' + a.name);
        open.append(img);
        b.insertBefore(open, btn);
      } else if (audio) {
        const player = document.createElement('audio');
        player.setAttribute('aria-label', a.name);
        player.controls = true;
        player.src = url;
        player.onerror = () => { if (player.isConnected) toast('当前浏览器无法播放，请保存后收听'); };
        player.onplay = onVoicePlay;
        btn.before(player, playbackSpeeds(player));
      }
      const save = () => {
        if (documents) return saveDocument(blob, a.name, () => current(token) && b.isConnected && !m.recalled);
        const link = document.createElement('a');
        link.download = a.name; link.href = url; link.click();
      };
      attachmentDownloads.delete(m.id);
      btn.onclick = save; btn.textContent = '保存 · ' + a.name;
      if (!preview && !audio) save();
    } catch {
      if (signal.aborted) return;
      reset();
      if (current(token) && b.isConnected) toast('附件不可用或未通过解密校验');
    }
  });
  b.append(btn);
}

function attachFile(file) {
  const limit = maxFileSize();
  if (file.size > limit) return toast('附件最大 ' + limit / 1048576 + ' MiB');
  updateDraft({ file });
}

function dragFile(event) {
  const data = event.dataTransfer;
  // During dragover the file list is protected. Cancel file navigation page-wide.
  if (event.defaultPrevented || !data?.types.includes('Files')) return;
  event.preventDefault();
  const allowed = S.active && !$('attach').disabled && $('send-form').contains(event.target);
  if (event.type === 'dragover') {
    data.dropEffect = allowed ? 'copy' : 'none';
    return;
  }
  if (!allowed) return;
  if (S.drafts.get(S.active)?.file) return toast('已有附件，请先移除再拖入');
  const items = Array.from(data.items).filter(item => item.kind === 'file');
  if (items.length !== 1 || data.files.length !== 1 || items[0].webkitGetAsEntry?.()?.isDirectory)
    return toast('请只拖入一个文件，不支持文件夹');
  attachFile(data.files[0]);
}

function pasteImage(event) {
  if (!S.active || $('attach').disabled || event.defaultPrevented) return;
  const data = event.clipboardData;
  if (!data || data.types.includes('text/plain') || data.files.length !== 1) return;
  const file = data.files[0];
  if (!file.size || !/^image\/(png|jpeg|webp)$/.test(file.type)) return;
  event.preventDefault();
  if (S.drafts.get(S.active)?.file) return toast('已有附件，请先移除再粘贴');
  attachFile(file);
}

function updateDraft(patch) {
  if (!S.active) return;
  const hadDraft = S.drafts.has(S.active);
  const draft = { stamp:draftBinding(S.active), ...S.drafts.get(S.active), ...patch };
  if (!draft.text) delete draft.status;
  if (draft.file || draft.text || draft.quote) S.drafts.set(S.active,draft);
  else S.drafts.delete(S.active);
  if ('text' in patch && draft.stamp === draftBinding(S.active)) draftStore.save(S.active, draft.text);
  renderDraft();
  if (hadDraft !== S.drafts.has(S.active)) contactList.draw();
}
function renderDraft() {
  const d = S.drafts.get(S.active) || {};
  $('draft-state').textContent = d.status || '';
  $('voice').disabled = $('attach').disabled || !!d.file;
  if ($('send-text').value !== (d.text || '')) $('send-text').value = d.text || '';
  autoGrow();
  $('draft').classList.toggle('hidden', !d.quote && !d.file);
  const combined = !!(d.quote && d.file);
  $('remove-quote').hidden = $('remove-file').hidden = !combined;
  $('clear-draft').textContent = combined ? '全部取消' : '取消';
  const largeSize = d.file?.size > regularLimit ? fileSize(d.file.size) : '';
  $('draft-size').textContent = d.file && !largeSize ? fileSize(d.file.size) : '';
  $('draft-summary').textContent = [d.quote, largeSize, d.file?.name].filter(Boolean).join(' · ');
  renderRecoveredReplies();
}
// The browser may have closed between receiving an upload ACK and binding
// the encrypted file to a message. Never resume a restored job automatically.
const supportsCheckpoints = config => config.uploadCheckpoints === true && config.chunkSize === uploadChunkSize;
function startUploads() {
  uploadStore = localUploads({
    user:S.me, identity:{ privateKey:S.priv, pubJwk:S.myPub }, warn:toast,
    expired(id) {
      for (const jobs of S.queue.values()) {
        const job = jobs.find(item => item.id === id);
        if (!job) continue;
        job.saved = false;
        if (job.paused === 'restored') {
          abandon(job);
          toast('本机续传任务已过期，请重新选择附件');
        } else {
          if (S.active === job.name) renderQueue();
          if (job.paused && $('resume-dialog').open) drawResumePicker(pausedThreads());
        }
      }
    },
  });
}

function resetUploadStore() {
  uploadStore?.close();
  startUploads();
  for (const queue of S.queue.values()) {
    for (const job of queue) {
      job.saved = false;
      if (job.paused === 'restored') abandon(job);
    }
  }
  renderQueue();
  if ($('resume-dialog').open) drawResumePicker(pausedThreads());
}

async function toggleUploads() {
  const store = uploadStore, control = $('upload-toggle');
  control.disabled = true;
  try {
    if (store.enabled() || store.pendingClear()) {
      if (store.enabled() && !confirm('清除本机已保存的续传任务并停用保存？正在发送的附件仍会继续。')) return;
      await store.clear();
      if (store === uploadStore) resetUploadStore();
    } else {
      if (!confirm('加密保存最多两份分片上传任务？文件和说明会占用本机空间，退出后仍可在一小时内恢复。共用设备请勿开启。')) return;
      await store.enable();
    }
  } catch {
    if (store === uploadStore) {
      if (store.pendingClear()) {
        resetUploadStore();
        toast('已停用续传保存，部分副本未清除，请重试');
      } else toast('无法更改续传设置，请检查本机存储空间');
    }
  } finally {
    control.disabled = false;
    if (S.me) storageButtons();
  }
}

function matchesDestination(job) {
  const group = S.groups.get(job.name);
  if (job.from !== S.me || job.version !== group?.version || (isGroup(job.name) && (!group || group.invalid)))
    return false;
  try { return JSON.stringify(job.keys) === JSON.stringify(checkedKeys(peers(job.name))); }
  catch { return false; }
}
function attachmentFor(job) {
  return { ...job.prepared.keys, id:job.uploadId, name:job.file.name, type:job.file.type };
}
async function recoverUploads(token) {
  const store = uploadStore;
  let invalid = 0, missingQuote = false;
  try {
    await store.restore(job => {
      if (!current(token) || store !== uploadStore) return false;
      if (S.queue.get(job.name)?.some(pending => pending.id === job.id)) return false;
      if (S.msgs.get(job.name)?.some(m => m.from === S.me && m.clientId === job.id)) return false;
      if (!matchesDestination(job)) {
        cancelUnboundUpload(job.uploadId, token);
        invalid++;
        return false;
      }
      if (job.quote || job.quoteId) {
        // Initial sync has finished, including recalls and retention sweeps
        // that happened while the sender was offline.
        if (!validQuote(job.name, job)) {
          cancelUnboundUpload(job.uploadId, token);
          missingQuote = true;
          return false;
        }
      }
      const queue = S.queue.get(job.name) || [];
      if (job.body) job.attachment = attachmentFor(job);
      Object.assign(job, { paused:'restored', saved:true, token });
      queue.push(job);
      S.queue.set(job.name, queue);
      renderContacts();
      if (S.active === job.name) renderQueue();
      return true;
    });
    if (!current(token) || store !== uploadStore) return;
    if (invalid) toast('收件人密钥或群资料已变化，相关续传任务已移除');
    else if (missingQuote) toast('原引用已失效，相关续传任务已移除');
  } catch {
    if (current(token) && store === uploadStore) toast(store.pendingClear()
      ? '续传副本未清除，请在本机存储中重试' : '本机续传记录暂时无法读取');
  } finally {
    if (current(token) && store === uploadStore && $('storage-dialog').open) storageButtons();
  }
}

// A manual pause stops only this request. The next POST reconciles even
// a completed PUT whose acknowledgement was lost while aborting.
function canPause(job) {
  return !job.paused && !job.body && !!job.uploadId && job.percent < 100 &&
    !!(job.uploadAbort || job.retryOnline);
}
function pauseUpload(job) {
  if (!canPause(job) || !current(job.token) || !S.queue.get(job.name)?.includes(job)) return;
  job.paused = 'manual';
  clearTimeout(job.retryTimer);
  job.retryOnline = false;
  job.error = '';
  job.uploadAbort?.abort();
  renderQueue();
  renderContacts();
}
function resumeUpload(job) {
  if (!job.paused || job.busy || !current(job.token) || !S.queue.get(job.name)?.includes(job)) return;
  if (!matchesDestination(job) || (job.paused === 'restored' && !uploadStore.owns(job.id))) {
    abandon(job);
    return toast('任务已过期或收件人已变化，请重新选择附件');
  }
  if (job.paused === 'restored') {
    if (!supportsCheckpoints(S.config) || job.file.size > maxFileSize())
      return toast('当前服务不支持此附件的续传，请稍后再试');
    const info = ['继续向「' + title(job.name) + '」发送以下附件？', job.file.name + ' · ' + fileSize(job.file.size)];
    if (job.text) info.push('说明：' + job.text.slice(0, 240));
    if (job.quote) info.push('引用：' + job.quote);
    const confirmed = confirm(info.join('\n'));
    // A native dialog can block expiry timers even if the user cancels.
    uploadStore.expireDue();
    if (!confirmed || !S.queue.get(job.name)?.includes(job)) return;
    if (!uploadStore.owns(job.id) || !matchesDestination(job)) return toast('任务已失效');
  }
  job.paused = false;
  job.retries = 0;
  renderContacts();
  transmit(job);
}

async function checkpointUpload(job) {
  if (!job.saved || !current(job.token)) return;
  const store = uploadStore;
  try { if (await store.checkpoint(job)) return; }
  catch { /* Don't leave a stale envelope on disk if a newer one failed to save. */ }
  if (current(job.token) && store === uploadStore && job.saved) {
    job.saved = false;
    await store.forget(job.id);
    if (current(job.token)) toast('保存进度失败，本次仅在当前页面续传');
  }
}

function clearPending(name,id) {
  const queue = S.queue.get(name);
  if (!queue) return;
  const pending = queue.find(job => job.id === id);
  if (!pending) return;
  clearTimeout(pending.retryTimer);
  uploadStore?.forget(id);
  S.queue.set(name, queue.filter(job => job.id !== id));
  if (S.active === name) renderQueue();
  renderContacts();
}
function cancelStaleUpload(job) {
  abandon(job);
  keepUnsentDraft(job);
  toast('收件人或群资料已变化，原上传任务已取消');
}
function abandon(job) {
  job.uploadAbort?.abort();
  clearPending(job.name, job.id);
  cancelUnboundUpload(job.uploadId, job.token);
}
function cancelUnboundUpload(id, token) {
  if (id && current(token)) {
    api('DELETE', '/api/files/upload?id=' + id, null, AbortSignal.timeout(10000))
      .catch(() => {}); // Busy, already bound or offline. Unbound files expire automatically.
  }
}
function fileInfo(node, job, detail) {
  node.classList.add('saved-file');
  const name = document.createElement('strong'), status = document.createElement('small');
  name.textContent = job.file.name;
  name.dir = 'auto';
  status.textContent = detail;
  node.title = job.file.name + ' · ' + detail;
  node.replaceChildren(name, status);
  return status;
}
const transferMeters = new WeakMap();
const savedStatus = job => job.saved ? ' · 已存续传副本' : '';
const resumeScope = job => job.saved ? '已保存' : '仅本页';
const uploadStatus = job => '上传 ' + job.percent + '%' + savedStatus(job);
function fileError(job) {
  if (!job.retryOnline) return job.error;
  if (!navigator.onLine) return '离线 · 联网后重试';
  if (S.syncBeforeRetry) return '同步后自动重试';
  return '等待自动重试 ' + job.retries + '/' + retryLimit;
}
function renderQueue() {
  const el = $('queue');
  el.replaceChildren();
  const group = S.groups.get(S.active);
  const blocked = !!group?.invalid || !!group?.muted?.includes(S.me);
  for (const job of S.queue.get(S.active) || []) {
    const line = document.createElement('div'); line.className = 'pending';
    const info = document.createElement('span');
    transferMeters.delete(job);
    if (job.paused) {
      line.classList.add('paused-upload');
      const local = job.paused === 'manual';
      fileInfo(info, job, local ? '已暂停 ' + job.percent + '% · ' + resumeScope(job) :
        '待确认续传 · ' + fileSize(job.file.size));
      const until = job.saved && uploadStore.expiresAt(job.id);
      if (until) {
        const expiry = copyExpiry(until);
        info.title += ' · ' + expiry.textContent;
        info.append(expiry);
      }
      const resume = button(local ? '继续' : '续传', () => resumeUpload(job));
      resume.disabled = job.busy || blocked;
      line.append(info, resume, button('放弃', () => abandon(job)));
      el.append(line);
      continue;
    }
    const stage = job.uploadAbort ? (job.percent == null ? '正在加密' : uploadStatus(job)) : '发送中' + savedStatus(job);
    const interrupted = job.error && canPause(job);
    const status = job.file && fileInfo(info, job, job.error ? fileError(job) + (interrupted ? '' : savedStatus(job)) : stage);
    if (interrupted) {
      const recovery = document.createElement('small');
      recovery.textContent = '可续传 · ' + resumeScope(job);
      info.append(recovery);
      info.title += ' · ' + recovery.textContent;
    }
    if (!job.file) info.textContent = (job.error || stage) + ' · ' + (job.reaction ? '表情回应' : job.text);
    line.append(info);
    if (job.percent != null && job.percent < 100) {
      const meter = document.createElement('progress');
      meter.max = 100; meter.value = job.percent;
      meter.setAttribute('aria-label', '附件上传进度');
      info.append(meter);
      if (job.uploadAbort && canPause(job)) transferMeters.set(job, { status, meter });
    }
    if (canPause(job)) line.append(button('暂停', () => pauseUpload(job)));
    if (job.error) {
      info.classList.add('failed');
      const retry = button('重试', () => { job.retries = 0; transmit(job); });
      retry.disabled = blocked;
      line.append(retry, button('放弃', () => abandon(job)));
    } else if (job.uploadAbort) line.append(button('取消上传', () => abandon(job)));
    el.append(line);
  }
}
async function upload(job) {
  const ctrl = job.uploadAbort = new AbortController();
  let timer;
  function refresh() {
    if (current(job.token) && S.active === job.name) renderQueue();
  }
  function progress(id, done, size) {
    job.uploadId = id;
    job.percent = Math.floor(done * 100 / size);
    // Keep the pause and cancel buttons mounted between chunks, including
    // during a tap or keyboard interaction on a fast connection.
    const row = transferMeters.get(job);
    if (row?.meter.isConnected && job.percent < 100) {
      row.meter.value = job.percent;
      row.status.textContent = uploadStatus(job);
      row.status.parentNode.title = job.file.name + ' · ' + row.status.textContent;
      return;
    }
    refresh();
  }
  async function request(method, path, body) {
    ctrl.signal.throwIfAborted();
    checkDestination(job);
    timer = setTimeout(() => ctrl.abort(new DOMException('附件上传超时', 'TimeoutError')), 120000);
    try { return await api(method, path, body, ctrl.signal); }
    finally { clearTimeout(timer); }
  }
  refresh();
  try {
    const store = uploadStore;
    if (!job.prepared && store.enabled() && supportsCheckpoints(S.config) && job.file.size + 16 > uploadChunkSize) {
      job.prepared = await prepareFile({ file:job.file, from:job.from, clientId:job.id, signal:ctrl.signal });
      checkDestination(job);
      try { job.saved = await store.save(job, ctrl.signal); }
      catch { job.saved = false; }
      ctrl.signal.throwIfAborted();
      if (!job.saved) toast('续传副本未保存，本次仅在当前页面续传。请检查存储空间和待发数量');
      refresh();
    }
    if (job.prepared) {
      await uploadChunks({ clientId:job.id, ct:job.prepared.blob, fileVersion:job.prepared.keys.v,
        expectedChunkSize:uploadChunkSize, request, progress:async (id, done, size) => {
          const changed = job.uploadId !== id;
          progress(id, done, size);
          if (changed) await checkpointUpload(job);
        } });
      ctrl.signal.throwIfAborted();
      return attachmentFor(job);
    }
    if (job.file.size > regularLimit) {
      job.parts ??= {};
      return await uploadParts({ file:job.file, from:job.from, clientId:job.id, state:job.parts,
        signal:ctrl.signal, request, progress });
    }
    job.sealed ??= await Q.sealBytes(await job.file.arrayBuffer(), fileContext(job.from, job.id));
    const { ct, ...meta } = job.sealed;
    let id;
    if (S.config.chunkSize && ct.byteLength > S.config.chunkSize) {
      id = await uploadChunks({ clientId:job.id, ct, expectedChunkSize:S.config.chunkSize, request, progress });
    } else {
      job.percent = 0;
      refresh();
      ({ id } = await request('POST', '/api/files', ct));
    }
    ctrl.signal.throwIfAborted();
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) throw new Error('未收到附件确认');
    job.percent = 100;
    return { ...meta, id, name:job.file.name, type:job.file.type };
  } finally {
    clearTimeout(timer);
    job.uploadAbort = null;
    refresh();
  }
}
function onSend(ev) {
  ev.preventDefault();
  const name = S.active;
  const draft = S.drafts.get(name) || {};
  const text = $('send-text').value.trimEnd();
  if (!name || $('send-btn').disabled || (!text.trim() && !draft.file)) return;
  if (draft.quote && !validQuote(name, draft)) {
    updateDraft({ quote:'', quoteId:null });
    return toast('原引用已失效，请核对后再发送');
  }
  if (draft.stamp && draft.stamp !== draftBinding(name) &&
      !confirm('输入草稿后群资料或联系人密钥已变化。确认要发送给当前会话吗？')) return;
  enqueue(name, { ...draft, text });
}
function enqueue(name, content) {
  const group = S.groups.get(name);
  const queue = S.queue.get(name) || [];
  if (queue.length >= 8) return toast('请先处理待发送消息');
  // Reserve space for cancelled captions and replies, not plain messages.
  if (canRecoverText(content)) {
    const recovered = S.recoveredReplies.get(name)?.length || 0;
    const pending = queue.filter(canRecoverText).length;
    if (recovered + pending >= 8) return toast('请先处理待取回的文字');
  }
  const job = { ...content, name, token:S.token, from:S.me, id:crypto.randomUUID(),
    version:group?.version, keys:checkedKeys(peers(name)) };
  queue.push(job); S.queue.set(name,queue);
  if (!job.reaction) {
    draftStore.forget(name);
    if (searching()) messageSearch.close();
    timeline.end();
    S.drafts.delete(name); renderDraft();
    $('send-text').focus();
  }
  renderContacts(); transmit(job);
}
function checkDestination({ token, name, version, keys, file }) {
  check(token);
  // Files can still prepare resumable uploads offline. Connectivity can
  // change before the offline event, including while encrypting a reply.
  if (!file && !navigator.onLine) {
    if (!S.syncBeforeRetry) deferRetries();
    throw Object.assign(new Error('离线 · 联网后重试'), { code:'WAIT_SYNC' });
  }
  if (S.syncBeforeRetry && navigator.onLine)
    throw Object.assign(new Error('正在同步，稍后发送'), { code:'WAIT_SYNC' });
  const group = S.groups.get(name);
  if (group?.muted?.includes(S.me)) throw new Error('你已被本群禁言');
  if (group?.invalid || version !== group?.version || JSON.stringify(keys) !== JSON.stringify(checkedKeys(peers(name))))
    throw new Error('会话已变更，请重新发送');
  return group;
}
async function transmit(job, refreshUpload = true) {
  if (job.busy || job.paused || !current(job.token) || !S.queue.get(job.name)?.includes(job)) return;
  clearTimeout(job.retryTimer);
  job.retryOnline = false; job.busy = true; job.error = ''; renderQueue();
  const { name, from, text, token, id, keys, version } = job;
  try {
    const group = checkDestination(job);
    let body = job.body;
    if (!body) {
      if (job.file && !job.attachment) job.attachment = await upload(job);
      checkDestination(job);
      if (job.quote) job.replyTo = replyReference(S.msgs.get(name), job);
      const details = { quote:job.quote, replyTo:job.replyTo, attachment:job.attachment, reaction:job.reaction };
      const base = { clientId:id, keys, file:job.attachment?.id };
      if (group) {
        const meta = { group:name, version, from, clientId:id };
        body = { ...base, ...meta, ...await Q.sealGroup(meta,group.members,getBase,{ ...details, t:text }) };
      } else {
        body = { ...base, to:name, ...await Q.encryptMessage(await getBase(name),from,name,text,{ ...details, cid:id }) };
      }
      // Upload checkpoints need the exact envelope before the first POST.
      if (job.file) job.body = body;
    }
    if (!S.queue.get(name)?.includes(job)) return;
    if (job.saved) await checkpointUpload(job);
    if (!S.queue.get(name)?.includes(job)) return;
    checkDestination(job);
    // Only a text envelope handed to the network has uncertain delivery.
    job.body = body;
    const result = await api('POST','/api/messages',job.body,AbortSignal.timeout(30000));
    if (!current(token) || (group && (!S.groups.has(name) ||
        S.groups.get(name).joined?.[from] > version))) return;
    if (!Number.isSafeInteger(result.id)) throw new Error('未收到发送确认');
    remember(name, { ...result, from, text, version, recipients:group?.members, quote:job.quote, replyTo:job.replyTo,
      attachment:job.attachment, reaction:job.reaction, clientId:id });
    clearPending(name,id);
  } catch (e) {
    if (job.paused || !current(token) || !S.queue.get(name)?.includes(job)) return;
    if (current(token) && e.code === 'MESSAGE_RECALLED') {
      clearPending(name, id);
      pollLoop();
      return;
    }
    if (current(token) && refreshUpload && job.file && job.body && e.code === 'UPLOAD_EXPIRED') {
      // Only rebuild after the server checked clientId and rejected the expired upload.
      job.body = job.attachment = undefined;
      job.busy = false;
      return await transmit(job, false);
    }
    const chunkRetry = ['UPLOAD_BUSY','UPLOAD_OFFSET','UPLOAD_EXPIRED'].includes(e.code) && !job.body;
    const transient = chunkRetry || e instanceof TypeError || e.name === 'TimeoutError' ||
      [408, 500, 502, 503, 504].includes(e.status);
    job.retries ??= 0;
    job.retryOnline = e.code === 'WAIT_SYNC' || (transient && job.retries < retryLimit);
    if (job.retryOnline && !S.syncBeforeRetry && navigator.onLine && S.queue.get(name)?.includes(job)) {
      const delay = 1000 * 2 ** job.retries++;
      job.retryTimer = setTimeout(() => transmit(job), delay);
    }
    job.error = job.file && transient ? '发送中断，请手动重试' : e.message || '发送失败';
    if (current(token) && (e.code === 'GROUP_MUTED' || (e.status === 409 && !chunkRetry))) pollLoop();
  } finally {
    job.busy = false;
    if (current(token) && S.active === name) renderQueue();
  }
}

let editing, memberControls;
function closeRolledBackEditor(name) {
  if (editing?.group !== name || !$('group-dialog').open) return;
  $('group-dialog').close();
  toast('群资料版本异常，已关闭旧的群成员窗口');
}

// Recheck after encryption: a newer roster can arrive while sealing a change.
// An owner can still repair an undecryptable profile at the current version.
function checkGroupEdit(g) {
  if (!g) return;
  const latest = S.groups.get(g.group);
  if (!latest || latest.rolledBack || latest.version !== g.version || g.version < S.groupVersions[g.group])
    throw new Error('群资料已变化，请重新打开群成员窗口');
}

async function setGroupMute(group, member, muted) {
  const token = S.token;
  if (!confirm((muted ? '立即禁言 ' : '立即解除禁言 ') + member + '？此操作无需保存群资料。')) return;
  $('group-error').textContent = '';
  try {
    checkGroupEdit(group);
    await api('PUT', '/api/groups/mute', {
      group:group.group, version:group.version, moderationVersion:group.moderationVersion || 0, member, muted,
    }, AbortSignal.timeout(15000));
  } catch (error) {
    if (current(token) && editing?.group === group.group) $('group-error').textContent = error.message;
  }
  if (current(token)) pollLoop();
}
let sendingInvite = false;
async function inviteMember(name) {
  const g = editing, token = S.token;
  if (sendingInvite || !g || g.from !== S.me || g.invalid) return;
  if ($('group-title').value.trim() !== g.title ||
      JSON.stringify(memberControls.members()) !== JSON.stringify(g.members) ||
      JSON.stringify(memberControls.admins()) !== JSON.stringify(g.admins || [])) {
    $('group-error').textContent = '请先保存或取消当前群资料改动，再邀请成员。';
    return;
  }
  if (!confirm('邀请 ' + name + ' 加入「' + g.title + '」？对方可查看群名，接受后才能加入。')) return;
  sendingInvite = true;
  $('group-error').textContent = '正在发送加密邀请…';
  try {
    const keys = checkedKeys([...g.members, name]);
    const proposal = await createInvitation(g, name, getBase, keys);
    check(token);
    checkGroupEdit(g);
    await api('POST', '/api/groups/invites', proposal, AbortSignal.timeout(15000));
    if (!current(token)) return;
    if (editing === g) $('group-error').textContent = '已邀请 ' + name + '，可在会话列表的「群邀请」中撤回。';
  } catch (err) {
    if (current(token) && editing === g) $('group-error').textContent = err.message;
  } finally {
    sendingInvite = false;
    if (current(token)) pollLoop();
  }
}
function updateMemberList() {
  const query = $('member-search').value.trim();
  const selectedOnly = $('selected-only').getAttribute('aria-pressed') === 'true';
  const leadersOnly = $('leaders-only').getAttribute('aria-pressed') === 'true';
  const mutedOnly = $('muted-only').getAttribute('aria-pressed') === 'true';
  const { visible, checked, added, removed } = memberControls.filter(query, selectedOnly, mutedOnly, leadersOnly);
  const summary = [$('selected-only').hidden ? `共 ${checked} 人` : `已选 ${checked}/24 人`];
  if (added) summary.push(`待添加 ${added} 人`);
  if (removed) summary.push(`待移除 ${removed} 人`);
  $('member-count').textContent = summary.join(' · ');
  const empty = leadersOnly ? '没有符合条件的群主或管理员' :
    mutedOnly ? (query || selectedOnly ? '没有符合条件的已禁言成员' : '暂无已禁言成员') :
    selectedOnly ? '已选成员中没有匹配的账号' : '未找到匹配的账号';
  $('member-results').textContent = !query && !mutedOnly && !leadersOnly ? '' : visible ? `找到 ${visible} 个账号` : empty;
}
function groupDialog(g) {
  if (g?.rolledBack) return;
  editing = g;
  const editable = !g || g.from === S.me;
  $('group-heading').textContent = g ? '群成员' : '创建加密群聊';
  $('group-title').value = g?.title || '';
  $('member-search').value = '';
  $('selected-only').hidden = !editable;
  $('selected-only').setAttribute('aria-pressed', 'false');
  $('group-title').disabled = !editable;
  $('group-error').textContent = '';
  $('group-save').hidden = !editable;
  $('group-leave').hidden = editable || !S.config.groupLeave;
  const enabled = !!S.config.groupModeration;
  $('leaders-only').hidden = !enabled || !!g?.invalid;
  $('leaders-only').setAttribute('aria-pressed', 'false');
  $('muted-only').hidden = !enabled || !g || g.invalid || !(editable || g.admins?.includes(S.me));
  $('muted-only').setAttribute('aria-pressed', 'false');
  $('group-policy').textContent = enabled && editable ?
    '管理员可以禁言普通成员。任免需保存，禁言和解禁立即生效。' :
    enabled && g?.admins?.includes(S.me) && !g.invalid ? '你是管理员，可立即禁言或解禁普通成员。' : '';
  if (g?.invalid && editable) $('group-policy').textContent = '群资料无法验证，请重新确认群名、成员及管理员。';
  const invite = S.config.groupInvites && g && !g.invalid && editable;
  $('group-invite-tip').hidden = !invite;
  memberControls = groupMembers({ list:$('members'), group:g, names:S.users.keys(), me:S.me,
    enabled, onMute:setGroupMute, onInvite:invite ? inviteMember : null });
  if (invite) memberControls.invitations(inbox.outgoing(g.group));
  updateMemberList();
  $('group-dialog').showModal();
}
async function leaveGroup() {
  const g = editing, token = S.token;
  if (!g || g.from === S.me || !confirm('退出本群？将失去本群消息和附件访问权限。重新加入后只能查看新消息。')) return;
  $('group-leave').disabled = true;
  try {
    const members = g.members.filter(name => name !== S.me);
    const meta = { group:g.group, version:g.version + 1, from:S.me, members };
    const keys = checkedKeys(members);
    const sealed = await Q.sealGroup(meta, members, getBase, { action:'leave' });
    check(token);
    checkGroupEdit(g);
    await api('POST', '/api/groups/leave', { ...meta, ...sealed, keys }, AbortSignal.timeout(15000));
    if (!current(token)) return;
    S.recoveredReplies.delete(g.group);
    if (editing === g) $('group-dialog').close();
    if (S.active === g.group) closeConv();
    pollLoop();
  } catch (err) {
    if (current(token) && editing === g) {
      $('group-error').textContent = err.message;
      pollLoop();
    }
  } finally { $('group-leave').disabled = false; }
}
function confirmGroupChanges(group, members, admins) {
  const removed = group ? group.members.filter(account => !members.includes(account)) : [];
  const previous = group?.invalid ? [] : group?.admins || [];
  const granted = admins?.filter(account => !previous.includes(account)) || [];
  const revoked = admins ? previous.filter(account => !admins.includes(account)) : [];
  if (!removed.length && !granted.length && !revoked.length) return true;

  const changes = [];
  if (removed.length) changes.push(`将移除 ${removed.length} 人：${removed.join('、')}`);
  const added = group ? members.filter(account => !group.members.includes(account)) : [];
  if (added.length) changes.push(`将添加 ${added.length} 人：${added.join('、')}`);
  if (granted.length) changes.push(`将授予管理员权限：${granted.join('、')}`);
  if (revoked.length) changes.push(`将撤销管理员权限：${revoked.join('、')}`);
  if (removed.length) changes.push('移除后成员不能再从服务器读取群消息和附件，已保存的副本仍会保留。');
  return confirm(changes.join('\n') + '\n确认保存？');
}
async function saveGroup(event) {
  event.preventDefault();
  if (!$('group-dialog').open || (editing && editing.from !== S.me)) return;
  const token = S.token, original = editing;
  const members = memberControls.members();
  const admins = S.config.groupModeration ? memberControls.admins() : undefined;
  const name = $('group-title').value.trim();
  const group = editing?.group || 'g:' + crypto.randomUUID();
  const meta = { from:S.me, group, members, version:(editing?.version || 0)+1 };
  $('group-save').disabled = true;
  try {
    if (!name || members.length < 2 || members.length > 24) throw new Error('请输入群名并选择 2–24 位成员');
    const keys = checkedKeys(members);
    if (!confirmGroupChanges(editing, members, admins)) return;
    const sealed = await Q.sealGroup(meta,members,getBase,{ title:name, admins });
    check(token);
    checkGroupEdit(original);
    await api('PUT','/api/groups',{ ...meta, ...sealed, keys, admins }, AbortSignal.timeout(15000));
    check(token);
    if (editing !== original) return pollLoop();
    $('group-dialog').close();
    if (S.groups.get(group)?.version === meta.version) openConv(group);
    else { S.nextGroup = group; pollLoop(); }
  } catch (e) {
    if (current(token) && editing === original) $('group-error').textContent = e.message;
  } finally { $('group-save').disabled = false; }
}
let verification;
function stillCurrent(v) {
  return v && verification === v && current(v.token) && S.active === v.peer &&
    S.users.get(v.peer)?.fp === v.fp && $('verify-dialog').open;
}
function closeVerification() {
  verification = null;
  $('verify-dialog').close();
  $('verify-code').width = 0;
  $('verify-title').textContent = $('verify-status').textContent = '';
  $('verify-accept').classList.add('hidden');
}
function openVerification() {
  const peer = S.active;
  const user = S.users.get(peer);
  if (!user || peer === S.me) return;
  verification = { peer, fp:user.fp, token:S.token, attempt:0, matched:false };
  $('verify-title').textContent = '与 ' + peer + ' 核验身份';
  drawCode($('verify-code'), identityCode(S.me, S.myFp, peer, user.fp));
  $('verify-dialog').showModal();
}
async function scanVerification(event) {
  const v = verification;
  const file = event.target.files[0];
  event.target.value = '';
  if (!file || !stillCurrent(v)) return;
  const attempt = ++v.attempt;
  v.matched = false;
  $('verify-accept').classList.add('hidden');
  $('verify-status').textContent = '正在本机识别…';
  try {
    const code = await readCode(file);
    if (!stillCurrent(v) || attempt !== v.attempt) return;
    v.matched = code === identityCode(v.peer, v.fp, S.me, S.myFp);
    $('verify-status').textContent = v.matched ? '双方账号和指纹一致' :
      '核验不通过。请确认是对方展示的本次会话二维码，暂勿发送敏感信息。';
    if (v.matched && S.users.get(v.peer).keyChanged) $('verify-accept').classList.remove('hidden');
  } catch (err) {
    if (stillCurrent(v) && attempt === v.attempt)
      $('verify-status').textContent = err.name === 'Error' ? err.message : '图片无法读取，请重新选择';
  }
}
function acceptVerification() {
  if (!stillCurrent(verification) || !verification.matched) return;
  closeVerification();
  trustCurrentPeer();
}

function onTrust() {
  const u = S.users.get(S.active);
  if (!u || !confirm('已线下核对 ' + S.active + ' 的新指纹？\n' + u.fp)) return;
  trustCurrentPeer();
}
function trustCurrentPeer() {
  const peer = S.active;
  const u = S.users.get(peer);
  try { saveKnown([u], { verified:true }); }
  catch (err) { return toast(err.message + '，未保存指纹。请处理后重新核对。'); }
  u.keyChanged = false;
  for (const [thread, list] of S.msgs) {
    let updated = false;
    for (const m of list) {
      if (m.unverifiedKey && (thread === peer || m.from === peer)) {
        delete m.unverifiedKey;
        updated = true;
      }
    }
    if (updated && thread === S.active) renderMessages(timeline.position());
  }
  const needsResync = [...S.groups.values()].some(g => g.invalid && !g.rolledBack &&
    (g.from === peer || g.leaves?.some(e => e.from === peer)));
  renderConvHead(); renderContacts();
  if (needsResync) {
    S.revision = '';
    pollLoop();
  }
}

async function saveDocument(blob, name, valid, backup = false) {
  try {
    if (await documents.save(blob, name, valid) && valid())
      toast(backup ? '已保存，请点「验证备份」核对文件和口令。' : '文件已保存');
  } catch (error) {
    if (valid()) toast(error.message);
  }
}

function onExport() {
  let raw;
  try {
    const blob = backupEnvelope(JSON.parse(localStorage.getItem(LS_ID(S.me))));
    if (blob.username !== S.me || blob.pub.x !== S.myPub.x || blob.pub.y !== S.myPub.y)
      throw new Error();
    raw = JSON.stringify(blob);
  } catch { return toast('本机密钥缺失或已变更，无法导出当前身份'); }
  const blob = new Blob([raw], { type: 'application/json' });
  const token = S.token;
  if (documents) return saveDocument(blob, `qclb-key-${S.me}.json`, () => current(token), true);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = `qclb-key-${S.me}.json`;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast('已请求下载。保存后请点「验证备份」核对文件和口令。');
}

// ---------------- 启动 ----------------
async function init() {
  if (!globalThis.crypto?.subtle) {
    authMsg('当前环境不支持 WebCrypto（需要 HTTPS 或 localhost）');
    $('auth-submit').disabled = true;
    return;
  }
  inbox = initGroupInbox({ api, title, checkedKeys, getBase, account:() => ({ token:S.token, me:S.me }),
    now:() => Date.now() + S.clockOffset,
    invitationError({ group, version }) {
      // A former member may have no active groups to reconcile at login.
      try { readGroupVersions(LS_GROUP_VER(S.me)); }
      catch { return '无法读取本机群版本，请检查存储后重试'; }
      if (!Number.isSafeInteger(version) || version <= (S.groupVersions[group] || 0))
        return '邀请的群版本已过时，请联系群主重新邀请';
      return '';
    },
    onChange() {
      if (editing && $('group-dialog').open) memberControls?.invitations(inbox.outgoing(editing.group));
    },
    refresh(group) {
      if (group && S.groups.has(group)) openConv(group);
      else if (group) S.nextGroup = group;
      pollLoop();
    },
  });
  if (androidShell) reminders = androidAlerts({
    page:window, panel:$('alerts'), toggle:$('alerts-toggle'), status:$('alerts-state'),
    preferences:() => S.preferences, signedIn:() => !!(S.token && S.me),
    issue:() => api('POST', '/api/alerts', null, AbortSignal.timeout(15000)),
    revoke:ticket => fetch('/api/alerts', { method:'DELETE', headers:{ Authorization:'Bearer ' + ticket },
      signal:AbortSignal.timeout(10000), cache:'no-store' }).catch(() => {}),
  });
  closeBackup = initBackupCheck({
    session:() => ({ token:S.token, username:S.me, fp:S.myFp }),
    verified:fp => {
      const recorded = recordVerifiedBackup(S.me, fp);
      refreshBanners();
      return recorded;
    },
  });
  closeDevices = initDevices({ api, session:() => ({
    username:S.me, token:S.token, fp:S.myFp, known:S.known,
    identity:() => localStorage.getItem(LS_ID(S.me)),
  }) });
  $('tab-login').addEventListener('click', () => setMode('login'));
  $('tab-register').addEventListener('click', () => setMode('register'));
  $('auth-form').addEventListener('submit', onAuthSubmit);
  $('show-pass').onclick = () => revealPassword($('f-password').type === 'password');
  $('import-backup').onclick = () => $('f-import').click();
  $('auth-submit').disabled = false;
  $('cancel-import').onclick = clearImport;
  $('offline-read').onclick = offlineRead;
  $('offline-close').onclick = () => $('offline-dialog').close();
  $('offline-dialog').onclose = () => {
    $('offline-clear').onclick = null;
    $('offline-list').replaceChildren();
  };
  $('cache-toggle').onclick = toggleCache;
  $('storage-open').onclick = () => { storageButtons(); $('storage-dialog').showModal(); };
  $('storage-close').onclick = () => $('storage-dialog').close();
  $('conversation-settings').onclick = () => {
    loadConversationSettings();
    liveChat.refresh();
    $('conversation-dialog').showModal();
  };
  $('conversation-close').onclick = () => $('conversation-dialog').close();
  $('conversation-dialog').onchange = updateConversationSettings;
  window.addEventListener('storage', groupVersionsChanged);
  window.addEventListener('storage', event => {
    if (!S.me || (event.key !== null && event.key !== preferenceKey(S.me))) return;
    try {
      if (event.storageArea !== localStorage) return;
      S.preferences = readPreferences(localStorage.getItem(preferenceKey(S.me)));
    } catch { return; } // Keep existing privacy settings if storage is unavailable.
    notices.sync(S.reads, S.me, S.preferences);
    reminders?.update();
    renderContacts();
    if ($('conversation-dialog').open) loadConversationSettings();
  });
  $('draft-toggle').onclick = toggleDrafts;
  $('upload-toggle').onclick = toggleUploads;
  window.addEventListener('storage', e => {
    if (!S.me || e.storageArea !== localStorage) return;
    const draftsChanged = draftStore && (e.key === draftKey(S.me) || e.key === null);
    const uploadsChanged = uploadStore && (e.key === uploadPreference(S.me) || e.key === null);
    if (draftsChanged && e.newValue === null) {
      // A subsequent enable may already have queued edits under a new epoch.
      if (!draftStore.enabled()) draftStore.cancelAll();
      clearDraftStatuses();
    }
    if (uploadsChanged) resetUploadStore();
    if ((draftsChanged || uploadsChanged) && $('storage-dialog').open) storageButtons();
  });
  window.addEventListener('pagehide', () => draftStore?.flush());
  $('link-receive').onclick = () => $('link-file').click();
  $('link-file').onchange = onImport;
  $('f-import').addEventListener('change', onImport);
  $('btn-logout').addEventListener('click', async () => {
    const token = S.token;
    await draftStore?.flush();
    if (current(token)) logout(false);
  });
  $('btn-export').addEventListener('click', onExport);
  $('verify').onclick = openVerification;
  $('verify-close').onclick = closeVerification;
  $('verify-dialog').oncancel = closeVerification;
  if (androidShell) $('verify-photo').hidden = true; // Use saved QR images via the system picker.
  $('verify-photo').onclick = () => $('verify-camera').click();
  $('verify-pick').onclick = () => $('verify-file').click();
  $('verify-camera').onchange = $('verify-file').onchange = scanVerification;
  $('verify-accept').onclick = acceptVerification;
  $('btn-trust').addEventListener('click', onTrust);
  $('btn-back').addEventListener('click', () => { if (history.state?.conv) history.back(); else closeConv(); });
  window.addEventListener('popstate', () => { if (S.active) closeConv(); });
  $('account-open').onclick = $('btn-backup-now').onclick = () => $('account-dialog').showModal();
  $('account-close').onclick = () => $('account-dialog').close();
  $('account-dialog').addEventListener('click', e => {
    if (e.target.closest('.me-actions button')) $('account-dialog').close();
  }, true);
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
  // Focus and back/forward cache restores can occur without a visibility change.
  function expireOnWake() {
    inbox.expireDue();
    uploadStore?.expireDue();
  }
  window.addEventListener('focus', expireOnWake);
  window.addEventListener('pageshow', event => {
    if (event.persisted) expireOnWake();
  });
  // 从后台切回：安卓会冻结后台页面导致长轮询挂死，立即重建
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return onBackground();
    if (!S.me) return;
    expireOnWake();
    if (uploadStore?.enabled()) S.checkSavedUploads = true;
    pollLoop();
    markRead();
  });
  $('send-text').oninput = () => updateDraft({ text:$('send-text').value });
  $('create-group').onclick = () => groupDialog(null);
  $('group-edit').onclick = () => groupDialog(S.groups.get(S.active));
  $('member-search').onkeydown = event => {
    if (event.key === 'Enter' && !event.isComposing) event.preventDefault();
  };
  $('members').onchange = updateMemberList;
  $('member-search').oninput = () => {
    updateMemberList();
    $('members').scrollTop = 0;
  };
  $('leaders-only').onclick = $('muted-only').onclick = $('selected-only').onclick = event => {
    const button = event.currentTarget;
    button.setAttribute('aria-pressed', String(button.getAttribute('aria-pressed') !== 'true'));
    updateMemberList();
    $('members').scrollTop = 0;
  };
  $('group-cancel').onclick = () => $('group-dialog').close();
  $('group-leave').onclick = leaveGroup;
  $('group-form').onsubmit = saveGroup;
  $('voice-preview').onplay = onVoicePlay;
  cancelVoice = initVoice({ attach:file => updateDraft({ file }), toast });
  $('reaction-close').onclick = $('reaction-dialog').oncancel = closeReactions;
  $('attach').onclick = () => $('file').click();
  $('file').onchange = () => {
    const file = $('file').files[0]; $('file').value = '';
    if (file) attachFile(file);
  };
  document.addEventListener('dragover', dragFile);
  document.addEventListener('drop', dragFile);
  $('send-text').onpaste = pasteImage;
  $('remove-quote').onclick = () => updateDraft({ quote:'', quoteId:null });
  $('remove-file').onclick = () => updateDraft({ file:null });
  $('clear-draft').onclick = () => updateDraft({ file:null, quote:'', quoteId:null });
  window.addEventListener('online', () => {
    if (!S.me) return;
    deferRetries();
    connection('正在同步');
    pollLoop();
  });
  $('image-zoom').onclick = () => setImageZoom(!$('image-view').classList.contains('actual'));
  $('image-close').onclick = $('image-dialog').oncancel = closeImage;
  function onBackground() {
    revealPassword(false);
    pauseVoices();
    collapseReaders();
  }
  window.addEventListener('qclb-background', onBackground);
  window.addEventListener('pagehide', () => { onBackground(); closeImage(); transfers.clear(); notices.clear(); });
  window.addEventListener('offline', () => {
    if (!S.me) return;
    deferRetries();
    connection('已离线 · 可稍后重试', true);
  });
  $('send-form').addEventListener('submit', onSend);
  $('send-text').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('send-form').requestSubmit(); }
  });
  setMode('login');
  // A slow server must not block the offline reader or form validation.
  api('GET', '/api/config', null, AbortSignal.timeout(8000)).then(config => {
    S.config = config;
    $('attach').title = '加密附件，最大 ' + maxFileSize() / 1048576 + ' MiB';
    if (S.token && S.me && config.experimentalMls) pollLoop();
    renderInviteField();
  }).catch(() => {});
  if (!androidShell && 'serviceWorker' in navigator) {
    try {
      S.swReg = await navigator.serviceWorker.register('/sw.js');
      navigator.serviceWorker.addEventListener('message', notices.receive);
      if (S.me) refreshBanners();
    } catch { /* 非 HTTPS 时会失败，不影响聊天 */ }
  }
}

init();
