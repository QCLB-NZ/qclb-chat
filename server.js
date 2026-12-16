// QCLB 端到端加密聊天 —— 服务端（M1 原型）
// 单文件、零第三方依赖、JSON 落盘。
// 服务器职责：账号认证、公钥目录、密文存储与转发（长轮询）、离线缓存。
// 服务器永远拿不到：消息明文、用户私钥、用户原始口令（客户端只发送 PBKDF2 派生出的认证值）。

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------- 配置（环境变量） ----------------
const CFG = {
  host: process.env.HOST || '127.0.0.1',
  port: Number(process.env.PORT || 8787),
  dataDir: path.resolve(process.env.QCLB_DATA_DIR || path.join(__dirname, 'data')),
  publicDir: path.join(__dirname, 'public'),
  invite: process.env.QCLB_INVITE || '',               // 非空则注册需要邀请码
  trustProxy: process.env.QCLB_TRUST_PROXY === '1',     // 在 nginx 后面时设为 1，读取 X-Real-IP
  retentionDays: Number(process.env.QCLB_RETENTION_DAYS || 30),
  sessionTtlMs: Number(process.env.QCLB_SESSION_DAYS || 7) * 86400_000,
  maxBody: 64 * 1024,
  maxCiphertextB64: 48 * 1024,
  longPollMaxSec: 30,
};

// ---------------- 存储 ----------------
const DB_FILE = path.join(CFG.dataDir, 'db.json');
fs.mkdirSync(CFG.dataDir, { recursive: true });

/** @type {{users:Object<string,any>, sessions:Object<string,any>, messages:any[], nextId:number}} */
let db = { users: {}, sessions: {}, messages: [], nextId: 1 };
if (fs.existsSync(DB_FILE)) {
  db = { ...db, ...JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) };
}

let saveTimer = null;
function saveNow() {
  clearTimeout(saveTimer); saveTimer = null;
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db));
  fs.renameSync(tmp, DB_FILE); // 原子替换，防止写一半断电
}
function save() {
  if (!saveTimer) saveTimer = setTimeout(saveNow, 200);
}
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { try { if (saveTimer) saveNow(); } finally { process.exit(0); } });
}

// ---------------- 工具 ----------------
const USERNAME_RE = /^[a-z0-9][a-z0-9_.-]{2,31}$/;
const B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const B64URL_RE = /^[A-Za-z0-9_-]+$/;

const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex');
const b64len = (s) => Buffer.from(s, 'base64').length;
const isB64 = (s, bytes) => typeof s === 'string' && B64_RE.test(s) && (bytes == null || b64len(s) === bytes);

function hashAuth(authB64, saltB64) {
  // 客户端已做 PBKDF2(310k)，这里再做一次 scrypt：即使数据库泄露也无法直接拿 auth 值登录
  return crypto.scryptSync(Buffer.from(authB64, 'base64'), Buffer.from(saltB64, 'base64'), 32,
    { N: 16384, r: 8, p: 1 }).toString('base64');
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

function clientIp(req) {
  if (CFG.trustProxy) {
    const h = req.headers['x-real-ip'] || (req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (h) return h;
  }
  return req.socket.remoteAddress || '?';
}

// 简单的失败计数限流（内存）
const limiter = new Map();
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
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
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
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > CFG.maxBody) { reject(new HttpError(413, '请求体过大')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new HttpError(400, 'JSON 格式错误')); }
    });
    req.on('error', reject);
  });
}

function authUser(req) {
  const m = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization || '');
  if (!m) throw new HttpError(401, '未登录');
  const key = sha256hex(m[1]); // 数据库里只存 token 的哈希
  const s = db.sessions[key];
  if (!s || s.exp < Date.now() || !db.users[s.u]) {
    if (s) { delete db.sessions[key]; save(); }
    throw new HttpError(401, '登录已过期');
  }
  return { username: s.u, sessionKey: key };
}

const publicUser = (u) => ({ username: u.username, pubKey: u.pubKey, keyUpdatedAt: u.keyUpdatedAt });

