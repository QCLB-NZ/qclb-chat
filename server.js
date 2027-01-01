// QCLB 端到端加密聊天 —— 服务端（M1 原型）
// 单文件、零第三方依赖、JSON 落盘。
// 服务器职责：账号认证、公钥目录、密文存储与转发（长轮询）、离线缓存。
// 服务器永远拿不到：消息明文、用户私钥、用户原始口令（客户端只发送 PBKDF2 派生出的认证值）。

import { parentPort, workerData } from 'node:worker_threads';
import { isDeepStrictEqual, promisify } from 'node:util';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------- 配置（环境变量） ----------------
function daysSetting(name, fallback, allowZero = false) {
  const input = (process.env[name] ?? String(fallback)).trim();
  if (allowZero && /^0+(?:\.0+)?$/.test(input)) return 0;
  const days = Number(input), ms = days * 86400_000;
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(input) ||
      !Number.isFinite(ms) || ms < 1 || Date.now() + ms > 8.64e15)
    throw new Error(name + ' 天数无效，请检查配置');
  return days;
}
const CFG = {
  host: process.env.HOST || '127.0.0.1',
  port: Number(process.env.PORT || 8787),
  dataDir: path.resolve(process.env.QCLB_DATA_DIR || path.join(__dirname, 'data')),
  requireDatabase: process.env.QCLB_REQUIRE_DB || '0',
  publicDir: path.join(__dirname, 'public'),
  invite: process.env.QCLB_INVITE || '',               // 非空则注册需要邀请码
  trustProxy: process.env.QCLB_TRUST_PROXY === '1',     // 在 nginx 后面时设为 1，读取 X-Real-IP
  retentionDays: daysSetting('QCLB_RETENTION_DAYS', 30, true),
  sessionTtlMs: Math.floor(daysSetting('QCLB_SESSION_DAYS', 7) * 86400_000),
  maxBody: 128 * 1024,
  maxCiphertextB64: 48 * 1024,
  recallWindowMs: 2 * 60_000,
  longPollMaxSec: 30,
  experimentalMls: process.env.QCLB_EXPERIMENTAL_MLS === '1',
};

if (!Number.isInteger(CFG.port) || CFG.port < 0 || CFG.port > 65535)
  throw new Error('PORT 端口号无效，请检查配置');

// ---------------- 存储 ----------------
const DB_FILE = path.join(CFG.dataDir, 'db.json');
const fileDir = path.join(CFG.dataDir, 'attachments');
const progressDir = path.join(CFG.dataDir, 'upload-progress');
const publicRoot = fs.existsSync(CFG.publicDir) ? fs.realpathSync(CFG.publicDir) : CFG.publicDir;
function within(root, file) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}
const insidePublic = file => within(publicRoot, file);

// Read once before opening the database. A broken secret must never enable public registration.
if (process.env.QCLB_INVITE_FILE !== undefined) {
  if (CFG.invite) throw new Error('QCLB_INVITE_FILE 与 QCLB_INVITE 不能同时设置');
  try {
    const file = fs.realpathSync(process.env.QCLB_INVITE_FILE);
    const data = fs.existsSync(CFG.dataDir) ? fs.realpathSync(CFG.dataDir) : CFG.dataDir;
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > 4096 || insidePublic(file) || within(data, file))
      throw new Error();
    const bytes = fs.readFileSync(file);
    const code = new TextDecoder('utf-8', { fatal:true }).decode(bytes).replace(/\r?\n$/, '');
    if (bytes.length > 4096 || !code || code.trim() !== code || /[\r\n\0]/.test(code))
      throw new Error();
    CFG.invite = code;
  } catch {
    throw new Error('QCLB_INVITE_FILE 无效，请检查文件位置、权限和单行邀请码');
  }
}

function checkDataPaths() {
  if (!['0', '1'].includes(CFG.requireDatabase)) throw new Error('QCLB_REQUIRE_DB 只能为 0 或 1');
  if (CFG.requireDatabase === '1' && !fs.existsSync(DB_FILE))
    throw new Error('QCLB_REQUIRE_DB 要求已有 db.json，请先核对挂载点和 QCLB_DATA_DIR');
  for (const file of [CFG.dataDir, DB_FILE, DB_FILE + '.tmp', fileDir, progressDir]) {
    let parent = file;
    while (!fs.existsSync(parent) && path.dirname(parent) !== parent) parent = path.dirname(parent);
    if (insidePublic(file) || insidePublic(fs.realpathSync(parent)))
      throw new Error('QCLB_DATA_DIR 及其数据文件必须位于 public 目录之外');
  }
}

// A missing database must not turn an existing attachment store into orphans.
// Check before creating subdirectories, resuming uploads or applying retention.
function loadDatabase() {
  checkDataPaths();
  const root = fs.existsSync(CFG.dataDir) ? fs.realpathSync(CFG.dataDir) : CFG.dataDir;
  const staging = name => /^\.incomplete-/.test(name);
  const parent = path.dirname(root);
  if (staging(path.basename(root)) || (path.basename(root) === 'data' && fs.existsSync(parent) &&
      (!fs.existsSync(root) && fs.readdirSync(parent).some(staging))))
    throw new Error('恢复尚未完成，请核对 QCLB_DATA_DIR 并重新验证备份');
  if (path.basename(root) === 'data' && fs.existsSync(path.join(parent, 'manifest.json'))) {
    let manifest;
    try { manifest = JSON.parse(fs.readFileSync(path.join(parent, 'manifest.json'), 'utf8')); }
    catch { throw new Error('无法核对备份清单，请检查 QCLB_DATA_DIR'); }
    if (Array.isArray(manifest?.files) && manifest.files.some(item => item?.path === 'db.json'))
      throw new Error('不能直接启动备份，请先 restore 到新目录');
  }
  if (!fs.existsSync(DB_FILE)) {
    if (fs.existsSync(DB_FILE + '.tmp') || fs.existsSync(path.join(root, 'data', 'db.json')) ||
        (fs.existsSync(root) && fs.readdirSync(root).some(staging)) ||
        [fileDir, progressDir].some(dir => fs.existsSync(dir) && fs.readdirSync(dir).length))
      throw new Error('缺少 db.json 但检测到已有数据，请核对 QCLB_DATA_DIR 或从备份恢复');
    return { users:{}, sessions:{}, messages:[], nextId:1 };
  }
  let data;
  try { data = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); }
  catch { throw new Error('无法读取 db.json，请检查文件和备份'); }
  const record = value => value && typeof value === 'object' && !Array.isArray(value);
  if (!record(data) || !record(data.users) || !record(data.sessions) || !Array.isArray(data.messages) ||
      !['groups','reads','invitations'].every(key => data[key] === undefined || record(data[key])))
    throw new Error('db.json 数据库结构不完整，已停止启动');
  let last = 0;
  const used = new Set(), boundFiles = new Set();
  for (const m of data.messages) {
    if (!record(m) || !Number.isSafeInteger(m.id) || m.id <= last || !Number.isFinite(m.ts) ||
        !Object.hasOwn(data.users, m.from) ||
        !(m.group ? Object.hasOwn(data.groups || {}, m.group) : Object.hasOwn(data.users, m.to)))
      throw new Error('db.json 消息顺序、时间或引用无效，已停止启动');
    // A recall consumes both the replaced position and its own poll cursor.
    // Check before building byPosition so a damaged row cannot shadow another.
    if (m.recalledId !== undefined) {
      if (!Number.isSafeInteger(m.recalledId) || m.recalledId < 1 ||
          m.recalledId >= m.id || used.has(m.recalledId))
        throw new Error('db.json 撤回消息编号无效或冲突，已停止启动');
      used.add(m.recalledId);
    }
    // Recall deletes the ciphertext, so only one live message may own it.
    if (m.file) {
      if (m.recalledId !== undefined || boundFiles.has(m.file))
        throw new Error('db.json 附件绑定冲突，已停止启动');
      boundFiles.add(m.file);
    }
    used.add(m.id);
    last = m.id;
  }
  if (!Number.isSafeInteger(data.nextId) || data.nextId <= last)
    throw new Error('db.json 下一消息编号无效，已停止启动');
  return data;
}

/** @type {{users:Object<string,any>, sessions:Object<string,any>, messages:any[], nextId:number}} */
let db = { invitations:{}, groups:{}, reads:{}, ...loadDatabase() };
// Read receipts refer to the original display position. A recall has a new
// poll cursor but replaces the message at the old position, including on restart.
const byPosition = new Map();
for (const m of db.messages) byPosition.set(m.recalledId ?? m.id, m);
fs.mkdirSync(CFG.dataDir, { recursive:true, mode:0o700 });

let saveTimer = null;
// Publish staged changes only after the atomic rename succeeds.
function saveNow(next = db) {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next), { mode:0o600, flush:true });
  fs.renameSync(tmp, DB_FILE); // 原子替换，防止写一半断电
  db = next;
  clearTimeout(saveTimer);
  saveTimer = null;
}
function save(delay = 200) {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try { saveNow(); }
    catch (err) {
      console.error('数据库保存失败，将重试', err);
      save(Math.min(delay * 2, 30000));
    }
  }, delay);
}
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    try { if (saveTimer) saveNow(); }
    catch (err) { console.error('退出前保存失败', err); process.exit(1); }
    process.exit(0);
  });
}

