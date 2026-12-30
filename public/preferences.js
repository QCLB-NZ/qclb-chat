// Local UI settings are account scoped. No titles, message text or files are stored here.
export const preferenceKey = user => 'qclb.preferences.v1.' + user;
export function readPreferences(raw) {
  const entries = new Map();
  try {
    for (const p of JSON.parse(raw) || []) {
      if (!p || typeof p.name !== 'string') continue;
      entries.set(p.name, { pinned:p.pinned === true, muted:p.muted === true, private:p.private === true });
    }
  } catch { /* a corrupt setting must not block login */ }
  return entries;
}
export function savePreference(entries, user, name, value, storage = localStorage) {
  // Keep the v0.4.1 call signature for cached pages. Their checkbox handler
  // reads a fresh map, but automatic group cleanup can pass a stale one.
  const next = value ? new Map(entries) : readPreferences(storage.getItem(preferenceKey(user)));
  if (value?.pinned || value?.muted || value?.private) next.set(name, value);
  else if (!next.delete(name)) return next;
  if (next.size) storage.setItem(preferenceKey(user), JSON.stringify([...next].map(([name,p]) => ({ name, ...p }))));
  else storage.removeItem(preferenceKey(user));
  return next;
}
export function notificationText(name, pref) {
  if (pref?.muted) return null;
  if (pref?.private) return '收到一条加密消息';
  return name.startsWith('g:') ? '收到一条加密群消息' : name + ' 发来一条加密消息';
}
