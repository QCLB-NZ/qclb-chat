// Search only local decrypted messages. Keep the original rows, downloaded files and draft intact.
import { attachmentKind } from './chat-ui.js';

const $ = id => document.getElementById(id);
const pageSize = 40;
const when = new Intl.DateTimeFormat('zh-CN', { month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit' });

function match(message, pattern, filesOnly, kind) {
  if (message.recalled || message.bad) return;
  if (filesOnly && !message.attachment) return;
  if (kind && attachmentKind(message.attachment.type) !== kind) return;
  const name = message.attachment?.name;
  if (!pattern) return { message, field:name || message.text || message.quote || '附件' };
  const fields = filesOnly ? [name, message.text] : [message.text, name, message.quote];
  for (const field of fields) {
    if (!field) continue;
    const hit = pattern.exec(field);
    if (hit) return { message, field, at:hit.index, length:hit[0].length };
  }
}

function preview({ message, field, at, length }) {
  const item = document.createElement('button');
  item.type = 'button';
  item.dataset.hit = message.id;
  const info = document.createElement('small');
  info.textContent = message.from + ' · ' + when.format(message.ts);
  const text = document.createElement('span');
  item.append(info, text);
  if (!length) {
    text.textContent = field;
    return item;
  }
  const highlight = document.createElement('mark');
  highlight.textContent = field.slice(at, at + length);
  const end = at + length;
  text.append((at > 30 ? '…' : '') + field.slice(Math.max(0, at - 30), at), highlight,
    field.slice(end, end + 60) + (field.length > end + 60 ? '…' : ''));
  return item;
}

export function initMessageSearch({ timeline, messages, active, group, read, collapseReaders }) {
  const bar = $('message-search'), query = $('query'), hits = $('search-hits');
  const list = $('messages'), toggle = $('find'), count = $('search-count');
  const prev = $('search-prev'), next = $('search-next');
  const files = $('search-files'), sender = $('search-sender');
  const kind = $('search-kind');
  const filesOnly = () => files.getAttribute('aria-pressed') === 'true';
  let results = [], selection = 0, saved = null, located, timer;
  const open = () => !bar.hidden;

  function clearTarget() {
    clearTimeout(timer);
    located?.classList.remove('located');
    located = null;
  }
  function setFilesOnly(enabled) {
    files.setAttribute('aria-pressed', String(enabled));
    kind.hidden = !enabled;
    kind.value = '';
  }
  function reset() {
    clearTarget();
    query.value = '';
    sender.replaceChildren();
    sender.hidden = true;
    setFilesOnly(false);
    saved = null;
    results = [];
    selection = 0;
    count.textContent = '';
    hits.replaceChildren();
    bar.hidden = hits.hidden = true;
    list.classList.remove('hidden');
    toggle.setAttribute('aria-expanded', 'false');
  }
  function close(target) {
    const position = saved;
    reset();
    if (target) {
      timeline.clearReply();
      const row = list.querySelector('[data-message="' + target.id + '"]');
      if (row) {
        const margin = Math.max(12, (list.clientHeight - row.offsetHeight) / 2);
        timeline.restore({ id:target.id, offset:margin });
        located = row;
        row.classList.add('located');
        row.tabIndex = -1;
        row.focus({ preventScroll:true });
        timer = setTimeout(clearTarget, 2400);
      }
    } else {
      timeline.restore(position);
      toggle.focus({ preventScroll:true });
    }
    read();
  }

  function draw() {
    const searching = !!sender.value || filesOnly() || !!query.value.trim();
    list.classList.toggle('hidden', searching);
    hits.hidden = !searching;
    hits.replaceChildren();
    prev.disabled = next.disabled = results.length < 2;
    count.textContent = !searching ? '' : results.length ? (selection + 1) + ' / ' + results.length : '0';
    if (!searching) { timeline.restore(saved); return; }
    if (!results.length) { hits.textContent = filesOnly() ? '没有匹配的附件' : '没有匹配的消息'; return; }
    const start = Math.floor(selection / pageSize) * pageSize;
    for (const result of results.slice(start, start + pageSize)) hits.append(preview(result));
    const chosen = hits.children[selection - start];
    chosen.setAttribute('aria-current', 'true');
    chosen.scrollIntoView({ block:'nearest' });
  }
  function updateSenders(all) {
    // Keep an active filter even if its last message disappears during search.
    const selected = sender.value;
    const names = new Set();
    if (selected) names.add(selected);
    for (const m of all) {
      if (!m.recalled && !m.bad) names.add(m.from);
    }
    sender.replaceChildren(new Option('全部发送人', ''), ...Array.from(names).sort().map(name => new Option(name, name)));
    sender.value = selected;
  }
  function refresh(preserve = true) {
    if (!open()) return;
    const value = query.value.trim();
    const previous = preserve && results[selection]?.message.id;
    results = [];
    const attachments = filesOnly(), filter = attachments && kind.value;
    const all = messages();
    if (preserve && !sender.hidden) updateSenders(all);
    const from = sender.value;
    if (value || attachments || from) {
      const pattern = value && new RegExp(value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu');
      for (let i = all.length - 1; i >= 0; i--) {
        if (from && all[i].from !== from) continue;
        const result = match(all[i], pattern, attachments, filter);
        if (result) results.push(result);
      }
    }
    selection = Math.max(0, results.findIndex(hit => hit.message.id === previous));
    draw();
  }
  function show() {
    if (!open()) {
      clearTarget();
      collapseReaders();
      saved = timeline.position();
      sender.hidden = !group();
      bar.hidden = false;
      toggle.setAttribute('aria-expanded', 'true');
      for (const player of list.querySelectorAll('audio')) player.pause();
      refresh();
    }
    query.focus();
    query.select();
  }
  function step(offset) {
    if (!results.length) return;
    selection = (selection + offset + results.length) % results.length;
    draw();
  }
  toggle.onclick = () => open() ? close() : show();
  $('search-close').onclick = () => close();
  files.onclick = () => {
    setFilesOnly(!filesOnly());
    refresh(false);
  };
  kind.onchange = sender.onchange = () => refresh(false);
  query.oninput = () => refresh(false);
  prev.onclick = () => step(-1);
  next.onclick = () => step(1);
  hits.onclick = e => {
    const id = e.target.closest('[data-hit]')?.dataset.hit;
    const found = results.find(hit => String(hit.message.id) === id);
    if (found) close(found.message);
  };
  window.addEventListener('keydown', e => {
    if (e.isComposing || !active() || document.querySelector('dialog[open]')) return;
    if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'f') show();
    else if (open() && e.key === 'Escape') close();
    else if (e.target === query && e.key === 'ArrowDown') step(1);
    else if (e.target === query && e.key === 'ArrowUp') step(-1);
    else if (e.target === query && e.key === 'Enter' && results.length) close(results[selection].message);
    else return;
    e.preventDefault();
  });
  return { open, close, reset, refresh };
}