// ---------------- 工具 ----------------
const USERNAME_RE = /^[a-z0-9][a-z0-9_.-]{2,31}$/;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
function sameSecret(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  return crypto.timingSafeEqual(
    crypto.createHash('sha256').update(a).digest(),
    crypto.createHash('sha256').update(b).digest(),
  );
}
const b64len = (s) => Buffer.from(s, 'base64').length;
const isB64 = (s, bytes) => typeof s === 'string' && B64_RE.test(s) && (bytes == null || b64len(s) === bytes);

// Keep expensive password checks off the chat event loop. Limit memory and
// reserve room in Node's default thread pool for attachment and static file I/O.
const scrypt = promisify(crypto.scrypt);
let hashing = 0;
const hashWaiters = [];
async function hashAuth(authB64, saltB64) {
  if (hashing < 2) hashing++;
  else {
    if (hashWaiters.length >= 8) throw new HttpError(503, '账号验证繁忙，请稍后重试');
    await new Promise(resolve => hashWaiters.push(resolve));
  }
  const input = Buffer.from(authB64, 'base64');
  try {
    return await scrypt(input, Buffer.from(saltB64, 'base64'), 32, { N:16384, r:8, p:1 });
  } finally {
    input.fill(0);
    const next = hashWaiters.shift();
    if (next) next();
    else hashing--;
  }
}

/** 校验并规范化 P-256 公钥 JWK，非法返回 null */
function normalizePubJwk(jwk) {
  if (!jwk || typeof jwk !== 'object') return null;
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256') return null;
  if (typeof jwk.x !== 'string' || typeof jwk.y !== 'string') return null;
  if (!B64URL_RE.test(jwk.x) || !B64URL_RE.test(jwk.y) || jwk.x.length !== 43 || jwk.y.length !== 43) return null;
  if ('d' in jwk) return null; // 绝不接收私钥
  const clean = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y };
  try { crypto.createPublicKey({ key: clean, format: 'jwk' }); } catch { return null; } // 点必须在曲线上
  return clean;
}

function normalizeIp(raw) {
  let ip = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  const family = net.isIP(ip);
  if (family === 4) return ip;
  if (family === 6) {
    // Aggregate IPv6 rate-limit keys by /64 prefix to resist address rotation.
    const parts = ip.split('::');
    const left = parts[0] ? parts[0].split(':') : [];
    const right = parts[1] ? parts[1].split(':') : [];
    const fill = 8 - left.length - right.length;
    if (fill >= 0 && parts.length <= 2) {
      const full = [...left, ...Array(fill).fill('0'), ...right];
      if (full.length === 8 && full.every(g => /^[0-9a-f]{1,4}$/.test(g)))
        return full.slice(0, 4).map(g => g.padStart(4, '0')).join(':') + '::/64';
    }
    return ip;
  }
  return '';
}

function clientIp(req) {
  if (CFG.trustProxy) {
    // Trust only X-Real-IP written by the direct reverse proxy; never fall back
    // to attacker-controlled X-Forwarded-For values.
    const real = normalizeIp(req.headers['x-real-ip']);
    if (real) return real;
  }
  return normalizeIp(req.socket.remoteAddress) || '?';
}

// 简单的失败计数限流（内存）
const limiter = new Map();
function isLimited(key, max, windowMs) {
  const e = limiter.get(key);
  if (!e || Date.now() - e.start > windowMs) return null;
  return e.n >= max ? e : null;
}
function recordHit(key, windowMs) {
  const now = Date.now();
  let e = limiter.get(key);
  if (!e || now - e.start > windowMs) { e = { start: now, n: 0 }; limiter.set(key, e); }
  e.n++;
}
function limited(key, max, windowMs) {
  const now = Date.now();
  let e = limiter.get(key);
  if (!e || now - e.start > windowMs) { e = { start: now, n: 0 }; limiter.set(key, e); }
  return e.n >= max ? e : (e.n++, null);
}
function resetLimit(key) { limiter.delete(key); }
setInterval(() => {
  const now = Date.now();
  for (const [k, e] of limiter) if (now - e.start > 3600_000) limiter.delete(k);
}, 600_000).unref();

// ---------------- HTTP 基础 ----------------
const SEC_HEADERS = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src blob:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(self), geolocation=()',
};

class HttpError extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    ...SEC_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0, settled = false;
    const chunks = [];
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', (c) => {
      if (settled) return;
      size += c.length;
      if (size > CFG.maxBody) {
        fail(new HttpError(413, '请求体过大'));
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (settled) return;
      if (!chunks.length) { settled = true; return resolve({}); }
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!body || typeof body !== 'object' || Array.isArray(body))
          return fail(new HttpError(400, '请求需要 JSON 对象'));
        settled = true;
        resolve(body);
      }
      catch { fail(new HttpError(400, 'JSON 格式错误')); }
    });
    req.on('error', fail);
  });
}

function activeSession(session, now = Date.now()) {
  return Number.isFinite(session?.exp) && session.exp > now && session.exp <= 8.64e15 && validUser(session.u);
}

function authUser(req) {
  const m = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '');
  if (!m) throw new HttpError(401, '未登录');
  const key = sha256hex(m[1]); // 数据库里只存 token 的哈希
  const s = db.sessions[key];
  if (!activeSession(s)) {
    if (s) { delete db.sessions[key]; save(); }
    throw new HttpError(401, '登录已过期');
  }
  return { username: s.u, sessionKey: key };
}

const publicUser = (u) => ({ username: u.username, pubKey: u.pubKey, keyUpdatedAt: u.keyUpdatedAt });

// ---------------- 长轮询等待者 ----------------
/** @type {Set<{u:string, since:number, res:any, timer:any}>} */
const waiters = new Set();

