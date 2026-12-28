// Separate experimental conversation. Never touches regular drafts, history or the upload queue.
const $ = id => document.getElementById(id);
const origin = location.origin;
const engine = () => import('./live-mls.js');
const unavailable = '临时单聊未能完成，请核对指纹、浏览器支持和网络后重新邀请。';

export function initLiveChat({ session, fingerprint, getBase, checkedKeys, api, toast }) {
  const dialog = $('live-dialog'), input = $('live-input'), list = $('live-list');
  const status = $('live-status'), verified = $('live-verified'), confirm = $('live-confirm');
  const supported = () => session().enabled && session().ready;
  let current = null, pending = [], cursor = '', serial = Promise.resolve(), timer;
  let expiryTimer;
  function refresh() {
    // Invitations can outlive the dialog and the last successful poll.
    clearTimeout(expiryTimer);
    const now = Date.now();
    pending = pending.filter(row => row.deadline > now);
    if (pending.length) {
      const next = Math.min(...pending.map(row => row.deadline));
      expiryTimer = setTimeout(refresh, next - now);
    }
    const { active } = session();
    const allow = supported() && active && !active.startsWith('g:');
    $('live-start').hidden = !allow;
    $('live-start').disabled = !allow || !fingerprint(active);
    $('live-start').textContent = pending.some(row => row.peer === active) ? '查看临时邀请' : '临时单聊 · 实验';
    for (const id of ['live-inbox', 'live-notice']) {
      $(id).hidden = !supported() || !pending.length || !!current;
      $(id).textContent = pending.length ? '临时单聊邀请 · ' + pending.length : '';
    }
  }
  const valid = item => item && current === item && item.token === session().token &&
    item.fp === fingerprint(item.peer) && !document.hidden;
  function guard(item) {
    if (!valid(item)) throw new Error('会话已结束');
  }
  async function terminate(item) {
    if (!item?.id || item.token !== session().token) return;
    try {
      await fetch('/api/live', { method:'POST', cache:'no-store', keepalive:true, redirect:'error',
        headers:{ 'Content-Type':'application/json', Authorization:'Bearer ' + item.token },
        body:JSON.stringify({ action:'close', id:item.id }) });
    } catch { /* The server also enforces its own short expiry. */ }
  }
  function finish(message, notify = true) {
    const item = current;
    current = null;
    clearInterval(timer);
    item?.engine?.close();
    if (notify && item?.started) void terminate(item);
    if (item?.started) pending = pending.filter(row => row.id !== item.id);
    dialog.close();
    list.replaceChildren();
    input.value = '';
    verified.checked = false;
    for (const id of ['live-peer','live-own-key','live-peer-key','live-status','live-clock']) $(id).textContent = '';
    $('live-room').hidden = true;
    refresh();
    if (message) toast(message);
  }
  function reset() {
    pending = []; cursor = ''; serial = Promise.resolve();
    finish('', false);
  }
  // Preserve the order of the MLS ratchet even when a send and a poll complete together.
  function enqueue(task) {
    const owner = current, { token } = session();
    serial = serial.then(async () => {
      if (token && session().token === token) await task();
    }).catch(() => {
      if (token === session().token && current && current === owner) finish(unavailable);
    });
    return serial;
  }
  function tick() {
    const item = current;
    if (!item || !valid(item)) return finish();
    if (!item.deadline) return;
    const left = Math.ceil((item.deadline - Date.now()) / 1000);
    if (left <= 0) return finish('临时单聊已到期');
    $('live-clock').textContent = Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0');
  }
  function review(peer, invitation) {
    const { me, token, myFp } = session();
    if (!supported() || current || !fingerprint(peer) || document.hidden) return;
    if (invitation && invitation.deadline <= Date.now()) return refresh();
    current = { peer, fp:fingerprint(peer), me, token, id:invitation?.id || crypto.randomUUID(),
      side:invitation ? 1 : 0, invitation, phase:'review', received:0, deadline:invitation?.deadline };
    $('conversation-dialog').close();
    $('live-review').hidden = false;
    $('live-room').hidden = true;
    $('live-close').textContent = '关闭';
    $('live-peer').textContent = invitation ? peer + ' 邀请你临时单聊' : '与 ' + peer + ' 临时单聊';
    $('live-own-key').textContent = myFp;
    $('live-peer-key').textContent = current.fp;
    $('live-reject').hidden = !invitation;
    verified.checked = false;
    confirm.disabled = true;
    confirm.textContent = invitation ? '接受邀请' : '发起邀请';
    refresh();
    dialog.showModal();
    timer = setInterval(tick, 1000);
    tick();
  }
  async function post(item, action, data) {
    const body = { id:item.id, action, ...data };
    for (let attempt = 0; ; attempt++) {
      guard(item);
      try {
        const result = await api('POST', '/api/live', body, AbortSignal.timeout(10000));
        if (!valid(item)) { void terminate(item); throw new Error(); }
        if (!result.ok || (action === 'send' && result.n !== data.n)) throw new Error();
        return;
      } catch (err) {
        if (!['send','ack'].includes(action) || attempt || !valid(item) ||
            (err.status && ![408,500,502,503,504].includes(err.status))) throw err;
        // A lost receipt must retry the exact packet, never re-encrypt or fall back.
      }
    }
  }
  async function start(item) {
    if (current !== item || expiredInvitation(item)) return;
    const { createLiveSession } = await engine();
    const base = await getBase(item.peer);
    guard(item);
    item.engine = createLiveSession({ origin, base, id:item.id, me:item.me, peer:item.peer, side:item.side });
    const box = await item.engine.prepare(item.invitation?.box);
    guard(item);
    if (expiredInvitation(item)) return;
    const action = item.side ? 'accept' : 'invite';
    item.phase = 'waiting';
    item.deadline = Date.now() + (item.side ? 60000 : 120000);
    await post(item, action, { to:item.peer, keys:checkedKeys([item.me, item.peer]), box });
    guard(item);
    status.textContent = item.side ? '等待对方完成密钥协商…' : '等待对方接受，邀请两分钟后失效。';
    tick();
  }
  function append(value, mine) {
    const follow = mine || list.scrollHeight - list.clientHeight - list.scrollTop < 4;
    const row = document.createElement('li');
    row.textContent = value;
    if (mine) row.className = 'mine';
    list.append(row);
    while (list.children.length > 100) list.firstElementChild.remove();
    if (follow) list.scrollTop = list.scrollHeight;
  }
  function ready(item) {
    if (item.phase === 'open') return;
    item.phase = 'open';
    $('live-peer').textContent = '与 ' + item.peer + ' 临时单聊';
    $('live-room').hidden = false;
    status.textContent = 'MLS 已连接 · 切到后台即结束，仅显示最近 100 条';
    input.disabled = $('live-send').disabled = false;
    if (!matchMedia('(pointer:coarse)').matches) input.focus();
  }
  async function advance(item, row) {
    guard(item);
    if (row.side !== item.side || row.peer !== item.peer) throw new Error();
    if (item.phase === 'waiting' && row.stage === (item.side ? 'welcome' : 'accept')) {
      const box = await item.engine.establish(row.box);
      guard(item);
      item.phase = 'confirming';
      status.textContent = '正在确认双方临时密钥…';
      if (item.side) await post(item, 'send', await item.engine.seal());
      else await post(item, 'welcome', { keys:checkedKeys([item.me, item.peer]), box });
    }
    for (const frame of row.frames) {
      if (frame.n <= item.received) continue;
      const value = await item.engine.open(frame);
      guard(item);
      item.received = frame.n;
      if (frame.n === 1) {
        if (item.phase !== 'confirming' || value !== null) throw new Error();
        if (!item.side) await post(item, 'send', await item.engine.seal());
        item.phase = 'confirmed';
      } else {
        if (row.stage !== 'open' || !['confirmed','open'].includes(item.phase)) throw new Error();
        append(value, false);
      }
    }
    if (row.frames.length) await post(item, 'ack', { n:item.received });
    guard(item);
    if (item.phase === 'confirmed' && row.stage === 'open') ready(item);
  }
  async function update(view, receivedAt) {
    if (!supported()) return;
    if (current && !valid(current)) finish('身份已变化，临时单聊已结束');
    if (!view) return;
    const { token, me } = session();
    const invitations = [];
    for (const row of view.rooms) {
      if (row.side !== 1 || row.stage !== 'invite' || !fingerprint(row.peer)) continue;
      const deadline = receivedAt + Math.min(row.expiresAt - view.now, 120000);
      if (deadline <= Date.now()) continue;
      try {
        const { inspectInvite } = await engine();
        await inspectInvite({ id:row.id, origin, side:1, me, peer:row.peer, base:await getBase(row.peer) }, row.box);
        invitations.push({ ...row, deadline });
      } catch { /* Never display unauthenticated or unsupported offers. */ }
    }
    if (session().token !== token) return;
    pending = invitations;
    cursor = view.cursor;
    refresh();
    const item = current;
    if (!item) return;
    const row = view.rooms.find(room => room.id === item.id);
    if (!row) {
      if (item.seen || item.invitation) finish('临时单聊已结束或邀请已失效', false);
      return;
    }
    item.seen = true;
    item.deadline = receivedAt + Math.min(row.expiresAt - view.now, 1800000);
    tick();
    if (item.started && valid(item)) await advance(item, row);
  }

  $('live-start').onclick = () => {
    const { active } = session();
    review(active, pending.find(r => r.peer === active));
  };
  $('live-inbox').onclick = $('live-notice').onclick = () => {
    if (pending.length) review(pending[0].peer, pending[0]);
  };
  function expiredInvitation(item) {
    if (!item.invitation || item.deadline > Date.now()) return false;
    finish('临时单聊邀请已到期', false);
    return true;
  }
  verified.onchange = () => { confirm.disabled = !verified.checked; };
  confirm.onclick = () => {
    const item = current;
    if (!valid(item) || !verified.checked || item.started || expiredInvitation(item)) return;
    item.started = true;
    $('live-review').hidden = true;
    $('live-close').textContent = '结束';
    status.textContent = '正在生成一次性密钥…';
    enqueue(() => start(item));
  };
  $('live-reject').onclick = () => {
    if (!current?.invitation || current.started || expiredInvitation(current)) return;
    current.started = true;
    finish();
  };
  $('live-close').onclick = () => finish();
  dialog.oncancel = e => { e.preventDefault(); finish(); };
  input.onkeydown = e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault(); $('live-form').requestSubmit();
    }
  };
  $('live-form').onsubmit = e => {
    e.preventDefault();
    const item = current, value = input.value.trimEnd();
    if (!valid(item) || item.phase !== 'open' || input.disabled || !value.trim()) return;
    if (new TextEncoder().encode(JSON.stringify(value)).length > 6400) {
      status.textContent = '这段文字过长，请拆开发送。';
      return;
    }
    input.disabled = $('live-send').disabled = true;
    enqueue(async () => {
      if (current !== item) return;
      guard(item);
      await post(item, 'send', await item.engine.seal(value));
      guard(item);
      append(value, true);
      status.textContent = 'MLS 已连接 · 切到后台即结束，仅显示最近 100 条';
      input.value = '';
      input.disabled = $('live-send').disabled = false;
      input.focus();
    });
  };
  window.addEventListener('pagehide', () => finish());
  document.addEventListener('visibilitychange', () => { if (document.hidden) finish(); else refresh(); });
  window.addEventListener('offline', () => { if (current) finish('网络中断，临时单聊已在本机结束'); });
  return {
    reset, refresh,
    query:() => session().enabled ? '&live=' + encodeURIComponent(cursor) : '',
    sync(view) {
      const receivedAt = Date.now();
      if (session().enabled) return enqueue(() => update(view, receivedAt));
    },
  };
}
