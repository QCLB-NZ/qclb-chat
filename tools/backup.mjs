// Run on stopped data or on a consistent filesystem snapshot. No production API or credentials.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { isDeepStrictEqual } from 'node:util';
import { fileURLToPath } from 'node:url';

class CheckError extends Error {}
function requireCheck(condition, message) {
  if (!condition) throw new CheckError(message);
}
function directory(root) {
  requireCheck(fs.lstatSync(root).isDirectory(), '目录无效或为符号链接');
  return fs.realpathSync(root);
}
function requireOutside(root, child) {
  const rel = path.relative(root, child);
  requireCheck(rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel), '目标目录必须在源目录之外');
}
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function hashFile(file, remaining = Infinity) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const hash = createHash('sha256');
    const bytes = Buffer.alloc(65536);
    while (remaining > 0) {
      const count = fs.readSync(fd, bytes, 0, Math.min(bytes.length, remaining));
      if (!count) break;
      hash.update(bytes.subarray(0, count));
      remaining -= count;
    }
    requireCheck(remaining === Infinity || remaining === 0, '附件短于已确认的断点');
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

// Never trust path strings parsed from a manifest. Walk the real tree instead.
function inventory(root, destination) {
  const items = [];
  function walk(relative) {
    const dir = path.join(root, relative);
    for (const name of fs.readdirSync(dir).sort()) {
      const key = relative ? relative + '/' + name : name;
      const src = path.join(root, key);
      const dest = destination && path.join(destination, key);
      const stat = fs.lstatSync(src);
      if (stat.isDirectory()) {
        items.push({ path:key, dir:true });
        if (dest) fs.mkdirSync(dest, { mode:0o700 });
        walk(key);
      } else {
        requireCheck(stat.isFile(), '不接受符号链接或特殊文件');
        items.push({ path:key, size:stat.size, sha256:hashFile(src) });
        if (dest) {
          fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
          fs.chmodSync(dest, 0o600);
          fs.utimesSync(dest, stat.atime, stat.mtime);
        }
      }
    }
  }
  walk('');
  return items;
}

const record = value => value && typeof value === 'object' && !Array.isArray(value);
function database(root, files) {
  const sizes = new Map(files.filter(f => !f.dir).map(f => [f.path, f.size]));
  requireCheck(sizes.has('db.json'), '缺少 db.json');
  let db;
  try { db = JSON.parse(fs.readFileSync(path.join(root, 'db.json'), 'utf8')); }
  catch { throw new CheckError('无法读取数据库 JSON'); }
  requireCheck(record(db) && record(db.users) && record(db.sessions) && Array.isArray(db.messages) &&
    ['groups','reads','invitations'].every(k => db[k] === undefined || record(db[k])), '数据库结构不受支持');
  const retryIds = new Set();
  let previous = 0;
  const used = new Set();
  for (const m of db.messages) {
    requireCheck(record(m) && Number.isSafeInteger(m.id) && m.id > previous && Number.isFinite(m.ts) &&
      Object.hasOwn(db.users, m.from) && (m.group ? Object.hasOwn(db.groups || {}, m.group) : Object.hasOwn(db.users, m.to)),
      '消息顺序、时间或引用无效');
    // Only an absent pair represents a message without an attachment.
    if (m.file !== undefined || m.fileVersion !== undefined)
      requireCheck(typeof m.file === 'string' && /^[a-f0-9-]{36}$/.test(m.file), '附件引用缺失或无效');
    // Recalls and live messages share the sender's retry namespace.
    if (m.clientId !== undefined) {
      requireCheck(typeof m.clientId === 'string' && /^[a-f0-9-]{36}$/.test(m.clientId) &&
        !retryIds.has(m.from + ':' + m.clientId), '客户端消息编号无效或冲突');
      retryIds.add(m.from + ':' + m.clientId);
    }
    if (m.group !== undefined) {
      // Recalls retain only recipient names. Membership may have changed since sending.
      const profile = typeof m.group === 'string' && db.groups?.[m.group];
      const recipients = Array.isArray(m.boxes) ? m.boxes.map(box => box?.to) : [];
      const valid = profile && Number.isSafeInteger(profile.version) &&
        Number.isSafeInteger(m.version) && m.version > 0 && m.version <= profile.version &&
        recipients.length >= 2 && recipients.includes(m.from) &&
        recipients.every(name => typeof name === 'string' && Object.hasOwn(db.users, name)) &&
        new Set(recipients).size === recipients.length;
      requireCheck(valid, '群消息版本或收件人列表无效');
    }
    if (m.recalledId !== undefined) {
      requireCheck(Number.isSafeInteger(m.recalledId) && m.recalledId >= 1 &&
        m.recalledId < m.id && !used.has(m.recalledId), '撤回消息编号无效或冲突');
      used.add(m.recalledId);
    }
    used.add(m.id);
    previous = m.id;
    if (!m.file) continue;
    const size = sizes.get('attachments/' + m.file);
    const chunk = 512 * 1024, count = Math.ceil(size / chunk);
    const plain = size - count * 16;
    const validSize = m.fileVersion === 2 ? plain > 8 * 1024 * 1024 && plain <= 64 * 1024 * 1024 &&
      size - (count-1) * chunk > 16 : m.fileVersion === undefined && size >= 16 && size <= 8 * 1024 * 1024 + 16;
    requireCheck(validSize, '存在缺失或大小异常的已绑定附件');
  }
  requireCheck(Number.isSafeInteger(db.nextId) && db.nextId > previous, '下一消息编号无效');
  return db;
}
function counts(db) {
  return { users:Object.keys(db.users).length, sessions:Object.keys(db.sessions).length,
    groups:Object.keys(db.groups || {}).length, messages:db.messages.length,
    invitations:Object.keys(db.invitations || {}).length, attachments:db.messages.filter(m => m.file).length };
}

