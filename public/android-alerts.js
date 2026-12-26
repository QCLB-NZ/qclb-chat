// Only the account page knows which local conversation corresponds to a tag.
// Native code gets a dedicated notification ticket and muted tags, never the login token.
async function muteTags(key, preferences) {
  const muted = [...preferences].filter(([, value]) => value.muted);
  if (muted.length > 2048) throw new Error('too many tags');
  return Promise.all(muted.map(async ([name]) => {
    const bytes = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(name));
    return btoa(String.fromCharCode(...new Uint8Array(bytes)))
      .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
  }));
}

const labels = {
  stopped:'未开启',
  starting:'正在请求通知权限和连接…',
  running:'已开启，返回聊天后不弹通知',
  retry:'暂时离线，正在重连',
  denied:'通知权限未开启，请检查系统通知及通知类别',
  expired:'提醒授权已结束，请重新开启',
  missing:'当前服务器尚未提供后台提醒',
  error:'未能开启，请检查网络与系统权限',
};

export function androidAlerts({ page, panel, toggle, status, issue, revoke, preferences, signedIn }) {
  let port, task, serial = 0;
  const send = (op, extra) => port.postMessage(JSON.stringify({ op, id:task.id, ...extra }));
  function render(state) {
    status.textContent = labels[state] || labels.error;
    toggle.textContent = task ? '停止提醒' : '开启后台提醒';
  }
  function stop(state = 'stopped') {
    const previous = task;
    if (previous) {
      try { send('stop'); } catch { /* port closed */ }
      clearTimeout(previous.timeout);
      task = null;
      if (previous.ticket) revoke(previous.ticket);
    }
    render(state);
  }

  async function update() {
    const active = task;
    if (!active?.key) return;
    const revision = ++active.revision;
    try {
      const muted = await muteTags(active.key, preferences());
      if (task !== active || revision !== active.revision) return;
      if (active.sent) send('mute', { muted });
      else {
        send('start', { ticket:active.ticket, muted });
        active.sent = true;
      }
    } catch {
      // Do not continue with stale mute preferences.
      if (task === active) stop('error');
    }
  }

  async function receive(event) {
    const active = task;
    if (!active) return;
    try {
      const { op, id } = JSON.parse(event.data);
      if (active.id !== id) return;
      if (op === 'running' || op === 'retry') {
        if (!active.sent) return stop('error');
        active.ticket = null; // native lifecycle now owns revocation
        clearTimeout(active.timeout);
        render(op);
        return;
      }
      if (op !== 'allowed') return stop(op);
      if (active.issuing || !signedIn()) return stop('error');
      active.issuing = true;
      const { ticket, tagKey } = await issue();
      if (task !== active || !signedIn()) return revoke(ticket);
      active.ticket = ticket;
      const raw = Uint8Array.from(atob(tagKey), c => c.charCodeAt(0));
      if (raw.length !== 32) throw new Error('invalid tag key');
      active.key = await crypto.subtle.importKey('raw', raw, { name:'HMAC', hash:'SHA-256' }, false, ['sign']);
      if (task === active) await update();
    } catch (error) {
      if (task === active) stop(error.status === 404 ? 'missing' : 'error');
    }
  }

  page.addEventListener('message', event => {
    if (event.data !== 'qclb-alerts-v1' || !event.ports?.[0] || port ||
        (event.source && event.source !== page)) return;
    port = event.ports[0];
    port.onmessage = receive;
    port.onmessageerror = () => stop('error');
    panel.hidden = false;
    render('stopped');
  });
  page.addEventListener('pagehide', () => stop());
  toggle.onclick = () => {
    if (task) return stop();
    if (!signedIn() || !port) return;
    task = { id:++serial, revision:0, timeout:setTimeout(() => stop('error'), 60000) };
    render('starting');
    try { send('permission'); } catch { stop('error'); }
  };
  return { stop, update };
}