// Messages are ordered by id, including recall events. Keep sparse inboxes cheap to resume.
function firstMessageAfter(since) {
  let lo = 0, hi = db.messages.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (db.messages[mid].id <= since) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function messagesFor(username, since, modern, recalls, limit = 200) {
  const out = [];
  for (let j = firstMessageAfter(since); j < db.messages.length && out.length < limit; j++) {
    const m = db.messages[j];
    if (m.recalledId && !recalls) continue;
    if ((modern || !m.group) && includesUser(m, username)) out.push(forUser(m, username));
  }
  return out;
}

function answer(w, force) {
  const sync = w.rev !== null && w.rev !== revision(w.u);
  const messages = messagesFor(w.u, w.since, w.rev !== null, w.recalls);
  const live = liveView(w);
  if (!force && !sync && !messages.length && !live) return false;
  clearTimeout(w.timer);
  waiters.delete(w);
  try { authUser(w.req); } catch { send(w.res, 401, { error: '登录已过期' }); return true; }
  send(w.res, 200, { messages, ...(live ? { live } : {}), ...(sync ? syncFor(w.u) : {}),
    ...(w.recalls ? { serverTime: Date.now(), recallWindowMs: CFG.recallWindowMs } : {}) });
  return true;
}
function notify(usernames) {
  const recipients = new Set(usernames);
  for (const lease of alertLeases.values()) {
    if (lease.poll && recipients.has(lease.username)) sendAlerts(lease, false);
  }
  for (const w of waiters) if (recipients.has(w.u)) answer(w, false);
}
function directoryChanged() {
  directory = crypto.randomUUID();
  for (const w of waiters) if (w.rev !== null) answer(w, false);
}
// v2 uses a separate sync cursor: receipts and membership updates never
// advance the ciphertext cursor, even while a client is paging through history.
const revisions = new Map();
let directory = crypto.randomUUID();
const revision = u => directory + ':' + (revisions.get(u) || 0);
const receiptThread = m => m.group || [m.from, m.to].sort().join(':');
const participants = m => m.group ? m.boxes.map(b => b.to) : [m.from, m.to];
const currentMember = (m, u) => db.groups[m.group]?.members.includes(u) &&
  m.version >= (db.groups[m.group].joined?.[u] ?? 1);
const includesUser = (m, u) => m.group
  ? currentMember(m, u) && m.boxes.some(b => b.to === u)
  : m.from === u || m.to === u;
const forUser = (m, u) => {
  if (!m.group) return m;
  const { boxes, ...rest } = m;
  if (m.recalledId) return rest;
  if (m.leaves) rest.leaves = m.leaves.map(({ boxes, ...event }) =>
    ({ ...event, box:boxes.find(b => b.to === u) }));
  if (m.id && m.from === u) rest.recipients = participants(m);
  return { ...rest, box: boxes.find(b => b.to === u) };
};
function syncFor(u) {
  const groups = Object.values(db.groups).filter(g => g.members.includes(u)).map(g => forUser(g, u));
  const reads = {};
  for (const [thread, positions] of Object.entries(db.reads)) {
    if (thread.startsWith('g:')) {
      if (!db.groups[thread]?.members.includes(u)) continue;
      const visible = Object.entries(positions).filter(([reader, id]) => {
        const m = byPosition.get(id);
        return m?.group === thread && includesUser(m, reader) && includesUser(m, u);
      });
      if (visible.length) reads[thread] = Object.fromEntries(visible);
    } else {
      const pair = thread.split(':');
      if (pair.includes(u)) reads[pair.find(n => n !== u)] = positions;
    }
  }
  return { revision: revision(u), directory, groups, reads, invitations:pendingInvites(u), historyBefore };
}
function changed(users) {
  for (const u of users) revisions.set(u, (revisions.get(u) || 0) + 1);
  notify(users);
}
function validUser(name) {
  return typeof name === 'string' && Object.hasOwn(db.users, name);
}
function checkKeys(keys, members) {
  for (const name of members) {
    const u = db.users[name];
    if (keys?.[name] !== u.pubKey.x + '.' + u.pubKey.y)
      throw new HttpError(409, '成员密钥已更新，请核对指纹后重新发送');
  }
}
function ciphertext(body, wrapped = false) {
  const { salt, iv, ct } = body;
  if (!isB64(iv, 12) || !isB64(ct) || ct.length > CFG.maxCiphertextB64 || b64len(ct) < 16 ||
      (!wrapped && !isB64(salt, 16))) throw new HttpError(400, '密文格式错误或过大');
  return wrapped ? { iv, ct } : { salt, iv, ct };
}
function groupCipher(body, members) {
  const { boxes } = body;
  if (!Array.isArray(boxes) || boxes.length !== members.length ||
      members.some((name, i) => boxes[i]?.to !== name)) throw new HttpError(400, '成员密钥列表不完整');
  checkKeys(body.keys, members);
  return { ...ciphertext(body, true), boxes: boxes.map(box => ({ to: box.to, ...ciphertext(box) })) };
}
function groupId(id) {
  return typeof id === 'string' && /^g:[a-f0-9-]{36}$/.test(id);
}
// Admins are appointed in an owner-authored group profile. Muting is a
// separate server-side posting rule and never changes message recipients.
function groupPolicy(old, owner, members, admins) {
  if (!Array.isArray(admins) || admins.length >= members.length ||
      admins.some((name,i) => !members.includes(name) || name === owner || (i && name <= admins[i-1])))
    throw new HttpError(400, '管理员须是不同的普通群成员，并按账号排序');
  const muted = (old?.muted || []).filter(name => members.includes(name) && !admins.includes(name));
  return { admins, muted, moderationVersion:old?.moderationVersion || 0 };
}

const filePattern = /^[a-f0-9-]{36}$/;
fs.mkdirSync(fileDir, { recursive:true, mode:0o700 });
const uploads = new Map();
const uploadTTL = 3600_000;
// Persist only wall time. A process-local deadline caps the remaining time
// after recovery, even if the system clock moves backwards during a write.
function uploadClock() {
  return { at:Date.now(), deadline:performance.now() + uploadTTL };
}
function uploadExpired(u, now = Date.now()) {
  if (now - u.at >= uploadTTL) u.deadline = 0; // never revive an observed expiry
  return performance.now() >= u.deadline;
}
const fileLimit = 8 * 1024 * 1024 + 16;
const chunkSize = 512 * 1024;
const configuredMiB = Number(process.env.QCLB_MAX_FILE_MIB || 8);
const maxAttachmentBytes = (Number.isInteger(configuredMiB) && configuredMiB >= 8 && configuredMiB <= 64
  ? configuredMiB : 8) * 1024 * 1024;
const segmentedPlainSize = size => size - 16 * Math.ceil(size / chunkSize);
function validUploadSize(size, fileVersion) {
  if (!Number.isSafeInteger(size) || size < 16) return false;
  if (fileVersion === undefined) return size <= fileLimit;
  if (fileVersion !== 2) return false;
  // Each segment occupies at most one transport chunk, including its GCM tag.
  const count = Math.ceil(size / chunkSize);
  const plain = segmentedPlainSize(size);
  return plain > fileLimit - 16 && plain <= maxAttachmentBytes && size - (count-1) * chunkSize > 16;
}
const filePath = id => path.join(fileDir, id);
// Keep small per-upload checkpoints separate from db.json. Never checkpoint a file
// handle, a credential, the original filename, or any decryption material.
fs.mkdirSync(progressDir, { recursive:true, mode:0o700 });
const progressFile = id => path.join(progressDir, id + '.json');
function removeCheckpoint(file) {
  try { fs.unlinkSync(file); }
  catch (err) { if (err.code !== 'ENOENT') console.error('上传进度清理失败', err.code); }
}
function checkpoint(id, { username, clientId, size, at, fileVersion }, offset) {
  const target = progressFile(id), tmp = target + '.tmp';
  const value = JSON.stringify({ version:1, username, clientId, size, at, offset, fileVersion });
  try {
    fs.writeFileSync(tmp, value, { flag:'wx', mode:0o600, flush:true });
    fs.renameSync(tmp, target);
  } catch (error) {
    removeCheckpoint(tmp);
    throw error;
  }
}
function forgetUpload(id) {
  if (uploads.get(id)?.clientId) removeCheckpoint(progressFile(id));
  uploads.delete(id);
}
// A failed PUT can leave an unconfirmed tail. It is safe to overwrite it,
// but never resume past missing bytes or bind an oversized ciphertext.
function hasUploadPrefix(id, u) {
  const file = filePath(id);
  const info = fs.lstatSync(file, { throwIfNoEntry:false });
  if (info?.isFile() && info.size >= u.offset && info.size <= u.size) return true;
  if (info?.isFile()) fs.unlinkSync(file);
  forgetUpload(id);
  return false;
}
function resumeUploads() {
  // A process may have stopped just after committing a message or a recall.
  // Linked files always take precedence over leftover upload state.
  const linked = new Set(db.messages.map(m => m.file).filter(Boolean));
  const committed = new Set(db.messages.filter(m => m.clientId).map(m => m.from + ':' + m.clientId));
  const live = new Map(), now = Date.now(), elapsed = performance.now();
  for (const name of fs.readdirSync(progressDir)) {
    const match = /^([a-f0-9-]{36})\.json(\.tmp)?$/.exec(name);
    if (!match) continue;
    const id = match[1], file = path.join(progressDir, name);
    if (match[2] || linked.has(id)) { removeCheckpoint(file); continue; }
    try {
      const info = fs.lstatSync(file);
      if (!info.isFile() || info.size > 2048) throw new Error();
      const { version, username, clientId, size, at, offset, fileVersion } = JSON.parse(fs.readFileSync(file, 'utf8'));
      const upload = fs.lstatSync(filePath(id));
      if (version !== 1 || !validUser(username) || typeof clientId !== 'string' || !filePattern.test(clientId) ||
          !validUploadSize(size, fileVersion) ||
          !Number.isSafeInteger(at) || at < 0 || at > Date.now() ||
          !Number.isSafeInteger(offset) || offset < 0 || offset > size || (offset !== size && offset % chunkSize) ||
          !upload.isFile() || upload.size < offset || upload.size > size ||
          committed.has(username + ':' + clientId)) throw new Error();
      // A retry identifies its ciphertext only by sender and clientId. Never
      // choose between live copies by directory order. Keep the key marked
      // even after removing the first record so a third cannot win either.
      const key = username + ':' + clientId;
      if (now - at < uploadTTL && live.has(key)) {
        forgetUpload(live.get(key));
        removeCheckpoint(file);
        continue;
      }
      // A crash during the next write can leave an unconfirmed tail.
      if (upload.size > offset) fs.truncateSync(filePath(id), offset);
      const deadline = elapsed + uploadTTL - Math.max(0, now - at);
      uploads.set(id, { username, clientId, size, at, offset, fileVersion, deadline });
      if (now - at < uploadTTL) live.set(key, id);
    } catch {
      // An invalid record must never authorize binding, cancelling, or writing a file.
      removeCheckpoint(file);
    }
  }
}
resumeUploads();

function uploadError(code, message) {
  return Object.assign(new HttpError(409, message), { code });
}
function checkUpload(username, size, fileVersion) {
  if (!validUploadSize(size, fileVersion))
    throw new HttpError(413, fileVersion === 2 ? '分块附件大小无效或超过上限' : '普通附件最大 8 MiB');
  if (fileVersion === 2) {
    let reserved = segmentedPlainSize(size);
    for (const upload of uploads.values()) {
      if (upload.username === username && upload.fileVersion === 2 && !uploadExpired(upload))
        reserved += segmentedPlainSize(upload.size);
    }
    if (reserved > 256 * 1024 * 1024) throw new HttpError(429, '待发送大文件过多');
  }
  if (limited('files:' + username, 30, uploadTTL)) throw new HttpError(429, '上传过于频繁');
}
const progress = (id, u) => ({ id, offset:u.offset, size:u.size, chunkSize, busy:!!u.busy, fileVersion:u.fileVersion });
function activeUpload(req, url) {
  const { username } = authUser(req);
  const id = url.searchParams.get('id'), u = uploads.get(id);
  if (!u?.clientId || u.username !== username || uploadExpired(u))
    throw uploadError('UPLOAD_EXPIRED', '附件不可用，请重新上传');
  if (u.busy) throw uploadError('UPLOAD_BUSY', '附件正在写入');
  return { id, u };
}
// Message retries and upload retries share the same sender-scoped namespace.
// Retention removes the reservation together with the message or recall.
function committedMessage(sender, clientId) {
  return db.messages.find(m => m.from === sender && m.clientId === clientId);
}
const attachmentRoutes = {
  // A repeated start after a lost response returns the committed byte offset.
  // The client keeps the original ciphertext for this clientId across retries.
  'POST /api/files/upload': async req => {
    const { clientId, size, fileVersion } = await readJson(req);
    const { username } = authUser(req);
    if (typeof clientId !== 'string' || !filePattern.test(clientId)) throw new HttpError(400, '消息编号无效');
    const old = committedMessage(username, clientId);
    if (old?.recalledId) throw uploadError('MESSAGE_RECALLED', '该消息已撤回');
    if (old) throw uploadError('MESSAGE_COMMITTED', '消息已发送，请同步会话');
    for (const [id, u] of uploads) {
      if (u.clientId !== clientId || u.username !== username || uploadExpired(u)) continue;
      if (!u.busy && !hasUploadPrefix(id, u)) continue;
      if (size !== u.size || u.fileVersion !== fileVersion) throw new HttpError(409, '附件大小或格式已变化');
      return progress(id, u);
    }
    checkUpload(username, size, fileVersion);
    const id = crypto.randomUUID();
    fs.writeFileSync(filePath(id), '', { flag:'wx', mode:0o600 });
    const u = { username, clientId, size, fileVersion, offset:0, ...uploadClock() };
    try { checkpoint(id, u, 0); }
    catch (err) { fs.rmSync(filePath(id), { force:true }); throw err; }
    uploads.set(id, u);
    return progress(id, u);
  },
  'PUT /api/files/upload': async (req, res, url) => {
    const { id, u } = activeUpload(req, url);
    if (url.searchParams.get('offset') !== String(u.offset) || u.offset === u.size)
      throw uploadError('UPLOAD_OFFSET', '请重新确认上传进度');
    const length = Math.min(chunkSize, u.size - u.offset);
    if (Number(req.headers['content-length']) !== length) throw new HttpError(400, '分片大小不正确');
    if (!hasUploadPrefix(id, u)) throw uploadError('UPLOAD_EXPIRED', '附件不可用，请重新上传');
    u.busy = true;
    try {
      const handle = await fs.promises.open(filePath(id), 'r+');
      let written = 0;
      try {
        for await (const part of req) {
          if (written + part.length > length) throw new HttpError(400, '分片过长');
          let pos = 0;
          while (pos < part.length) {
            const { bytesWritten } = await handle.write(part, pos, part.length - pos, u.offset + written);
            if (!bytesWritten) throw new HttpError(500, '附件写入失败');
            pos += bytesWritten;
            written += bytesWritten;
          }
        }
        if (written === length) await handle.sync();
      } finally { await handle.close(); }
      // A partial or interrupted write is overwritten from the last committed offset.
      if (written !== length) throw new HttpError(400, '分片不完整');
      authUser(req);
      if (uploadExpired(u)) throw uploadError('UPLOAD_EXPIRED', '上传已过期');
      checkpoint(id, u, u.offset + written);
      u.offset += written;
    } finally { u.busy = false; }
    return progress(id, u);
  },
  'DELETE /api/files/upload': async (req, res, url) => {
    const { id } = activeUpload(req, url);
    fs.rmSync(filePath(id), { force:true });
    forgetUpload(id);
    return { ok:true };
  },
  'POST /api/files': async (req) => {
    const { username } = authUser(req);
    const length = Number(req.headers['content-length']);
    checkUpload(username, length);
    const id = crypto.randomUUID();
    const handle = await fs.promises.open(filePath(id), 'wx', 0o600);
    let complete = false;
    try {
      await handle.writeFile(req);
      authUser(req);
      complete = true;
    } finally {
      await handle.close();
      if (!complete) fs.rmSync(filePath(id), { force: true });
    }
    uploads.set(id, { username, ...uploadClock() });
    return { id };
  },
  'GET /api/files': async (req, res, url) => {
    const { username } = authUser(req);
    const m = byPosition.get(Number(url.searchParams.get('message')));
    if (!m?.file || m.recalledId || !includesUser(m, username) || !filePattern.test(m.file) || !fs.existsSync(filePath(m.file)))
      throw new HttpError(404, '附件不存在或已过期');
    const file = filePath(m.file);
    const size = fs.statSync(file).size;
    let start = 0, end = size - 1;
    const part = url.searchParams.get('part');
    if (m.fileVersion === 2) {
      if (part == null) throw new HttpError(409, '请使用支持大文件的客户端');
      if (!/^(0|[1-9][0-9]{0,2})$/.test(part) || Number(part) >= Math.ceil(size / chunkSize))
        throw new HttpError(400, '附件分块编号无效');
      start = Number(part) * chunkSize;
      end = Math.min(size, start + chunkSize) - 1;
    } else if (part != null) throw new HttpError(400, '此附件不支持分块下载');
    if (end < start) throw new HttpError(404, '附件不存在或已过期');
    res.writeHead(200, { ...SEC_HEADERS, 'Content-Type':'application/octet-stream',
      'Content-Length':end - start + 1, 'Cache-Control':'no-store' });
    fs.createReadStream(file, { start, end }).on('error', () => res.destroy()).pipe(res);
  },
};
// One-use transfer of an encrypted identity between authenticated sessions.
// Never persist requests, QR secrets or backup contents in db.json.
const deviceLinks = new Map();
const linkLifetime = 3 * 60 * 1000;
function removeLink(id) {
  const entry = deviceLinks.get(id);
  if (entry) {
    clearTimeout(entry.timer);
    deviceLinks.delete(id);
  }
}
function activeLink(id) {
  const entry = deviceLinks.get(id);
  if (!entry) return;
  const session = db.sessions[entry.owner];
  if (!activeSession(session) || entry.expiresAt <= Date.now()) {
    removeLink(id);
    return;
  }
  return entry;
}

const linkRoutes = {
  'POST /api/links': async req => {
    authUser(req);
    const { id, iv, ct, publicKey } = await readJson(req);
    const { username, sessionKey } = authUser(req);
    if (typeof id !== 'string' || !filePattern.test(id) || !isB64(iv, 12) ||
        !isB64(ct) || ct.length > 96 * 1024 || b64len(ct) < 16)
      throw new HttpError(400, '设备关联请求无效或过大');
    checkKeys({ [username]:publicKey }, [username]);
    if (limited('link:' + username, 10, 600000))
      throw new HttpError(429, '创建过于频繁，请稍后再试');
    if (activeLink(id)) throw new HttpError(409, '请重新生成关联码');
    // At most one pending transfer per account and a bounded global backlog.
    for (const [key, item] of deviceLinks) if (item.username === username) removeLink(key);
    if (deviceLinks.size >= 128) throw new HttpError(503, '设备关联繁忙，请稍后再试');
    const ttl = Math.min(linkLifetime, db.sessions[sessionKey].exp - Date.now());
    if (ttl <= 0) throw new HttpError(401, '登录已过期');
    const expiresAt = Date.now() + ttl;
    const timer = setTimeout(() => removeLink(id), ttl).unref();
    deviceLinks.set(id, { username, owner:sessionKey, expiresAt, iv, ct, timer });
    return { ttl };
  },
  'POST /api/links/status': async req => {
    const { id } = await readJson(req);
    const { sessionKey } = authUser(req);
    const entry = activeLink(id);
    return { active:entry?.owner === sessionKey };
  },
  'POST /api/links/cancel': async req => {
    const { id } = await readJson(req);
    const { sessionKey } = authUser(req);
    if (activeLink(id)?.owner === sessionKey) removeLink(id);
    return { ok:true };
  },
  'POST /api/links/receive': async req => {
    const { id } = await readJson(req);
    const { username, sessionKey } = authUser(req);
    const entry = activeLink(id);
    if (!entry || entry.username !== username || entry.owner === sessionKey)
      throw new HttpError(404, '关联码已使用或失效，请在原设备重新生成');
    // No await between lookup and deletion: simultaneous claims cannot both win.
    removeLink(id);
    return { iv:entry.iv, ct:entry.ct };
  },
};

// Session handles are stable across restarts, but are neither bearer tokens nor
// the hashes used for authentication. Legacy records do not need a migration.
const sessionHandle = key => sha256hex('qclb/session/v1|' + key).slice(0, 32);
function deviceName(req) {
  const ua = req.headers['user-agent'] || '';
  const platform = /Android/.test(ua) ? 'Android' : /iPhone|iPad|iPod/.test(ua) ? 'iOS' :
    /Windows/.test(ua) ? 'Windows' : /Macintosh/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : '';
  const browser = /Edg[A-Za-z]*\//.test(ua) ? 'Edge' : /Firefox|FxiOS/.test(ua) ? 'Firefox' :
    /Chrome|CriOS/.test(ua) ? 'Chrome' : /Safari/.test(ua) ? 'Safari' : '';
  return [platform, browser].filter(Boolean).join(' · ') || '其他客户端';
}

async function reauthenticate(me, auth, status = 403) {
  const u = db.users[me.username];
  const key = 'reauth:' + me.sessionKey;
  if (limited(key, 8, 600000)) throw new HttpError(429, '尝试次数过多，请稍后再试');
  if (!isB64(auth, 32) || !crypto.timingSafeEqual(
    await hashAuth(auth, u.salt), Buffer.from(u.hash, 'base64')))
    throw new HttpError(status, '口令验证失败');
  if (db.users[me.username] !== u) throw new HttpError(409, '验证期间密钥已更换，请重新登录');
  resetLimit(key);
}

function endSessions(keys, next = db) {
  const sessions = { ...db.sessions };
  for (const key of keys) delete sessions[key];
  saveNow({ ...next, sessions });
  for (const [id, item] of deviceLinks) if (keys.has(item.owner)) removeLink(id);
  for (const key of keys) closeAlert(alertSessions.get(key));
  for (const room of liveRooms.values()) if (room.sessions.some(k => keys.has(k))) endLive(room);
  for (const w of waiters) if (keys.has(w.sessionKey)) answer(w, true);
}

// Native notifications use a narrow, short-lived capability. The Android service
// receives neither a login token nor the key the page uses to label muted chats.
const alertLeases = new Map();
const alertSessions = new Map();

function closeAlert(lease) {
  if (!lease || !alertLeases.delete(lease.key)) return;
  alertSessions.delete(lease.sessionKey);
  clearTimeout(lease.timer);
  lease.tagKey.fill(0);
  if (lease.poll) {
    clearTimeout(lease.poll.timer);
    send(lease.poll.res, 401, { error:'提醒授权已失效' });
    lease.poll = null;
  }
}
function liveAlert(lease) {
  const session = lease && db.sessions[lease.sessionKey];
  if (activeSession(session) && session.u === lease.username &&
      lease.expiresAt > Date.now() && alertLeases.get(lease.key) === lease) return true;
  closeAlert(lease);
  return false;
}
function authorizeAlert(req) {
  const match = /^Bearer a1\.([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '');
  const lease = match && alertLeases.get(sha256hex(match[1]));
  if (!liveAlert(lease)) throw new HttpError(401, '提醒授权已失效');
  return lease;
}
function sendAlerts(lease, force) {
  const poll = lease.poll;
  if (!poll || !liveAlert(lease)) return;
  const events = [];
  const user = lease.username;
  const after = Math.max(poll.since, lease.floor);
  for (let i = firstMessageAfter(after); i < db.messages.length && events.length < 100; i++) {
    const m = db.messages[i];
    if (m.from === user || m.recalledId || !includesUser(m, user)) continue;
    const thread = receiptThread(m);
    if ((db.reads[thread]?.[user] || 0) >= m.id) continue;
    const tag = crypto.createHmac('sha256', lease.tagKey).update(m.group || m.from).digest('base64url');
    events.push({ id:m.id, tag });
  }
  if (!force && !events.length) return;
  clearTimeout(poll.timer);
  lease.poll = null;
  send(poll.res, 200, { events });
}
const alertRoutes = {
  'POST /api/alerts': async req => {
    const { username, sessionKey } = authUser(req);
    if (limited('alerts:' + sessionKey, 12, 60_000)) throw new HttpError(429, '请稍后再开启提醒');
    const ticket = crypto.randomBytes(32).toString('base64url');
    const expiresAt = Math.min(db.sessions[sessionKey].exp, Date.now() + 6 * 3600_000);
    const lease = { key:sha256hex(ticket), tagKey:crypto.randomBytes(32), sessionKey, username,
      expiresAt, floor:db.nextId - 1, poll:null };
    closeAlert(alertSessions.get(sessionKey));
    lease.timer = setTimeout(() => closeAlert(lease), expiresAt - Date.now()).unref();
    alertLeases.set(lease.key, lease);
    alertSessions.set(sessionKey, lease);
    return { ticket:'a1.' + ticket, tagKey:lease.tagKey.toString('base64'), expiresAt };
  },
  'GET /api/alerts': async (req, res, url) => {
    const lease = authorizeAlert(req);
    const since = Number(url.searchParams.get('since') || 0);
    const wait = Number(url.searchParams.get('wait') || 0);
    if (!Number.isSafeInteger(since) || since < 0 || !Number.isInteger(wait) || wait < 0 || wait > CFG.longPollMaxSec)
      throw new HttpError(400, '提醒游标或等待时间错误');
    if (lease.poll) throw new HttpError(409, '当前提醒仍在等待');
    if (limited('alert-poll:' + lease.sessionKey, 240, 60_000)) throw new HttpError(429, '请稍后重试');
    const poll = lease.poll = { since, res };
    sendAlerts(lease, !wait);
    if (lease.poll !== poll) return;
    poll.timer = setTimeout(() => sendAlerts(lease, true), wait * 1000);
    res.on('close', () => {
      clearTimeout(poll.timer);
      if (lease.poll === poll) lease.poll = null;
    });
  },
  'DELETE /api/alerts': async req => {
    closeAlert(authorizeAlert(req));
    return { ok:true };
  },
};

// One proposal per group. The owner pre-encrypts the next roster, but it
// grants no access until the named recipient accepts the same proposal.
const inviteTtl = 24 * 3600_000;
function pendingInvites(user) {
  const result = [];
  const now = Date.now();
  for (const { group, id, from, to, version, note, expiresAt } of Object.values(db.invitations)) {
    if (expiresAt <= now || (user !== from && user !== to)) continue;
    result.push({ group, id, from, to, version, expiresAt, ...(user === to ? { note } : {}) });
  }
  return result;
}
function expireInvites() {
  const invitations = { ...db.invitations };
  const users = new Set();
  for (const entry of Object.values(invitations)) {
    if (entry.expiresAt > Date.now()) continue;
    delete invitations[entry.group];
    users.add(entry.from);
    users.add(entry.to);
  }
  if (users.size) {
    saveNow({ ...db, invitations });
    changed(users);
  }
}
function publishGroup(updated) {
  const { group, members } = updated;
  const positions = { ...db.reads[group] };
  for (const name of Object.keys(positions)) if (!members.includes(name)) delete positions[name];
  const reads = { ...db.reads };
  if (Object.keys(positions).length) reads[group] = positions;
  else delete reads[group];
  const recipients = new Set([...members, ...(db.groups[group]?.members || [])]);
  const invitations = { ...db.invitations };
  if (invitations[group]) {
    recipients.add(invitations[group].to);
    delete invitations[group];
  }
  saveNow({ ...db, groups:{ ...db.groups, [group]:updated }, invitations, reads });
  changed(recipients);
}

const inviteRoutes = {
  'POST /api/groups/invites': async req => {
    const body = await readJson(req);
    const { username:from } = authUser(req);
    const { id, group, to, version } = body;
    const old = groupId(group) && db.groups[group];
    if (!old || !old.members.includes(from)) throw new HttpError(404, '群聊不存在');
    if (old.from !== from) throw new HttpError(403, '仅群主可以邀请成员');
    if (typeof id !== 'string' || !filePattern.test(id) || !validUser(to) || old.members.includes(to))
      throw new HttpError(400, '邀请对象或编号无效');
    if (old.members.length >= 24) throw new HttpError(409, '群成员已达上限');
    if (version !== old.version + 1) throw new HttpError(409, '群资料已更新，请重新打开');
    const members = [...old.members, to].sort();
    const sealed = groupCipher(body, members);
    const note = ciphertext(body.note || {});
    if (note.ct.length > 4096) throw new HttpError(400, '邀请内容过长');
    const now = Date.now();
    const active = db.invitations[group];
    if (active?.expiresAt > now) {
      if (active.id === id && active.to === to && isDeepStrictEqual(active.note, note) &&
          isDeepStrictEqual(active.sealed, sealed)) return { id, expiresAt:active.expiresAt };
      throw new HttpError(409, '本群已有待处理邀请，请先撤销或等待对方处理');
    }
    const entries = Object.values(db.invitations).filter(i => i.expiresAt > now);
    if (entries.length >= 256 || entries.filter(i => i.to === to || i.from === from).length >= 24 ||
        limited('invite:' + from, 20, 60000)) throw new HttpError(429, '邀请过多，请稍后重试');
    const keys = Object.fromEntries(members.map(name => [name, body.keys[name]]));
    const expiresAt = now + inviteTtl;
    const entry = { group, id, from, to, version, expiresAt, note, sealed, keys };
    saveNow({ ...db, invitations:{ ...db.invitations, [group]:entry } });
    changed(new Set([from, to, ...(active ? [active.to] : [])]));
    return { id, expiresAt };
  },

  'POST /api/groups/invites/resolve': async req => {
    const { group, id, action } = await readJson(req);
    const { username } = authUser(req);
    const entry = groupId(group) && db.invitations[group];
    if (!entry || entry.id !== id || entry.expiresAt <= Date.now() ||
        (username !== entry.from && username !== entry.to)) throw new HttpError(404, '群邀请已过期或不存在');
    if (!['accept','decline','cancel'].includes(action)) throw new HttpError(400, '未知邀请操作');
    if (username !== (action === 'cancel' ? entry.from : entry.to))
      throw new HttpError(403, '不能代替对方处理邀请');
    if (action !== 'accept') {
      const invitations = { ...db.invitations };
      delete invitations[group];
      saveNow({ ...db, invitations });
      changed([entry.from, entry.to]);
      return { ok:true };
    }
    const old = db.groups[group];
    const { from, to, version } = entry;
    if (!old || old.from !== from || old.version + 1 !== version || old.members.includes(to) || old.members.length >= 24)
      throw new HttpError(409, '群资料已更新，请重新邀请');
    const members = [...old.members, to].sort();
    checkKeys(entry.keys, members);
    const joined = Object.fromEntries(members.map(name => [name, name === to ? version : old.joined?.[name] ?? 1]));
    const policy = groupPolicy(old, from, members, old.admins || []);
    publishGroup({ group, members, joined, version, from, ...policy, ...entry.sealed });
    return { ok:true, group, version };
  },
};

// Two-session experimental MLS relay. No database entries or ordinary message IDs.
// Pending invitations are visible to the intended account. Accepting binds one login.
const liveRooms = new Map();
const liveConflict = () => new HttpError(409, '临时会话状态已变化');
function liveSide(room, user, session) {
  if (!room || room.expiresAt <= Date.now()) return -1;
  if (room.sessions[0] === session) return 0;
  if (room.sessions[1] === session || (!room.sessions[1] && room.users[1] === user)) return 1;
  return -1;
}
function liveView(w) {
  if (w.live == null) return;
  const rooms = [], stamps = [];
  for (const room of liveRooms.values()) {
    const side = liveSide(room, w.u, w.sessionKey);
    if (side < 0) continue;
    const { id, stage, expiresAt, streams } = room;
    stamps.push(room.stamp);
    rooms.push({ id, stage, expiresAt, side, peer:room.users[1-side],
      ...(room.signal?.to === side ? { box:room.signal.box } : {}),
      frames:streams[1-side].frames, acknowledged:streams[side].ack });
  }
  const cursor = stamps.join('.') || '-';
  if (w.live !== cursor) return { cursor, rooms, now:Date.now() };
}
function updateLive(room) {
  room.stamp = crypto.randomUUID();
  // Wake only the experimental feed. No Android alerts or ordinary sync revisions.
  for (const w of waiters) if (w.live != null && room.users.includes(w.u)) answer(w, false);
}
function endLive(room) {
  clearTimeout(room.timer);
  liveRooms.delete(room.id);
  updateLive(room);
}
function armLive(room, ttl) {
  clearTimeout(room.timer);
  room.expiresAt = Math.min(Date.now() + ttl, ...room.sessions.map(k => db.sessions[k].exp));
  room.timer = setTimeout(() => endLive(room), Math.max(0, room.expiresAt - Date.now())).unref();
}
function liveBusy(key) {
  for (const room of liveRooms.values()) if (room.sessions.includes(key)) return true;
  return false;
}
function liveSignal(box) {
  if (!box || typeof box.ct !== 'string' || box.ct.length > 16384)
    throw new HttpError(400, '临时会话握手无效');
  return ciphertext(box);
}
async function liveCommand(req) {
  authUser(req);
  const { id, action, to, keys, box, n, packet } = await readJson(req);
  const { username, sessionKey } = authUser(req);
  if (typeof id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id))
    throw new HttpError(400, '临时会话编号无效');
  if (action === 'invite') {
    if (!validUser(to) || to === username) throw new HttpError(404, '收件人不存在');
    checkKeys(keys, [username, to]);
    const signal = { to:1, box:liveSignal(box) };
    if (liveRooms.has(id) || liveBusy(sessionKey)) throw liveConflict();
    if (liveRooms.size >= 64 || [...liveRooms.values()].filter(r => r.users[1] === to && r.stage === 'invite').length >= 6 ||
        limited('live-invite:' + username, 10, 600000)) throw new HttpError(429, '临时会话繁忙，请稍后重试');
    const room = { id, stage:'invite', users:[username, to], sessions:[sessionKey], signal,
      streams:[0,1].map(() => ({ n:0, ack:0, frames:[] })) };
    liveRooms.set(id, room);
    armLive(room, 120000);
    updateLive(room);
    return { ok:true, expiresAt:room.expiresAt };
  }
  const room = liveRooms.get(id);
  const side = liveSide(room, username, sessionKey);
  if (side < 0) throw new HttpError(404, '临时会话已结束');
  if (action === 'close') {
    endLive(room);
    return { ok:true };
  }
  if (action === 'accept' || action === 'welcome') {
    if (action === 'accept' ? (side !== 1 || room.stage !== 'invite' || liveBusy(sessionKey))
      : (side !== 0 || room.stage !== 'accept')) throw liveConflict();
    checkKeys(keys, room.users);
    room.signal = { to:1-side, box:liveSignal(box) };
    room.stage = action;
    if (action === 'accept') {
      room.sessions.push(sessionKey);
      armLive(room, 60000);
    }
  } else if (action === 'send') {
    if (!Number.isSafeInteger(n) || n < 1 || n > 4096 || !isB64(packet) || packet.length > 12288 || b64len(packet) < 32)
      throw new HttpError(400, '临时密文格式或序号无效');
    const stream = room.streams[side];
    if (n === stream.n && stream.digest === sha256hex(packet)) return { ok:true, n };
    if (room.stage !== 'open' && !(room.stage === 'welcome' && side === 1) &&
        !(room.stage === 'confirm' && side === 0)) throw liveConflict();
    if (n !== stream.n + 1) throw liveConflict();
    if (stream.frames.length >= 16 || limited('live-send:' + username, 180, 60000))
      throw new HttpError(429, '请等待对方接收后再发送');
    stream.frames.push({ n, packet });
    stream.n = n;
    stream.digest = sha256hex(packet);
    if (room.stage === 'welcome') {
      delete room.signal;
      room.stage = 'confirm';
    } else if (room.stage === 'confirm') {
      room.stage = 'open';
      armLive(room, 30 * 60000);
    }
  } else if (action === 'ack') {
    const incoming = room.streams[1-side];
    if (!Number.isSafeInteger(n) || n < 1 || n > incoming.n) throw liveConflict();
    if (n <= incoming.ack) return { ok:true, n };
    incoming.ack = n;
    incoming.frames = incoming.frames.filter(f => f.n > n);
  } else throw new HttpError(400, '临时会话操作无效');
  updateLive(room);
  return { ok:true, ...(action === 'send' || action === 'ack' ? { n } : {}), expiresAt:room.expiresAt };
}

const sessionRoutes = {
  'GET /api/sessions': async req => {
    const me = authUser(req);
    const now = Date.now();
    const sessions = [];
    for (const [key, s] of Object.entries(db.sessions)) {
      if (!activeSession(s, now) || s.u !== me.username) continue;
      sessions.push({ id: sessionHandle(key), current: key === me.sessionKey,
        device: s.device || '旧版客户端', createdAt: s.createdAt || null, expiresAt: s.exp });
    }
    sessions.sort((a,b) => Number(b.current) - Number(a.current) || b.expiresAt - a.expiresAt);
    return { sessions };
  },
  'POST /api/sessions/revoke': async req => {
    authUser(req);
    const { id, others, auth } = await readJson(req);
    const me = authUser(req);
    const one = typeof id === 'string' && /^[a-f0-9]{32}$/.test(id) && others === undefined;
    if (!one && !(others === true && id === undefined)) throw new HttpError(400, '请选择要退出的其他会话');
    await reauthenticate(me, auth);
    authUser(req); // The requesting session may have ended during verification.
    const keys = new Set();
    for (const [key, s] of Object.entries(db.sessions)) {
      if (key === me.sessionKey || s.u !== me.username) continue;
      if (others || id === sessionHandle(key)) keys.add(key);
    }
    if (one && !keys.size) throw new HttpError(404, '该会话不存在或已退出');
    if (keys.size) endSessions(keys);
    return { revoked: keys.size };
  },
};

// ---------------- 路由 ----------------
const routes = {
  'GET /api/health': async () => ({ ok: true, time: Date.now() }),

  'GET /api/config': async () => ({ inviteRequired: !!CFG.invite, retentionDays: CFG.retentionDays, chunkSize, maxAttachmentBytes, uploadCheckpoints:true, groupLeave:true, groupModeration:true, groupInvites:true, experimentalMls:CFG.experimentalMls }),
  ...(CFG.experimentalMls ? { 'POST /api/live':liveCommand } : {}),

  'POST /api/register': async (req) => {
    const ip = clientIp(req);
    if (limited('reg:' + ip, 10, 3600_000)) throw new HttpError(429, '注册过于频繁，请稍后再试');
    const { username, auth, pubKey, invite } = await readJson(req);
    if (CFG.invite && !sameSecret(invite, CFG.invite)) throw new HttpError(403, '邀请码错误');
    if (typeof username !== 'string' || !USERNAME_RE.test(username))
      throw new HttpError(400, '用户名需为 3-32 位小写字母/数字/._-，且以字母或数字开头');
    if (!isB64(auth, 32)) throw new HttpError(400, 'auth 格式错误');
    const pk = normalizePubJwk(pubKey);
    if (!pk) throw new HttpError(400, '公钥格式错误（需要 P-256 JWK 公钥）');
    if (Object.hasOwn(db.users, username)) throw new HttpError(409, '用户名已被占用');
    const salt = crypto.randomBytes(16).toString('base64');
    const hash = (await hashAuth(auth, salt)).toString('base64');
    // Two registrations can pass the initial check before either hash finishes.
    if (Object.hasOwn(db.users, username)) throw new HttpError(409, '用户名已被占用');
    const now = Date.now();
    const user = { username, salt, hash, pubKey: pk, createdAt: now, keyUpdatedAt: now };
    saveNow({ ...db, users: { ...db.users, [username]: user } });
    directoryChanged();
    return { ok: true, user: publicUser(db.users[username]) };
  },

  'POST /api/login': async (req) => {
    const ip = clientIp(req);
    const { username, auth } = await readJson(req);
    if (typeof username !== 'string' || username.length > 64 || !isB64(auth, 32)) throw new HttpError(400, '参数错误');
    const lk = 'login:' + ip + ':' + username;
    const uk = 'loginuser:' + username;
    if (limited('loginip:' + ip, 30, 600_000) || limited(lk, 8, 600_000) || isLimited(uk, 24, 600_000))
      throw new HttpError(429, '尝试次数过多，请 10 分钟后再试');
    const u = validUser(username) && db.users[username];
    // 用户不存在时也做一次 scrypt，避免通过耗时判断用户是否存在
    const salt = u ? u.salt : 'AAAAAAAAAAAAAAAAAAAAAA==';
    const h = await hashAuth(auth, salt);
    const ok = u && crypto.timingSafeEqual(h, Buffer.from(u.hash, 'base64'));
    if (!ok) {
      recordHit(uk, 600_000);
      throw new HttpError(401, '用户名或口令错误');
    }
    if (db.users[username] !== u) throw new HttpError(409, '验证期间密钥已更换，请重新登录');
    resetLimit(lk);
    resetLimit(uk);
    const token = crypto.randomBytes(32).toString('base64url');
    const createdAt = Date.now();
    const session = { u: username, createdAt, exp: createdAt + CFG.sessionTtlMs, device: deviceName(req) };
    saveNow({ ...db, sessions: { ...db.sessions, [sha256hex(token)]: session } });
    return { token, user: publicUser(u) };
  },

  'POST /api/logout': async (req) => {
    const me = authUser(req);
    endSessions(new Set([me.sessionKey]));
    return { ok: true };
  },

  'GET /api/me': async (req) => publicUser(db.users[authUser(req).username]),

  // 公钥目录
  'GET /api/users': async (req) => {
    authUser(req);
    return { users: Object.values(db.users).map(publicUser) };
  },

  // 替换自己的公钥（换设备/丢失本地密钥时），需要再次提供口令认证值
  'PUT /api/keys': async (req) => {
    authUser(req);
    const { auth, pubKey, previous } = await readJson(req);
    const me = authUser(req);
    await reauthenticate(me, auth, 401);
    authUser(req);
    const u = db.users[me.username];
    const pk = normalizePubJwk(pubKey);
    if (!pk) throw new HttpError(400, '公钥格式错误');
    if (previous !== undefined && previous !== u.pubKey.x + '.' + u.pubKey.y)
      throw new HttpError(409, '密钥已在其他设备更新，请重新登录');
    if (pk.x === u.pubKey.x && pk.y === u.pubKey.y) return { ok: true, user: publicUser(u) };
    const updated = { ...u, pubKey: pk, keyUpdatedAt: Date.now() };
    const removed = new Set(Object.keys(db.sessions).filter(key =>
      key !== me.sessionKey && db.sessions[key].u === me.username));
    const invitations = { ...db.invitations };
    for (const entry of Object.values(invitations)) {
      if (Object.hasOwn(entry.keys, me.username)) delete invitations[entry.group];
    }
    endSessions(removed, { ...db, invitations, users: { ...db.users, [me.username]: updated } });
    closeAlert(alertSessions.get(me.sessionKey));
    for (const room of liveRooms.values()) if (room.users.includes(me.username)) endLive(room);
    for (const [id, item] of deviceLinks) if (item.username === me.username) removeLink(id);
    directoryChanged();
    return { ok: true, user: publicUser(updated) };
  },

  ...sessionRoutes,
  ...alertRoutes,
  ...inviteRoutes,
  ...linkRoutes,
  ...attachmentRoutes,

  // 群主创建 / 更新成员。每次更新必须提交新版本和新的加密群名。
  'PUT /api/groups': async (req) => {
    const body = await readJson(req);
    const { username } = authUser(req);
    const { group, members, version } = body;
    if (!groupId(group) || !Array.isArray(members) || members.length < 2 || members.length > 24 ||
        !members.includes(username) || members.some((n,i) => !validUser(n) || (i && n <= members[i-1])))
      throw new HttpError(400, '群成员须为 2–24 位不同用户');
    const old = db.groups[group];
    if (old && old.from !== username) throw new HttpError(403, '仅群主可以修改成员');
    if (!old) {
      const existing = Object.values(db.groups);
      if (existing.length >= 2048) throw new HttpError(503, '群聊数量已达服务上限');
      if (existing.filter(g => g.from === username).length >= 64)
        throw new HttpError(429, '创建的群聊数量已达上限');
    }
    if (version !== (old?.version || 0) + 1) throw new HttpError(409, '群资料已更新，请重新打开');
    if (body.admins === undefined && old?.admins?.length)
      throw new HttpError(409, '请使用支持管理员的客户端编辑此群');
    const policy = groupPolicy(old, username, members, body.admins === undefined ? [] : body.admins);
    if (limited('groups:' + username, 20, 60000)) throw new HttpError(429, '操作过于频繁');
    // Older databases lack join versions. Their original boxes still gate access.
    const joined = Object.fromEntries(members.map(name => [name,
      old?.members.includes(name) ? old.joined?.[name] ?? 1 : version]));
    const updated = { group, members, joined, version, from:username, ...policy, ...groupCipher(body, members) };
    publishGroup(updated);
    return { group, version };
  },

  'PUT /api/groups/mute': async req => {
    const { group, version, moderationVersion, member, muted } = await readJson(req);
    const { username } = authUser(req);
    const old = groupId(group) && db.groups[group];
    if (!old || !old.members.includes(username)) throw new HttpError(404, '群聊不存在');
    if (old.from !== username && !old.admins?.includes(username))
      throw new HttpError(403, '仅群主和管理员可以操作');
    if (version !== old.version || moderationVersion !== (old.moderationVersion || 0))
      throw new HttpError(409, '群权限已变化，请刷新后重试');
    if (typeof muted !== 'boolean' || !old.members.includes(member)) throw new HttpError(400, '无效的群成员或操作');
    if (member === old.from || old.admins?.includes(member))
      throw new HttpError(403, '只能对普通成员设置禁言');
    if (limited('mute:' + username, 60, 60000)) throw new HttpError(429, '操作过于频繁');
    const list = new Set(old.muted);
    if (muted === list.has(member)) return { moderationVersion };
    if (muted) list.add(member);
    else list.delete(member);
    const updated = { ...old, muted:[...list].sort(), moderationVersion:moderationVersion + 1 };
    saveNow({ ...db, groups:{ ...db.groups, [group]:updated } });
    changed(old.members);
    return { moderationVersion:updated.moderationVersion };
  },

  'POST /api/groups/leave': async req => {
    const body = await readJson(req);
    const { username } = authUser(req);
    const { group, version } = body;
    const old = groupId(group) && db.groups[group];
    if (!old || !old.members.includes(username)) throw new HttpError(404, '群聊不存在');
    if (old.from === username) throw new HttpError(403, '群主不能直接退群');
    if (version !== old.version + 1) throw new HttpError(409, '群资料已更新，请重新打开');
    const members = old.members.filter(name => name !== username);
    const leave = { from:username, version, ...groupCipher(body, members) };
    // Only the authenticated user is removed. The original title and each departure
    // remain independently verifiable until the owner publishes a fresh profile.
    const withoutUser = boxes => boxes.filter(box => box.to !== username);
    const leaves = (old.leaves || []).map(entry => ({ ...entry, boxes:withoutUser(entry.boxes) }));
    leaves.push(leave);
    const joined = Object.fromEntries(members.map(name => [name, old.joined?.[name] ?? 1]));
    const policy = groupPolicy(old, old.from, members, (old.admins || []).filter(name => name !== username));
    const updated = { ...old, version, members, joined, ...policy, boxes:withoutUser(old.boxes), leaves };
    publishGroup(updated);
    return { ok:true };
  },

  'POST /api/read': async (req) => {
    const { id } = await readJson(req);
    const { username } = authUser(req);
    const m = byPosition.get(id);
    if (!m || m.recalledId || m.from === username || !includesUser(m, username)) throw new HttpError(404, '消息不存在');
    const thread = receiptThread(m);
    const positions = db.reads[thread] ??= {};
    if (id > (positions[username] || 0)) {
      positions[username] = id;
      save();
      changed(m.group ? participants(m).filter(name => currentMember(m, name)) : [m.from,m.to]);
    }
    return { ok: true };
  },

  'POST /api/messages/recall': async (req) => {
    const { id, clientId } = await readJson(req);
    const { username } = authUser(req);
    const m = byPosition.get(id);
    if (!m || m.from !== username || m.clientId !== clientId || !includesUser(m, username))
      throw new HttpError(404, '消息不存在或不可撤回');
    if (m.recalledId) return forUser(m, username);
    if (Date.now() - m.ts > CFG.recallWindowMs) throw new HttpError(409, '已超过两分钟撤回期限');

    // Keep the original display position, but advance the poll cursor even for clients
    // that already received the old ciphertext. Never copy keys or file IDs into the event.
    const event = { id: db.nextId, recalledId: id, from: m.from, ts: m.ts, clientId,
      ...(m.group ? { group: m.group, version: m.version, boxes: m.boxes.map(({ to }) => ({ to })) } : { to: m.to }) };
    const messages = db.messages.filter(x => x !== m);
    messages.push(event);
    saveNow({ ...db, messages, nextId: db.nextId + 1 });
    byPosition.set(id, event);
    if (m.file && filePattern.test(m.file)) {
      // An open download can delay physical deletion. The message no longer authorizes
      // a download and the regular orphan cleanup will retry.
      try { fs.rmSync(filePath(m.file), { force: true }); }
      catch (err) { console.error('撤回附件清理失败', err.code); }
    }
    notify(participants(event));
    return forUser(event, username);
  },

  'POST /api/messages': async (req) => {
    const body = await readJson(req);
    const { username: from } = authUser(req);
    const { to, file, clientId, group, version } = body;
    if (clientId !== undefined) {
      if (typeof clientId !== 'string' || !filePattern.test(clientId)) throw new HttpError(400, '消息编号无效');
      const old = committedMessage(from, clientId);
      if (old) {
        if (old.recalledId) {
          const err = new HttpError(409, '该消息已撤回');
          err.code = 'MESSAGE_RECALLED';
          throw err;
        }
        if (old.ct !== body.ct || old.iv !== body.iv || old.salt !== body.salt ||
            old.to !== to || old.group !== group || old.file !== file ||
            old.version !== version || !isDeepStrictEqual(old.boxes, body.boxes))
          throw new HttpError(409, '重复消息编号');
        return { id: old.id, ts: old.ts };
      }
    }
    if (limited('send:' + from, 120, 60000)) throw new HttpError(429, '发送过于频繁');
    let payload;
    if (group !== undefined) {
      const g = groupId(group) && db.groups[group];
      if (!g || !g.members.includes(from)) throw new HttpError(403, '不在该群中');
      if (g.muted?.includes(from)) throw Object.assign(new HttpError(403, '你已被本群禁言'), { code:'GROUP_MUTED' });
      if (!clientId || version !== g.version) throw new HttpError(409, '群成员已更新，请重新发送');
      if (g.members.length < 2) throw new HttpError(409, '请先添加群成员');
      payload = { group, version, ...groupCipher(body, g.members) };
    } else {
      if (!validUser(to) || to === from) throw new HttpError(404, '收件人不存在');
      if (clientId || body.keys) checkKeys(body.keys, [from, to]);
      payload = { to, ...ciphertext(body) };
    }
    if (file !== undefined) {
      const upload = uploads.get(file);
      if (upload?.username !== from || uploadExpired(upload) ||
          (upload.clientId ? !upload.busy && !hasUploadPrefix(file, upload) : !fs.existsSync(filePath(file)))) {
        throw uploadError('UPLOAD_EXPIRED', '附件已过期，请重新发送');
      }
      if (upload.clientId && (upload.clientId !== clientId || upload.busy || upload.offset !== upload.size))
        throw uploadError('UPLOAD_INCOMPLETE', '请完成当前消息的附件上传');
      if (upload.fileVersion === 2) payload.fileVersion = 2;
    }
    const m = { id: db.nextId++, from, ts: Date.now(), ...payload, clientId, file };
    db.messages.push(m);
    try { saveNow(); } catch (err) { db.messages.pop(); db.nextId--; throw err; }
    byPosition.set(m.id, m);
    forgetUpload(file);
    notify(participants(m));
    return { id: m.id, ts: m.ts };
  },

  'GET /api/messages': async (req, res, url) => {
    const { username: u, sessionKey } = authUser(req);
    const since = Math.max(0, Number(url.searchParams.get('since')) || 0);
    const wait = Math.min(CFG.longPollMaxSec, Math.max(0, Number(url.searchParams.get('wait')) || 0));
    const w = { u, sessionKey, since, req, res, rev: url.searchParams.get('revision'),
      live: CFG.experimentalMls && url.searchParams.has('revision') ? url.searchParams.get('live') : null,
      recalls: url.searchParams.has('revision') && url.searchParams.get('recalls') === '1' };
    if (answer(w, !wait)) return;
    let sessionWaiters = 0, userWaiters = 0;
    for (const active of waiters) {
      if (active.sessionKey === sessionKey) sessionWaiters++;
      if (active.u === u) userWaiters++;
    }
    if (waiters.size >= 1024) throw new HttpError(503, '长轮询服务繁忙，请稍后再试');
    if (sessionWaiters >= 6 || userWaiters >= 32) throw new HttpError(429, '长轮询连接过多，请稍后再试');
    w.timer = setTimeout(() => answer(w, true), wait * 1000);
    waiters.add(w);
    res.on('close', () => { clearTimeout(w.timer); waiters.delete(w); });
  },
};

// ---------------- 静态文件 ----------------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};
async function serveStatic(req, res, pathname) {
  if (pathname === '/') pathname = '/index.html';
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return send(res, 400, { error: '路径错误' }); }
  const file = path.join(CFG.publicDir, path.normalize(rel));
  if (!file.startsWith(CFG.publicDir + path.sep)) return send(res, 403, { error: '禁止访问' });
  let target, stat;
  try {
    target = await fs.promises.realpath(file);
    if (!insidePublic(target)) return send(res, 403, { error:'禁止访问' });
    stat = await fs.promises.stat(target);
  } catch { return send(res, 404, { error:'未找到' }); }
  if (!stat.isFile()) return send(res, 404, { error:'未找到' });
  res.writeHead(200, {
    ...SEC_HEADERS,
    'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
    'Content-Length': stat.size,
    'Cache-Control': 'no-cache',
  });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(target).on('error', () => res.destroy()).pipe(res);
}

