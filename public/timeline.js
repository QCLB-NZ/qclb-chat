// Keep a message and its offset on screen as the keyboard, composer or window changes size.
export function initTimeline({ unread, read, searching, locate }) {
  const list = document.getElementById('messages');
  const jump = document.getElementById('jump-latest');
  const back = document.getElementById('jump-reply');
  let anchor = null, reply = null;
  function clearReply(removed) {
    if (!reply || (removed && !removed.has(reply.source) && !removed.has(reply.id))) return;
    reply = null;
    back.hidden = true;
  }
  function rememberReply(source, id) {
    reply = { source, id };
    refresh();
  }
  back.onclick = () => {
    if (reply) locate(reply.id);
  };
  list.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.repeat || event.isComposing ||
        event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!reply || back.hidden || searching() || document.querySelector('dialog[open], #emoji-panel:not([hidden])')) return;
    if (event.target.isContentEditable || event.target.closest('input, textarea, select')) return;
    event.preventDefault();
    locate(reply.id);
  });
  const atEnd = () => list.scrollHeight - list.scrollTop - list.clientHeight <= 2;
  function position() {
    if (!list.clientHeight || atEnd()) return null;
    const top = list.getBoundingClientRect().top;
    let low = 0, high = list.children.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (list.children[mid].getBoundingClientRect().bottom <= top) low = mid + 1;
      else high = mid;
    }
    const row = list.children[low];
    return row && { id:row.dataset.message, offset:row.getBoundingClientRect().top - top };
  }
  function refresh() {
    const hidden = !list.clientHeight || searching();
    back.hidden = hidden || !reply;
    jump.hidden = hidden || atEnd();
    if (jump.hidden) return;
    const count = unread();
    const label = count ? (count > 99 ? '99+' : count) + ' 条未读' : '回到最新';
    if (jump.firstElementChild.textContent !== label) jump.firstElementChild.textContent = label;
  }
  function update() {
    anchor = position();
    refresh();
    read();
  }
  function end() {
    list.scrollTop = list.scrollHeight;
    anchor = null;
    refresh();
  }
  function restore(saved) {
    if (!saved) return end();
    const row = list.querySelector('[data-message="' + saved.id + '"]');
    if (row) list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top - saved.offset;
    anchor = position();
    refresh();
  }
  jump.onclick = () => { clearReply(); end(); read(); };
  list.addEventListener('scroll', update, { passive:true });
  document.addEventListener('close', read, true);
  // Observe the actual list, including composer growth and the mobile layout changing height.
  new ResizeObserver(() => {
    if (!list.clientHeight) return;
    restore(anchor);
    read();
  }).observe(list);
  return { atEnd, end, position, restore, refresh, rememberReply, clearReply };
}
