import { sealDraft, openDraft } from './qcrypto.js';

export const draftKey = user => 'qclb.drafts.v1.' + user;
const lifetime = 7 * 86400000;

// Each conversation has its own encrypted text so sending or clearing can remove
// it synchronously, without waiting for another draft to finish encrypting.
export function localDrafts({ user, identity, binding, status, warn, storage = localStorage,
  locks = globalThis.navigator?.locks }) {
  const key = draftKey(user), pending = new Map();
  let closed = false;
  function read() {
    const data = JSON.parse(storage.getItem(key));
    if (data && (typeof data.epoch !== 'string' || !Array.isArray(data.rows))) throw new Error('草稿格式不匹配');
    return data;
  }
  const enabled = () => storage.getItem(key) !== null;
  function enable() {
    storage.setItem(key, JSON.stringify({ epoch:crypto.randomUUID(), rows:[] }));
  }
  function cancel(peer) {
    clearTimeout(pending.get(peer)?.timer);
    pending.delete(peer);
  }
  function cancelAll() {
    for (const peer of pending.keys()) cancel(peer);
  }
  function clear() {
    cancelAll();
    storage.removeItem(key);
  }
  function forget(peer) {
    cancel(peer);
    try {
      const data = read();
      if (!data?.rows.some(row => row.peer === peer)) return;
      data.rows = data.rows.filter(row => row.peer !== peer);
      storage.setItem(key, JSON.stringify(data));
    } catch { warn('无法删除旧草稿，请清除本机草稿'); }
  }
  function save(peer, text, { onlyIfEmpty = false } = {}) {
    cancel(peer);
    if (closed) return;
    if (!text) return forget(peer);
    const peerBox = data => data?.rows.find(row => row.peer === peer)?.box;
    let epoch, previousBox;
    try {
      const data = read();
      epoch = data?.epoch;
      previousBox = peerBox(data);
    } catch { return status(peer, '草稿未保存，请检查本机存储'); }
    if (!epoch) return;
    const conflict = () => status(peer, '其他标签页已更改草稿，本页文字未保存，继续编辑可重新保存');
    if (onlyIfEmpty && previousBox !== undefined) return conflict();
    const stamp = binding(peer);
    if (!stamp) return forget(peer);
    const job = {};
    pending.set(peer, job);
    status(peer, '正在保存草稿…');
    job.run = async () => {
      try {
        const box = await sealDraft(identity, user, peer, { text, stamp, at:Date.now() });
        // All peers share one account record. Only serialize the final read/modify/write.
        const commit = () => {
          if (closed || pending.get(peer) !== job || stamp !== binding(peer)) return;
          const data = read();
          if (epoch !== data?.epoch) return status(peer, '');
          // Another tab can save or remove this peer during debounce or encryption.
          if (peerBox(data) !== previousBox) return conflict();
          const rows = [{ peer, box }, ...data.rows.filter(row => row.peer !== peer)];
          data.rows = rows.slice(0, 20);
          storage.setItem(key, JSON.stringify(data));
          for (const row of rows.slice(20)) status(row.peer, '草稿超过本机保存上限');
          status(peer, '已加密保存文字草稿');
        };
        if (locks?.request) await locks.request(key, commit);
        else commit();
      } catch {
        if (!closed && pending.get(peer) === job) status(peer, '草稿未保存，请检查本机空间');
      } finally {
        if (pending.get(peer) === job) pending.delete(peer);
      }
    };
    job.start = () => job.promise ??= job.run();
    job.timer = setTimeout(job.start, 250);
  }
  async function restore() {
    const result = new Map();
    try {
      const data = read();
      if (!data) return result;
      for (const { peer, box } of data.rows.slice(0, 20)) {
        if (closed) break;
        let row;
        try { row = await openDraft(identity, user, peer, box); } catch { /* invalid or old key */ }
        if (closed || pending.has(peer)) continue;
        const latest = read();
        if (latest?.epoch !== data.epoch || !latest.rows.some(r => r.peer === peer && r.box === box)) continue;
        if (row?.stamp && row.stamp === binding(peer) && row.at <= Date.now() && row.at > Date.now() - lifetime &&
            typeof row.text === 'string' && row.text.length <= 8000) result.set(peer, row.text);
        else forget(peer);
      }
    } catch { warn('草稿无法恢复，请清除本机草稿后重新开启'); }
    return result;
  }
  const flush = () => Promise.all([...pending.values()].map(job => {
    clearTimeout(job.timer);
    return job.start();
  }));
  function close() {
    closed = true;
    cancelAll();
  }
  return { cancelAll, enabled, enable, clear, forget, save, restore, flush, close };
}