// ---------------- 服务器 ----------------
const server = http.createServer(async (req, res) => {
  try {
    let url;
    try { url = new URL(req.url, 'http://x'); }
    catch { throw new HttpError(400, '路径错误'); }
    const handler = routes[req.method + ' ' + url.pathname];
    if (handler) {
      const out = await handler(req, res, url);
      if (out !== undefined) send(res, 200, out);
    } else if (url.pathname.startsWith('/api/')) {
      send(res, 404, { error: '接口不存在' });
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      await serveStatic(req, res, url.pathname);
    } else {
      send(res, 405, { error: '方法不允许' });
    }
  } catch (e) {
    if (e instanceof HttpError) {
      if (!res.headersSent) send(res, e.status, { error: e.message, code: e.code });
    } else {
      console.error(e);
      if (!res.headersSent) send(res, 500, { error: '服务器内部错误' });
    }
  }
});

server.headersTimeout = 15_000;
server.requestTimeout = 180_000;

// 定期清理：过期会话、超过保留期的离线密文
// This timestamp is a client hint only. The configured lifetime, never the
// stored hint, controls deletion. Remember the boundary across policy changes.
let historyBefore = Number.isSafeInteger(db.historyBefore) && db.historyBefore > 0 && db.historyBefore <= Date.now() &&
  db.messages.every(m => m.ts >= db.historyBefore) ? db.historyBefore : 0;