function newLocation(root, output) {
  const requested = path.resolve(output);
  const dest = path.join(directory(path.dirname(requested)), path.basename(requested));
  requireOutside(root, dest);
  return dest;
}

export function create(source, output) {
  const root = directory(source);
  const dest = newLocation(root, output);
  const before = inventory(root);
  const db = database(root, before);
  fs.mkdirSync(dest, { mode:0o700 }); // exclusive, including after a previously interrupted run
  const data = path.join(dest, 'data');
  fs.mkdirSync(data, { mode:0o700 });
  const copied = inventory(root, data);
  requireCheck([copied, inventory(data), inventory(root)].every(list => isDeepStrictEqual(list, before)),
    '复制期间数据发生变化，请停写并使用新目录重试');
  const manifest = JSON.stringify({ version:1, createdAt:new Date().toISOString(), files:before }) + '\n';
  // This file is the completion marker. An interrupted copy cannot pass verification.
  fs.writeFileSync(path.join(dest, 'manifest.json'), manifest, { flag:'wx', mode:0o600 });
  return { sha256:digest(manifest), files:before.filter(x => !x.dir).length, ...counts(db) };
}

function load(snapshot, expected) {
  const root = directory(snapshot);
  const file = path.join(root, 'manifest.json');
  requireCheck(fs.lstatSync(file).isFile(), '缺少有效清单');
  const bytes = fs.readFileSync(file);
  const sha256 = digest(bytes);
  if (expected !== undefined) requireCheck(sha256 === expected, '清单与外部保存的摘要不匹配');
  let manifest;
  try { manifest = JSON.parse(bytes); }
  catch { throw new CheckError('清单 JSON 损坏'); }
  const data = directory(path.join(root, 'data'));
  const files = inventory(data);
  requireCheck(manifest?.version === 1 && isDeepStrictEqual(manifest.files, files), '清单与实际文件不一致');
  return { data, files, sha256, db:database(data, files) };
}
export function verify(snapshot, expected) {
  const { sha256, files, db } = load(snapshot, expected);
  return { sha256, files:files.filter(x => !x.dir).length, ...counts(db) };
}

