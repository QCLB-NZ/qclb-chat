// Optional local outbox. Store only already encrypted file bytes and a sealed,
// explicitly selected set of job fields. A Blob is written once, not per PUT.
import { sealUpload, openUpload } from './qcrypto.js';
import { verifyPreparedFile } from './file-parts.js';

const lifetime = 3600000;
const limit = 2;
const uuid = id => typeof id === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id);
export const uploadPreference = user => 'qclb.uploads.v1.' + user;
export const canStoreUploads = () => 'indexedDB' in globalThis && !!navigator.locks?.request;
// Same length as the scope UUID even at the localStorage quota. All tabs
// immediately stop saving, but can still identify the encrypted rows to purge.
const deletionMarker = scope => 'del:' + scope.replaceAll('-', '');
const deleting = value => /^del:[a-f0-9]{32}$/.test(value);

function openDatabase() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('qclb-uploads-v1', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('records', { keyPath:'id' });
      request.result.createObjectStore('ciphertext');
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

// Synchronous edits inside one transaction. Keep encryption and large Blob
// reads outside the transaction so a quota error cannot publish half a task.
async function transact(edit) {
  const db = await openDatabase();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(['records','ciphertext'], 'readwrite');
      const records = tx.objectStore('records'), files = tx.objectStore('ciphertext');
      const drop = id => { records.delete(id); files.delete(id); };
      let result, error;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(error || tx.error || new Error('本机存储已中断'));
      const all = records.getAll();
      all.onsuccess = () => {
        try {
          const now = Date.now();
          const rows = all.result.filter(row => {
            if (uuid(row.id) && uuid(row.scope) && Number.isSafeInteger(row.until) &&
                row.until > now && row.until <= now + lifetime) return true;
            drop(row.id);
            return false;
          });
          result = edit({ rows, records, files, drop });
        } catch (e) { error = e; tx.abort(); }
      };
    });
  } finally { db.close(); }
}

export async function clearStoredUploads(user) {
  const key = uploadPreference(user), scope = localStorage.getItem(key);
  if (!scope) return;
  if (!uuid(scope) && !deleting(scope)) { localStorage.removeItem(key); return; }
  const marker = deleting(scope) ? scope : deletionMarker(scope);
  localStorage.setItem(key, marker);
  await transact(({ rows, drop }) => {
    for (const row of rows) if (deletionMarker(row.scope) === marker) drop(row.id);
  });
  // Another tab may have completed the same cleanup and enabled a fresh scope.
  if (localStorage.getItem(key) === marker) localStorage.removeItem(key);
}

// Web Locks are released when a page exits. Other live tabs must not offer
// the same transfer for a second send or race to upload different envelopes.
function claim(id) {
  return new Promise((resolve, reject) => {
    navigator.locks.request('qclb.upload.' + id, { ifAvailable:true }, lock => {
      if (!lock) return resolve(null);
      return new Promise(release => resolve(release));
    }).catch(reject);
  });
}

function description(job, until) {
  const { id, from, name, keys, version, text, quote, quoteId, replyTo, uploadId, body, file, prepared } = job;
  return { id, from, name, keys, version, text, quote, quoteId, replyTo, uploadId, body, until,
    file:{ name:file.name, size:file.size, type:file.type }, encryption:prepared.keys };
}