function housekeeping() {
  const now = Date.now();
  let dirty = false;
  for (const [k, s] of Object.entries(db.sessions)) {
    if (activeSession(s, now)) continue;
    delete db.sessions[k];
    dirty = true;
  }
  const expired = new Set(), affected = new Set();
  if (CFG.retentionDays > 0) {
    const cutoff = Math.ceil(now - CFG.retentionDays * 86400_000);
    const before = db.messages.length;
    db.messages = db.messages.filter(m => {
      if (m.ts >= cutoff) return true;
      byPosition.delete(m.recalledId ?? m.id);
      if (m.file) expired.add(m.file);
      for (const user of participants(m)) {
        if (!m.group || currentMember(m, user)) affected.add(user);
      }
      return false;
    });
    historyBefore = Math.max(historyBefore, cutoff);
    if (db.messages.length !== before) {
      db.historyBefore = historyBefore;
      dirty = true;
    }
  }
  for (const [thread, positions] of Object.entries(db.reads)) {
    for (const [name, id] of Object.entries(positions)) {
      // A restored position must belong to this conversation and still be
      // visible to the reader. Recalls retain the original display position.
      const m = byPosition.get(id);
      if (!m || receiptThread(m) !== thread || m.from === name || !includesUser(m, name)) {
        delete positions[name];
        dirty = true;
        // Expiry already queued the original audience above. Notifying the
        // whole group here would wake newly joined members for hidden history.
      }
    }
    if (!Object.keys(positions).length) delete db.reads[thread];
  }
  if (dirty) {
    // Keep expired content inaccessible while persisting the deletion again.
    try { saveNow(); }
    catch (err) { save(); throw err; }
    finally { if (affected.size) changed(affected); }
  }
  const linked = new Set(db.messages.map(m => m.file).filter(Boolean));
  // A missing ciphertext must not leave its in-memory session and checkpoint
  // behind indefinitely. Keep the same busy and linked-file guards for both.
  const candidates = new Set(fs.readdirSync(fileDir));
  for (const id of uploads.keys()) candidates.add(id);
  for (const id of candidates) {
    if (!filePattern.test(id) || linked.has(id) || uploads.get(id)?.busy) continue;
    try {
      const upload = uploads.get(id);
      const stale = upload ? uploadExpired(upload, now) : fs.statSync(filePath(id)).mtimeMs <= now - uploadTTL;
      if (expired.has(id) || stale) {
        fs.rmSync(filePath(id), { force: true });
        forgetUpload(id);
      }
    } catch (err) {
      console.error('附件清理失败', id, err);
    }
  }
}
function runHousekeeping() {
  try { housekeeping(); }
  catch (err) { console.error('定期清理失败', err); }
}
function pruneInvitations() {
  try { expireInvites(); }
  catch (err) { console.error('过期群邀请清理失败', err); }
}
if (parentPort && workerData?.checkUpgrade) {
  // Only tools/backup.mjs launches this worker, on its verified scratch copy.
  expireInvites();
  housekeeping();
  saveNow();
  // Report only the state actually admitted by startup, within this process.
  parentPort.postMessage({ checked:true, maxAttachmentBytes,
    resumed:new Map([...uploads].map(([id, upload]) => [id, upload.offset])) });
} else {
  pruneInvitations();
  setInterval(pruneInvitations, 60_000).unref();
  runHousekeeping();
  setInterval(runHousekeeping, 3600_000).unref();

  server.listen(CFG.port, CFG.host, () => {
    console.log(`[qclb-chat] listening on http://${CFG.host}:${server.address().port}  data=${CFG.dataDir}` +
      (CFG.invite ? '  (注册需要邀请码)' : ''));
  });
}
