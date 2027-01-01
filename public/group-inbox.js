import { readInvitation } from './invitations.js';

const $ = id => document.getElementById(id);

export function initGroupInbox({ api, account, title, getBase, checkedKeys, refresh, now, onChange, invitationError }) {
  const dialog = $('invites-dialog'), list = $('invites-list'), error = $('invites-error');
  let pending = [], generation = 0, busy = false, timer;

  // Keep decline controls and unrelated rows intact on a cross-tab update.
  const previews = new WeakMap();
  function recheckVersions() {
    if (!dialog.open) return;
    for (const row of list.children) {
      const preview = previews.get(row);
      if (!preview) continue;
      const { item, heading, sub, accept } = preview;
      const reason = invitationError(item);
      if (!reason) continue;
      heading.textContent = '来自 ' + item.from + ' 的邀请';
      sub.textContent = reason;
      accept.remove();
      previews.delete(row);
    }
  }

  function close() {
    generation++;
    dialog.close();
    list.replaceChildren();
    error.textContent = '';
  }
  async function resolve(item, action) {
    expireDue();
    if (busy || !pending.includes(item)) return;
    const run = generation;
    const { token } = account();
    if (action === 'accept') {
      const reason = invitationError(item);
      if (reason) { recheckVersions(); error.textContent = reason; return; }
      try { checkedKeys([item.from]); }
      catch (e) { error.textContent = e.message; return; }
    }
    busy = true;
    error.textContent = '正在处理…';
    try {
      await api('POST', '/api/groups/invites/resolve',
        { group:item.group, id:item.id, action }, AbortSignal.timeout(15000));
      if (account().token !== token) return;
      if (run === generation) close();
      refresh(action === 'accept' ? item.group : null);
    } catch (e) {
      if (account().token !== token) return;
      if (run === generation) error.textContent = e.status === 404 ? '邀请已失效或已处理' : e.message;
      refresh(null);
    } finally {
      if (account().token === token) busy = false;
    }
  }
  function button(label, item, action) {
    const el = document.createElement('button');
    el.type = 'button';
    el.textContent = label;
    if (action === 'accept') el.className = 'primary';
    el.onclick = () => resolve(item, action);
    return el;
  }
  async function draw() {
    const run = ++generation;
    const { me } = account();
    const fragment = document.createDocumentFragment();
    for (const item of pending) {
      const row = document.createElement('li');
      const heading = document.createElement('strong');
      const sub = document.createElement('p');
      const actions = document.createElement('div');
      const expires = new Date(item.expiresAt).toLocaleString('zh-CN', {
        month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit',
      });
      if (item.to === me) {
        try {
          checkedKeys([item.from]);
          const plain = await readInvitation(item, me, getBase);
          if (run !== generation) return;
          heading.textContent = plain.title;
          sub.textContent = item.from + ' 邀请你加入 · 加入后 ' + plain.size + ' 人';
          const accept = button('接受邀请', item, 'accept');
          actions.append(accept);
          previews.set(row, { item, heading, sub, accept });
        } catch {
          if (run !== generation) return;
          heading.textContent = '来自 ' + item.from + ' 的邀请';
          sub.textContent = '邀请无法核验，请先核对群主指纹或请对方重新邀请。';
        }
        actions.append(button('拒绝', item, 'decline'));
      } else {
        heading.textContent = title(item.group);
        sub.textContent = '等待 ' + item.to + ' 确认';
        actions.append(button('撤回邀请', item, 'cancel'));
      }
      const time = document.createElement('small');
      time.textContent = expires + ' 到期';
      row.append(heading, sub, time, actions);
      fragment.append(row);
    }
    // Decryption can outlast the deadline while background timers are suspended.
    if (run !== generation || !dialog.open) return;
    if (pending.some(item => item.expiresAt <= now())) return expireDue();
    list.replaceChildren(fragment);
    // Earlier rows may have become stale while later notes were decrypting.
    recheckVersions();
  }
  $('invites-close').onclick = dialog.oncancel = close;
  $('invites-open').onclick = () => {
    expireDue();
    if (!pending.length) return;
    dialog.showModal();
    draw();
  };
  function expireDue() {
    sync(pending);
  }
  function sync(items) {
    clearTimeout(timer);
    const time = now();
    items = items.filter(item => item.expiresAt > time);
    if (items.length) {
      const next = Math.min(...items.map(item => item.expiresAt));
      timer = setTimeout(expireDue, next - time);
    }
    if (!account().token) busy = false;
    if (items.length === pending.length && items.every((item, i) =>
        item.id === pending[i].id && item.expiresAt === pending[i].expiresAt)) return;
    pending = items;
    onChange();
    list.replaceChildren();
    error.textContent = '';
    $('invites-open').hidden = !items.length;
    $('invites-open').textContent = '群邀请 · ' + items.length;
    if (!items.length) close();
    else if (dialog.open) draw();
  }
  return { sync, expireDue, recheckVersions, outgoing:group => pending.find(item => item.group === group && item.from === account().me) };
}
