// Notice routes live only in the issuing tab. The worker identifies that tab
// from the MessageEvent source. No login token or conversation ID is sent.
function identify(worker) {
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const timeout = setTimeout(() => finish(), 2000);
    function finish(value) {
      clearTimeout(timeout);
      channel.port1.close();
      resolve(typeof value === 'string' && value ? value : null);
    }
    channel.port1.onmessage = event => finish(event.data);
    try { worker.postMessage({ type:'qclb-window-id' }, [channel.port2]); }
    catch { finish(); }
  });
}

export function browserNotices({ registration, open, visible, historyBefore, identifyWindow = identify }) {
  const notices = new Map();
  async function close({ reg, tag, route }, all = false) {
    try {
      for (const item of await reg.getNotifications({ tag })) {
        if (item.tag === tag && (all || item.data?.route === route)) item.close();
      }
    } catch { /* The local route is already invalid. */ }
  }
  function dismiss(name, through = Infinity) {
    const notice = notices.get(name);
    if (!notice || notice.id > through) return;
    notices.delete(name);
    void close(notice, true);
  }
  function clear() {
    for (const name of notices.keys()) dismiss(name);
  }
  function sync(reads, me, preferences) {
    for (const [name, notice] of notices) {
      const pref = preferences.get(name);
      if (pref?.muted || (pref?.private && !notice.private)) dismiss(name);
      else dismiss(name, reads[name]?.[me] || 0);
    }
  }
  function recall(name, id) {
    if (notices.get(name)?.id === id) dismiss(name);
  }
  function expire() {
    const before = historyBefore();
    for (const [name, notice] of notices) {
      if (notice.ts < before) dismiss(name);
    }
  }
  function show(name, { id, ts }, body, hidden) {
    // A late delivery may already be outside the retained history.
    if (ts < historyBefore()) return;
    const reg = registration();
    if (!reg?.active || !body || visible()) return;
    const previous = notices.get(name);
    if (previous && previous.id >= id) return;
    if (!previous && notices.size >= 64) dismiss(notices.keys().next().value);
    const tag = previous?.tag || 'qclb-v2-' + crypto.randomUUID();
    const route = crypto.randomUUID();
    const notice = { reg, tag, route, id, ts, private:!!hidden };
    notices.set(name, notice);
    // Serialize replacements. A late show must not restore a dismissed sender
    // or remove the newer notification that reused the same grouping tag.
    notice.task = (async () => {
      await previous?.task;
      if (notices.get(name) !== notice) return;
      const client = await identifyWindow(reg.active);
      if (notices.get(name) !== notice) return;
      if (!client || visible()) return dismiss(name);
      await reg.showNotification('QCLB 加密聊天', {
        body, tag, renotify:true, icon:'/icon-192.png', badge:'/icon-192.png',
        data:{ client, route }, vibrate:[120, 60, 120],
      });
      if (notices.get(name) !== notice) await close(notice);
    })().catch(() => {
      if (notices.get(name) === notice) dismiss(name);
    });
    return notice.task;
  }
  function receive(event) {
    const { data, source } = event;
    if (!source || source !== registration()?.active || data?.type !== 'qclb-open-notice') return;
    for (const [name, notice] of notices) {
      if (notice.route !== data.route) continue;
      dismiss(name);
      if (open(name)) event.ports?.[0]?.postMessage(true);
      return;
    }
    event.ports?.[0]?.postMessage(false);
  }
  return { show, receive, clear, sync, recall, expire, dismiss };
}