export function localUploads({ user, identity, expired, warn }) {
  const pref = uploadPreference(user), held = new Map();
  const controller = new AbortController();
  const scopeNow = () => localStorage.getItem(pref);
  function enabled() {
    try { return !controller.signal.aborted && uuid(scopeNow()); }
    catch { return false; }
  }
  function pendingClear() {
    try { return deleting(scopeNow()); } catch { return false; }
  }
  async function enable() {
    if (!canStoreUploads()) throw new Error('浏览器不支持保存续传任务');
    await transact(() => {});
    controller.signal.throwIfAborted();
    if (pendingClear()) throw new Error('请先清除旧续传副本');
    if (!enabled()) localStorage.setItem(pref, crypto.randomUUID());
  }
  function release(id) {
    const owner = held.get(id);
    if (!owner) return;
    held.delete(id);
    clearTimeout(owner.timer);
    owner.unlock();
  }
  function retain(id, scope, until, unlock) {
    const owner = { scope, until, unlock };
    held.set(id, owner);
    owner.timer = setTimeout(() => expire(id, owner), Math.max(0, until - Date.now()));
    return owner;
  }
  function expire(id, owner) {
    if (held.get(id) !== owner) return;
    forget(id);
    expired(id);
  }
  // Mobile browsers can suspend timers while the tab is in the background.
  function expireDue() {
    const now = Date.now();
    for (const [id, owner] of held) if (owner.until <= now) expire(id, owner);
  }
  const current = (id, owner) => owner && held.get(id) === owner && owner.until > Date.now() &&
    !controller.signal.aborted && scopeNow() === owner.scope;
  async function forget(id) {
    const owner = held.get(id);
    if (!owner) return;
    held.delete(id);
    clearTimeout(owner.timer);
    try {
      await transact(({ rows, drop }) => {
        if (rows.some(r => r.id === id && r.scope === owner.scope)) drop(id);
      });
    } catch { if (!controller.signal.aborted) warn('本机续传记录删除失败，请清除并停用续传保存'); }
    finally { owner.unlock(); }
  }
  async function save(job, signal) {
    const { id, from, prepared } = job;
    const scope = scopeNow();
    if (!enabled() || !uuid(id) || from !== user || !(prepared.blob instanceof Blob)) return false;
    const until = Date.now() + lifetime;
    const box = await sealUpload(identity, user, scope, id, description(job, until));
    signal.throwIfAborted();
    const unlock = await claim(id);
    if (!unlock) return false;
    const owner = retain(id, scope, until, unlock);
    try {
      const saved = await transact(({ rows, records, files }) => {
        if (!current(id, owner) || signal.aborted || rows.filter(row => row.scope === scope).length >= limit)
          return false;
        files.add(prepared.blob, id);
        records.add({ id, scope, until, box });
        return true;
      });
      if (!saved || signal.aborted || !current(id, owner)) {
        if (saved) await forget(id);
        else release(id);
        return false;
      }
      return true;
    } catch (error) { release(id); throw error; }
  }

  async function checkpoint(job) {
    const { id } = job, owner = held.get(id);
    if (!current(id, owner)) return false;
    const { scope, until } = owner;
    const box = await sealUpload(identity, user, scope, id, description(job, until));
    return transact(({ rows, records }) => {
      if (!current(id, owner) || !rows.some(row => row.id === id && row.scope === scope)) return false;
      records.put({ id, scope, until, box });
      return true;
    });
  }

  async function restore(accept) {
    if (!controller.signal.aborted && pendingClear()) return clearStoredUploads(user);
    if (!enabled() || !canStoreUploads()) return;
    const scope = scopeNow(), signal = controller.signal;
    const ids = await transact(({ rows }) => rows.filter(r => r.scope === scope)
      .slice(0, limit).filter(r => !held.has(r.id)).map(r => r.id));
    for (const id of ids) {
      if (signal.aborted || scope !== scopeNow()) break;
      const unlock = await claim(id);
      if (!unlock) continue;
      let owner;
      try {
        // Re-read under the lock. A sender may have finished in another tab.
        const result = await transact(({ rows, files }) => {
          const row = rows.find(r => r.scope === scope && r.id === id);
          if (row) return { row, file:files.get(id) };
        });
        if (!result || signal.aborted || scope !== scopeNow()) continue;
        const { row, file } = result;
        owner = retain(id, scope, row.until, unlock);
        const job = await openUpload(identity, user, scope, id, row.box);
        if (job?.id !== id || job.from !== user || job.until !== row.until ||
            typeof job.name !== 'string' || typeof job.file?.name !== 'string' ||
            typeof job.file.type !== 'string' || typeof job.text !== 'string' ||
            (job.uploadId && !uuid(job.uploadId)) ||
            (job.body && (job.body.clientId !== id || job.body.file !== job.uploadId ||
              (job.body.group || job.body.to) !== job.name))) throw new Error('任务格式无效');
        job.prepared = { keys:job.encryption, blob:file.result };
        delete job.encryption;
        await verifyPreparedFile({ ...job.prepared, from:user, clientId:id, size:job.file.size, signal });
        if (!current(id, owner)) { release(id); continue; }
        if (!accept(job)) await forget(id);
      } catch {
        if (owner && !signal.aborted) {
          await forget(id);
          warn('续传记录未通过校验，已丢弃');
        } else if (!signal.aborted) warn('暂时无法读取本机续传记录');
      } finally { if (!owner) unlock(); }
    }
  }
  function releaseAll() {
    for (const id of held.keys()) release(id);
  }
  async function clear() {
    const clearing = clearStoredUploads(user);
    if (!enabled()) releaseAll();
    await clearing;
  }
  function close() {
    controller.abort();
    releaseAll();
  }
  function owns(id) {
    try { return !!current(id, held.get(id)); } catch { return false; }
  }
  const expiresAt = id => owns(id) ? held.get(id).until : null;
  return { enabled, pendingClear, enable, clear, save, restore, checkpoint, forget, owns, expiresAt, expireDue, close };
}