// Restore to a new, private parent only. Never merge into an existing tree,
// start the server, or run migrations against the restored files.
export function restore(snapshot, output, expected, option) {
  requireCheck(option === undefined || option === '--drop-sessions', '不支持的恢复选项');
  requireCheck(typeof expected === 'string' && /^[a-f0-9]{64}$/.test(expected), '恢复需要单独保存的清单 SHA-256');
  const root = directory(snapshot);
  const dest = newLocation(root, output);
  const original = load(root, expected);
  fs.mkdirSync(dest, { mode:0o700 });
  const staged = fs.mkdtempSync(path.join(dest, '.incomplete-'));
  const copied = inventory(original.data, staged);
  requireCheck(isDeepStrictEqual(copied, original.files) &&
    isDeepStrictEqual(inventory(staged), original.files), '恢复副本与清单不一致');
  const result = verify(root, expected);
  if (option === '--drop-sessions') {
    // Replaying a snapshot can otherwise bring back sessions revoked since
    // the backup. Change only the private, verified copy, before publication.
    const withoutSessions = { ...original.db, sessions:{} };
    const bytes = Buffer.from(JSON.stringify(withoutSessions));
    fs.writeFileSync(path.join(staged, 'db.json'), bytes, { flush:true });
    const updated = inventory(staged);
    const files = original.files.map(f => f.path === 'db.json'
      ? { ...f, size:bytes.length, sha256:digest(bytes) } : f);
    requireCheck(isDeepStrictEqual(updated, files) &&
      isDeepStrictEqual(database(staged, updated), withoutSessions), '恢复时清除会话后的复核失败');
    result.droppedSessions = result.sessions;
    result.sessions = 0;
  }
  // The final name is published only after the copy and source both verify.
  fs.renameSync(staged, path.join(dest, 'data'));
  return result;
}

async function upgrade(scratch, days, fileMiB) {
  // Use the real startup and retention logic without opening any socket.
  const worker = new Worker(new URL('../server.js', import.meta.url), {
    workerData:{ checkUpgrade:true }, execArgv:[], stdout:true, stderr:true,
    env:{ QCLB_DATA_DIR:scratch, QCLB_REQUIRE_DB:'1', QCLB_RETENTION_DAYS:String(days),
      QCLB_SESSION_DAYS:process.env.QCLB_SESSION_DAYS ?? '7', QCLB_MAX_FILE_MIB:String(fileMiB) },
  });
  worker.stdout.resume();
  worker.stderr.resume();
  return new Promise((resolve, reject) => {
    let report;
    const fail = () => reject(new CheckError('临时副本升级失败'));
    worker.once('message', result => { if (result?.checked && result.resumed instanceof Map) report = result; });
    worker.once('error', fail);
    worker.once('exit', code => code === 0 && report ? resolve(report) : fail());
  });
}

function checkUploads(original, afterFiles, resumed) {
  const before = new Map(original.files.map(file => [file.path, file]));
  const pattern = /^upload-progress\/([a-f0-9-]{36})\.json$/;
  let records = 0, confirmedBytes = 0, truncatedBytes = 0;
  for (const file of original.files) {
    const match = pattern.exec(file.path);
    if (file.dir || !match) continue;
    records++;
    if (afterFiles.has(file.path)) requireCheck(resumed.has(match[1]), '未恢复的断点仍留在副本中');
  }
  for (const [id, offset] of resumed) {
    const checkpoint = 'upload-progress/' + id + '.json';
    const file = 'attachments/' + id;
    const source = before.get(file), after = afterFiles.get(file);
    requireCheck(before.has(checkpoint) && isDeepStrictEqual(before.get(checkpoint), afterFiles.get(checkpoint)) &&
      source?.size >= offset && after?.size === offset, '断点记录或已确认字节数不一致');
    const info = JSON.parse(fs.readFileSync(path.join(original.data, checkpoint), 'utf8'));
    requireCheck(info.offset === offset, '已恢复的断点位置与备份不符');
    // Startup may truncate only an unconfirmed tail. Compare the retained
    // ciphertext with the exact prefix of the verified original file.
    const prefix = source.size === offset ? source.sha256 : hashFile(path.join(original.data, file), offset);
    requireCheck(after.sha256 === prefix, '续传的已确认内容发生变化');
    confirmedBytes += offset;
    truncatedBytes += source.size - offset;
  }
  return { records, resumed:resumed.size, discarded:records - resumed.size, confirmedBytes, truncatedBytes };
}

