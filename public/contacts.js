const $ = id => document.getElementById(id);
const timeOfDay = new Intl.DateTimeFormat('zh-CN', { hour:'2-digit', minute:'2-digit', hourCycle:'h23' });
const shortDate = new Intl.DateTimeFormat('zh-CN', { month:'numeric', day:'numeric' });

function when(ts) {
  const start = new Date();
  start.setHours(0,0,0,0);
  if (ts >= start.getTime()) return timeOfDay.format(ts);
  start.setDate(start.getDate() - 1);
  return ts >= start.getTime() ? '昨天' : shortDate.format(ts);
}

function span(value, cls) {
  const el = document.createElement('span');
  el.textContent = value;
  el.className = cls;
  return el;
}

function contact(row) {
  const li = document.createElement('li');
  li.tabIndex = 0;
  li.setAttribute('role', 'button');
  li.dataset.thread = row.name;
  li.dataset.initial = Array.from(row.title.trim())[0]?.toUpperCase() || '?';
  let tint = 0;
  for (const c of row.name) tint = (tint * 31 + c.codePointAt(0)) % 5;
  li.dataset.tint = row.group ? 'group' : String(tint);
  if (row.active) li.setAttribute('aria-current', 'true');

  const text = span((row.group ? '群 · ' : '') + row.title, 'name');
  const preview = document.createElement('small');
  preview.textContent = row.preview;
  if (row.draft) preview.className = 'draft-label';
  text.append(preview);
  const info = span('', 'thread-info');
  if (row.changed) {
    info.append(span('待核验', 'draft-label'));
  } else if (row.ts) {
    const time = document.createElement('time');
    time.textContent = when(row.ts);
    time.dateTime = new Date(row.ts).toISOString();
    info.append(time);
  }
  const flags = span([row.pinned && '置顶', row.muted && '静音'].filter(Boolean).join(' · '), 'flags');
  if (row.unread) {
    const badge = span(row.unread > 99 ? '99+' : row.unread, 'badge');
    if (row.muted) badge.classList.add('muted-count');
    badge.setAttribute('aria-label', row.unread + ' 条未读');
    flags.append(badge);
  }
  if (flags.childNodes.length) info.append(flags);
  li.append(text, info);
  return li;
}

export function initContacts({ open, rows, showList }) {
  const list = $('contacts'), search = $('contact-filter');
  const filters = document.querySelectorAll('[data-filter]');
  let filter = 'all';

  function draw() {
    const query = search.value.trim().toLowerCase();
    const all = rows();
    const count = all.filter(row => row.unread).length;
    $('unread-total').textContent = count ? ' ' + (count > 99 ? '99+' : count) : '';
    const shown = all.filter(row => row.title.toLowerCase().includes(query) &&
      (filter === 'groups' ? row.group : filter === 'unread' ? row.unread : true))
      .sort((a,b) => Number(!!b.pinned) - Number(!!a.pinned) || b.last - a.last || a.title.localeCompare(b.title));
    const focused = list.contains(document.activeElement) && document.activeElement.dataset.thread;
    const nodes = shown.map(contact);
    list.replaceChildren(...nodes);
    if (focused) (nodes.find(node => node.dataset.thread === focused) || search).focus({ preventScroll:true });
    $('contacts-empty').textContent = shown.length ? '' : query ? '没有匹配的会话' :
      filter === 'unread' ? '暂无未读消息' : filter === 'groups' ? '还没有群聊' : '等待其他成员加入';
  }
  function select(value) {
    filter = value;
    for (const button of filters) button.setAttribute('aria-pressed', String(button.dataset.filter === value));
    list.scrollTop = 0;
    draw();
  }
  for (const button of filters) button.onclick = () => select(button.dataset.filter);
  list.onclick = e => {
    const li = e.target.closest('[data-thread]');
    if (li) open(li.dataset.thread);
  };
  list.onkeydown = e => {
    if (e.isComposing || !e.target.dataset.thread) return;
    if (e.key === 'Enter' || e.key === ' ') open(e.target.dataset.thread);
    else if (e.key === 'ArrowDown') e.target.nextElementSibling?.focus();
    else if (e.key === 'ArrowUp') (e.target.previousElementSibling || search).focus();
    else if (e.key === 'Escape') search.focus();
    else return;
    e.preventDefault();
  };
  search.oninput = () => { list.scrollTop = 0; draw(); };
  search.onkeydown = e => {
    if (e.isComposing) return;
    if (e.key === 'ArrowDown') list.firstElementChild?.focus();
    else if (e.key === 'Enter') list.firstElementChild?.click();
    else if (e.key === 'Escape') { search.value = ''; draw(); }
    else return;
    e.preventDefault();
  };
  window.addEventListener('keydown', e => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey || e.isComposing || e.key.toLowerCase() !== 'k' ||
        $('chat-view').classList.contains('hidden') || document.querySelector('dialog[open]')) return;
    e.preventDefault();
    showList(() => {
      select('all');
      search.focus();
      search.select();
    });
  });
  return { draw, reset:() => { search.value = ''; select('all'); } };
}
