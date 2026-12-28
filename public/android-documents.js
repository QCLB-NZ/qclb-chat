// The APK transfers a private WebMessagePort to its bundled main document.
// No filesystem paths, account credentials or reusable native handles cross it.
const CHUNK = 48 * 1024;
const TIMEOUT = 300000;
const LIMIT = 64 * 1024 * 1024;

export function androidDocuments(page) {
  let port, pending, serial = 0;
  function finish(ok, error) {
    const task = pending;
    if (!task) return;
    pending = null;
    clearTimeout(task.timer);
    task.signal?.removeEventListener('abort', task.abort);
    if (error) task.reject(new Error('文件未保存，请检查目标位置后重试'));
    else task.resolve(ok);
  }
  function cancel(error = false) {
    if (!pending) return;
    try { port.postMessage(JSON.stringify({ op:'cancel', id:pending.id })); }
    catch { /* A disconnected port cannot acknowledge cancellation. */ }
    finally { finish(false, error); }
  }
  function arm(task) {
    clearTimeout(task.timer);
    task.deadline = Date.now() + TIMEOUT;
    task.timer = setTimeout(() => { if (task === pending) cancel(true); }, TIMEOUT);
  }
  async function receive(event) {
    const task = pending;
    if (!task) return;
    try {
      const { id, op, offset } = JSON.parse(event.data);
      if (id !== task.id) return;
      if (op === 'cancel') return finish(false);
      // A resumed WebView can dispatch a reply before the overdue timer.
      if (Date.now() >= task.deadline) return cancel(true);
      if (op === 'saved' && task.started && !task.busy && task.sent === task.blob.size) return finish(task.valid());
      if (op !== 'next' || offset !== task.sent || task.busy ||
          (task.started && task.sent === task.blob.size)) return cancel(true);
      if (!task.valid()) return cancel();
      task.busy = task.started = true;
      arm(task);
      task.progress?.(offset, task.blob.size);
      if (pending !== task) return;
      const bytes = new Uint8Array(await task.blob.slice(offset, offset + CHUNK).arrayBuffer());
      let binary = '';
      try {
        if (pending !== task) return;
        if (Date.now() >= task.deadline) return cancel(true);
        if (!task.valid()) return cancel();
        for (let i = 0; i < bytes.length; i += 4096) {
          binary += String.fromCharCode(...bytes.subarray(i, i + 4096));
        }
        task.sent += bytes.length;
      } finally { bytes.fill(0); }
      task.busy = false;
      port.postMessage(JSON.stringify({ op:'chunk', id, offset, data:btoa(binary) }));
    } catch { if (task === pending) cancel(true); }
  }
  page.addEventListener('message', event => {
    if (event.data !== 'qclb-documents-v1' || !event.ports?.[0] || port ||
        (event.source && event.source !== page)) return;
    port = event.ports[0];
    port.onmessage = receive;
    port.onmessageerror = () => cancel(true);
  });
  page.addEventListener('pagehide', () => cancel());
  function save(blob, name, valid, { signal, progress } = {}) {
    return new Promise((resolve, reject) => {
      if (pending) return reject(new Error('请先完成当前保存操作'));
      if (!port || blob.size > LIMIT) return reject(new Error('暂时无法保存此文件'));
      if (!valid() || signal?.aborted) return resolve(false);
      const id = ++serial;
      const abort = () => { if (pending?.id === id) cancel(); };
      pending = { id, blob, valid, resolve, reject, sent:0, signal, progress, abort };
      signal?.addEventListener('abort', abort, { once:true });
      arm(pending);
      try { port.postMessage(JSON.stringify({ op:'open', id, name, type:blob.type, size:blob.size })); }
      catch { finish(false, true); }
    });
  }
  return { save, cancel };
}