// ---------------- 长轮询等待者 ----------------
/** @type {Set<{u:string, since:number, res:any, timer:any}>} */
const waiters = new Set();

function messagesFor(username, since, limit = 200) {
  const out = [];
  // messages 按 id 递增，从尾部往前找到 since 之后的部分
  let i = db.messages.length - 1;
  while (i >= 0 && db.messages[i].id > since) i--;
  for (let j = i + 1; j < db.messages.length && out.length < limit; j++) {
    const m = db.messages[j];
    if (m.to === username || m.from === username) out.push(m);
  }
  return out;
}

function notify(usernames) {
  for (const w of [...waiters]) {
    if (!usernames.includes(w.u)) continue;
    const msgs = messagesFor(w.u, w.since);
    if (!msgs.length) continue;
    clearTimeout(w.timer); waiters.delete(w);
    send(w.res, 200, { messages: msgs });
  }
}

// ---------------- 路由 ----------------
const routes = {
  'GET /api/health': async () => ({ ok: true, time: Date.now() }),

  'GET /api/config': async () => ({ inviteRequired: !!CFG.invite, retentionDays: CFG.retentionDays }),

  'POST /api/register': async (req) => {
    const ip = clientIp(req);
    if (limited('reg:' + ip, 10, 3600_000)) throw new HttpError(429, '注册过于频繁，请稍后再试');
    const { username, auth, pubKey, invite } = await readJson(req);
    if (CFG.invite && invite !== CFG.invite) throw new HttpError(403, '邀请码错误');
    if (typeof username !== 'string' || !USERNAME_RE.test(username))
      throw new HttpError(400, '用户名需为 3-32 位小写字母/数字/._-，且以字母或数字开头');
    if (!isB64(auth, 32)) throw new HttpError(400, 'auth 格式错误');
    const pk = normalizePubJwk(pubKey);
    if (!pk) throw new HttpError(400, '公钥格式错误（需要 P-256 JWK 公钥）');
    if (db.users[username]) throw new HttpError(409, '用户名已被占用');
    const salt = crypto.randomBytes(16).toString('base64');
    const now = Date.now();
    db.users[username] = { username, salt, hash: hashAuth(auth, salt), pubKey: pk, createdAt: now, keyUpdatedAt: now };
    save();
    return { ok: true, user: publicUser(db.users[username]) };
  },

  'POST /api/login': async (req) => {
    const ip = clientIp(req);
    const { username, auth } = await readJson(req);
    if (typeof username !== 'string' || !isB64(auth, 32)) throw new HttpError(400, '参数错误');
    const lk = 'login:' + ip + ':' + username;
    if (limited('loginip:' + ip, 30, 600_000) || limited(lk, 8, 600_000))
      throw new HttpError(429, '尝试次数过多，请 10 分钟后再试');
    const u = db.users[username];
    // 用户不存在时也做一次 scrypt，避免通过耗时判断用户是否存在
    const salt = u ? u.salt : 'AAAAAAAAAAAAAAAAAAAAAA==';
    const h = Buffer.from(hashAuth(auth, salt), 'base64');
    const ok = u && crypto.timingSafeEqual(h, Buffer.from(u.hash, 'base64'));
    if (!ok) throw new HttpError(401, '用户名或口令错误');
    resetLimit(lk);
    const token = crypto.randomBytes(32).toString('base64url');
    db.sessions[sha256hex(token)] = { u: username, exp: Date.now() + CFG.sessionTtlMs, ip };
    save();
    return { token, user: publicUser(u) };
  },

  'POST /api/logout': async (req) => {
    const me = authUser(req);
    delete db.sessions[me.sessionKey]; save();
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
    const me = authUser(req);
    const { auth, pubKey } = await readJson(req);
    const u = db.users[me.username];
    if (!isB64(auth, 32) || !crypto.timingSafeEqual(
      Buffer.from(hashAuth(auth, u.salt), 'base64'), Buffer.from(u.hash, 'base64')))
      throw new HttpError(401, '口令验证失败');
    const pk = normalizePubJwk(pubKey);
    if (!pk) throw new HttpError(400, '公钥格式错误');
    u.pubKey = pk; u.keyUpdatedAt = Date.now();
    save();
    return { ok: true, user: publicUser(u) };
  },

  // 发送密文
  'POST /api/messages': async (req) => {
    const me = authUser(req);
    if (limited('send:' + me.username, 120, 60_000)) throw new HttpError(429, '发送过于频繁');
    const { to, salt, iv, ct } = await readJson(req);
    if (typeof to !== 'string' || !db.users[to]) throw new HttpError(404, '收件人不存在');
    if (!isB64(salt, 16) || !isB64(iv, 12)) throw new HttpError(400, 'salt/iv 格式错误');
    if (!isB64(ct) || ct.length > CFG.maxCiphertextB64 || b64len(ct) < 16) throw new HttpError(400, '密文格式错误或过大');
    const m = { id: db.nextId++, from: me.username, to, ts: Date.now(), salt, iv, ct };
    db.messages.push(m);
    save();
    notify([to, me.username]);
    return { id: m.id, ts: m.ts };
  },

  // 拉取密文（长轮询）：GET /api/messages?since=<id>&wait=<秒>
  'GET /api/messages': async (req, res, url) => {
    const me = authUser(req);
    const since = Math.max(0, parseInt(url.searchParams.get('since') || '0', 10) || 0);
    const wait = Math.min(CFG.longPollMaxSec, Math.max(0, parseInt(url.searchParams.get('wait') || '0', 10) || 0));
    const msgs = messagesFor(me.username, since);
    if (msgs.length || !wait) return { messages: msgs };
    // 挂起等待新消息
    const w = { u: me.username, since, res, timer: null };
    w.timer = setTimeout(() => { waiters.delete(w); send(res, 200, { messages: [] }); }, wait * 1000);
    waiters.add(w);
    req.on('close', () => { clearTimeout(w.timer); waiters.delete(w); });
    return undefined; // 已接管响应
  },
};

