// The server sees an ordinary encrypted message. A legacy reader can show this fallback.
export const reactionText = '［表情回应，请更新客户端查看］';
export const emojis = ['👍', '❤️', '😂', '🎉', '😮', '🙏'];

export function canReference(target, group) {
  if (!target || target.bad || target.recalled) return false;
  // Never send a reference to history a new or rejoining member cannot see.
  return !group || (!group.invalid && group.members.every(name =>
    target.version >= (group.joined?.[name] ?? group.version)));
}
// Older cached app.js versions import this name.
export const canReact = canReference;

export function makeReaction(target, actor, emoji) {
  return { v:1, id:target.id, from:target.from, clientId:target.clientId,
    emoji:target.reactions?.get(actor)?.emoji === emoji ? '' : emoji };
}

export function applyReaction(target, event) {
  const r = event.reaction;
  if (!target || target.bad || target.recalled || r?.v !== 1 || r.id !== target.id ||
      r.from !== target.from || r.clientId !== target.clientId || event.id <= target.id ||
      (r.emoji !== '' && !emojis.includes(r.emoji))) return false;
  const states = target.reactions ??= new Map();
  if (states.get(event.from)?.id >= event.id) return false;
  // Keep the removal's ID too. An older response may arrive after a newer poll event.
  states.set(event.from, { id:event.id, emoji:r.emoji });
  return true;
}

export function counts(target) {
  const people = new Map();
  for (const [name, state] of target.reactions || []) {
    if (!state.emoji) continue;
    if (!people.has(state.emoji)) people.set(state.emoji, []);
    people.get(state.emoji).push(name);
  }
  return people;
}