export async function rehearse(snapshot, expected, days = process.env.QCLB_RETENTION_DAYS ?? 30,
  fileMiB = process.env.QCLB_MAX_FILE_MIB || 8) {
  requireCheck(String(days).trim() && Number.isFinite(Number(days)) && Number(days) >= 0, '保留天数无效');
  const original = load(snapshot, expected);
  requireOutside(directory(snapshot), directory(os.tmpdir()));
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'qclb-rehearsal-'));
  try {
    requireCheck(isDeepStrictEqual(inventory(original.data, scratch), original.files) &&
      isDeepStrictEqual(inventory(scratch), original.files), '临时副本与清单不一致');
    const startedAt = Date.now();
    const { resumed, maxAttachmentBytes } = await upgrade(scratch, days, fileMiB);
    days = Number(days); // Keep the raw setting until the server has checked it.
    const upgradedFiles = inventory(scratch);
    const after = database(scratch, upgradedFiles);
    requireCheck(isDeepStrictEqual(original.db.users, after.users) && original.db.nextId === after.nextId &&
      isDeepStrictEqual(original.db.groups || {}, after.groups), '升级改变了账号、群资料或消息编号');
    const endedAt = Date.now();
    const validAt = (m, time) => !days || m.ts >= time - days * 86400_000;
    const messages = new Map(after.messages.map(m => [m.id, m]));
    for (const m of original.db.messages) {
      const retained = messages.get(m.id);
      requireCheck(retained ? validAt(m, startedAt) && isDeepStrictEqual(m, retained) : !validAt(m, endedAt),
        '升级改变消息或清理范围不正确');
      messages.delete(m.id);
    }
    requireCheck(!messages.size, '升级产生了额外消息');
    const afterFiles = new Map(upgradedFiles.map(f => [f.path, f]));
    const attached = new Set(after.messages.filter(m => m.file).map(m => 'attachments/' + m.file));
    const linked = new Set(original.db.messages.filter(m => m.file).map(m => 'attachments/' + m.file));
    for (const file of original.files) {
      if (!linked.has(file.path)) continue;
      requireCheck(attached.has(file.path) ? isDeepStrictEqual(file, afterFiles.get(file.path)) : !afterFiles.has(file.path),
        '升级修改了存留附件或未能清理过期附件');
    }
    const visible = new Set(after.messages.map(m => m.recalledId ?? m.id));
    const reads = {};
    for (const [thread, positions] of Object.entries(original.db.reads || {})) {
      const expectedPositions = Object.entries(positions).filter(([user, id]) =>
        visible.has(id) && (!thread.startsWith('g:') || after.groups[thread]?.members.includes(user)));
      if (expectedPositions.length) reads[thread] = Object.fromEntries(expectedPositions);
    }
    requireCheck(isDeepStrictEqual(reads, after.reads), '升级后已读位置不符合保留规则');
    for (const name of ['sessions','invitations']) {
      requireCheck(Object.keys(after[name]).every(key => Object.hasOwn(original.db[name] || {}, key)),
        '升级产生了额外登录会话或群邀请');
      for (const [key, entry] of Object.entries(original.db[name] || {})) {
        const exp = name === 'sessions' ? entry?.exp : entry.expiresAt;
        const retained = after[name][key];
        if (name === 'sessions' && (!Number.isFinite(exp) || exp > 8.64e15 ||
            typeof entry.u !== 'string' || !Object.hasOwn(after.users, entry.u))) {
          requireCheck(!Object.hasOwn(after.sessions, key), '无效的登录记录仍在会话表中');
          continue;
        }
        requireCheck(retained ? exp >= startedAt && isDeepStrictEqual(entry, retained) : exp <= endedAt,
          '登录会话或群邀请保留范围不正确');
      }
    }
    const uploads = checkUploads(original, afterFiles, resumed);
    verify(snapshot, original.sha256);
    return { sha256:original.sha256, retentionDays:days, maxFileMiB:maxAttachmentBytes / 1048576,
      uploads, before:counts(original.db), after:counts(after) };
  } finally { fs.rmSync(scratch, { recursive:true, force:true }); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const [command, root, ...args] = process.argv.slice(2);
  try {
    const valid = (command === 'create' && args.length === 1 && args[0]) ||
      (command === 'restore' && [2, 3].includes(args.length) && args[0]) ||
      (['verify','rehearse'].includes(command) && args.length <= 1);
    requireCheck(root && valid,
      '用法为 create 数据目录 新目录、verify|rehearse 备份目录 [清单摘要] 或 restore 备份目录 新目录 清单摘要 [--drop-sessions]');
    const result = await ({ create, verify, rehearse, restore })[command](root, ...args);
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof CheckError ? error.message : '操作失败，请检查目录、权限及可用空间。' + (error.code || ''));
    process.exitCode = 1;
  }
}