// ---------------- 静态文件 ----------------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
};
function serveStatic(req, res, pathname) {
  if (pathname === '/') pathname = '/index.html';
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { return send(res, 400, { error: '路径错误' }); }
  const file = path.join(CFG.publicDir, path.normalize(rel));
  if (!file.startsWith(CFG.publicDir + path.sep)) return send(res, 403, { error: '禁止访问' });
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, { error: '未找到' });
    res.writeHead(200, {
      ...SEC_HEADERS,
      'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-cache',
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

// ---------------- 服务器 ----------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const handler = routes[req.method + ' ' + url.pathname];
  try {
    if (handler) {
      const out = await handler(req, res, url);
      if (out !== undefined) send(res, 200, out);
    } else if (url.pathname.startsWith('/api/')) {
      send(res, 404, { error: '接口不存在' });
    } else if (req.method === 'GET' || req.method === 'HEAD') {
      serveStatic(req, res, url.pathname);
    } else {
      send(res, 405, { error: '方法不允许' });
    }
  } catch (e) {
    if (e instanceof HttpError) {
      if (!res.headersSent) send(res, e.status, { error: e.message });
    } else {
      console.error(e);
      if (!res.headersSent) send(res, 500, { error: '服务器内部错误' });
    }
  }
});

// 定期清理：过期会话、超过保留期的离线密文
function housekeeping() {
  const now = Date.now();
  let changed = false;
  for (const [k, s] of Object.entries(db.sessions)) if (s.exp < now) { delete db.sessions[k]; changed = true; }
  if (CFG.retentionDays > 0) {
    const cutoff = now - CFG.retentionDays * 86400_000;
    const before = db.messages.length;
    db.messages = db.messages.filter((m) => m.ts >= cutoff);
    if (db.messages.length !== before) changed = true;
  }
  if (changed) save();
}
housekeeping();
setInterval(housekeeping, 3600_000).unref();

server.listen(CFG.port, CFG.host, () => {
  console.log(`[qclb-chat] listening on http://${CFG.host}:${CFG.port}  data=${CFG.dataDir}` +
    (CFG.invite ? '  (注册需要邀请码)' : ''));
});
