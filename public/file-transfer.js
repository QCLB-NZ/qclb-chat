import { downloadParts } from './file-parts.js';

const holdMs = 120000;

// The wall clock accounts for device sleep. The monotonic clock prevents
// clock corrections from extending a hold when background timers are delayed.
function retentionWindow() {
  const wall = Date.now() + holdMs;
  const steady = performance.now() + holdMs;
  return () => Math.min(wall - Date.now(), steady - performance.now());
}

export function fileSize(bytes) {
  if (bytes < 1024) return bytes + ' 字节';
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + ' KiB';
  return (bytes / 1048576).toFixed(1) + ' MiB';
}

// Limit this tab to one large download or one recently verified blob. Release
// either on a conversation change, recall, logout or a new download.
export function fileTransfers({ token, expired, toast, documents }) {
  let current;
  function clear(message) {
    if (current && (message === undefined || current.id === message)) current.reset();
  }
  function add(bubble, m) {
    const a = m.attachment;
    const box = document.createElement('div');
    box.className = 'file-transfer';
    const name = document.createElement('strong');
    name.dir = 'auto';
    name.textContent = a.name;
    const status = document.createElement('span');
    const size = document.createElement('span');
    size.textContent = fileSize(a.size);
    size.title = a.size.toLocaleString() + ' 字节';
    function describe(text) {
      const detail = document.createElement('span');
      detail.textContent = text;
      status.replaceChildren(size, detail);
    }
    const meter = document.createElement('progress');
    meter.max = a.size;
    meter.setAttribute('aria-label', '附件下载进度');
    const button = document.createElement('button');
    button.type = 'button';
    const actions = document.createElement('div');
    actions.append(button);
    box.append(name, status, meter, actions);
    bubble.append(box);
    function idle() {
      describe('分块加密');
      button.textContent = '下载文件';
      button.onclick = begin;
      meter.hidden = true;
    }
    idle();
    async function begin() {
      if (current?.busy) return toast('请先完成或取消当前下载');
      clear();
      const session = token();
      const ctrl = new AbortController();
      const task = current = { id:m.id, busy:true, reset };
      const valid = () => current === task && token() === session && bubble.isConnected;
      let url, timer, remainingMs, pauseRemaining, wake;
      function releaseTimer() {
        clearTimeout(timer);
        remainingMs = null;
        if (!wake) return;
        document.removeEventListener('visibilitychange', wake);
        window.removeEventListener('pageshow', wake);
        window.removeEventListener('focus', wake);
        wake = null;
      }
      // Background tabs can suspend timers. Recheck both on wake and before
      // acting on previously verified bytes, even if the timer has not fired.
      function checkDeadline() {
        if (!remainingMs || remainingMs() > 0) return true;
        reset();
        return false;
      }
      function hold(remaining = retentionWindow(), onWake = checkDeadline) {
        remainingMs = remaining;
        timer = setTimeout(reset, Math.max(0, Math.ceil(remaining())));
        wake = onWake;
        document.addEventListener('visibilitychange', wake);
        window.addEventListener('pageshow', wake);
        window.addEventListener('focus', wake);
      }
      const toggle = document.createElement('button');
      toggle.type = 'button';
      actions.prepend(toggle);
      function reset() {
        if (current !== task) return;
        current = null;
        ctrl.abort();
        toggle.remove();
        releaseTimer();
        if (url) URL.revokeObjectURL(url);
        idle();
      }
      function progress(done, total) {
        if (!valid()) return;
        meter.hidden = false;
        // Resume redraws the same progress. Only a newly verified block
        // earns another full pause window.
        if (done > meter.value) pauseRemaining = undefined;
        meter.value = done;
        describe('已校验 ' + Math.floor(done * 100 / total) + '%');
      }
      function onPauseReady(pause) {
        toggle.textContent = '暂停下载';
        toggle.onclick = pause;
      }
      function waitForRetry(manual) {
        if (!valid()) return reset();
        task.busy = false;
        pauseRemaining ??= retentionWindow();
        if (pauseRemaining() <= 0) return reset();
        toggle.textContent = '继续下载';
        return new Promise(resolve => {
          // Keep the original expiry timer independent of display updates.
          let tick;
          function countdown() {
            clearTimeout(tick);
            const remaining = pauseRemaining();
            if (remaining <= 0) return reset();
            const seconds = Math.ceil(remaining / 1000);
            describe((manual ? '已暂停' : '网络中断') + '，本页进度最多再保留 ' + seconds + ' 秒');
            if (!document.hidden) tick = setTimeout(countdown, remaining - (seconds - 1) * 1000);
          }
          function finish() {
            clearTimeout(tick);
            releaseTimer();
            ctrl.signal.removeEventListener('abort', finish);
            resolve();
          }
          ctrl.signal.addEventListener('abort', finish);
          hold(pauseRemaining, countdown);
          toggle.onclick = () => {
            if (!checkDeadline()) return;
            if (!valid()) return reset();
            task.busy = true;
            progress(meter.value, a.size);
            finish();
          };
          countdown();
        });
      }
      progress(0, a.size);
      button.onclick = reset;
      button.textContent = '取消下载';
      try {
        const blob = await downloadParts({
          attachment:a, from:m.from, clientId:m.clientId, signal:ctrl.signal, progress, waitForRetry, onPauseReady,
          request:(part, signal) => fetch('/api/files?message=' + m.id + '&part=' + part,
            { signal, headers:{ Authorization:'Bearer ' + session }, cache:'no-store' }),
        });
        if (!valid()) return reset();
        toggle.remove();
        meter.hidden = true;
        if (documents) {
          task.saving = true;
          button.textContent = '取消保存';
          describe('请选择保存位置');
          const saved = await documents.save(blob, a.name, valid, {
            signal:ctrl.signal,
            progress(done, total) {
              if (!valid()) return;
              meter.hidden = false;
              meter.value = done;
              describe('已写入 ' + Math.floor(done * 100 / total) + '%');
            },
          });
          if (!valid()) return reset();
          reset();
          if (saved) {
            describe('文件已保存');
            button.textContent = '重新下载';
          }
          return;
        }
        task.busy = false;
        url = URL.createObjectURL(blob);
        describe('校验完成');
        button.textContent = '重新保存';
        button.onclick = () => {
          if (!checkDeadline() || !valid()) return;
          const link = document.createElement('a');
          link.href = url;
          link.download = a.name;
          link.click();
        };
        hold();
        button.click();
      } catch (error) {
        if (!valid()) return reset();
        reset();
        if (error.status === 401) return expired();
        button.textContent = '重新下载';
        status.textContent = task.saving ? '保存未完成，请检查目标位置' :
          error.status === 404 ? '附件已过期或无权访问' :
          error.name === 'OperationError' ? '分块校验失败，已停止下载' : '下载未完成，请重试';
      }
    }
  }
  return { add, clear };
}
