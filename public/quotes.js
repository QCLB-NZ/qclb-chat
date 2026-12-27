// The visible excerpt remains readable by older clients. Never infer the
// source from the text alone: different messages can have identical previews.
export const quoteFor = m => m.from + '：' + (m.text || m.attachment?.name || '附件').slice(0, 160);

function byId(messages, id) {
  if (!Number.isSafeInteger(id) || id < 1 || !messages?.length) return;
  let lo = 0, hi = messages.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (messages[mid].id < id) lo = mid + 1;
    else hi = mid;
  }
  if (messages[lo]?.id === id) return messages[lo];
}

export function replyReference(messages, draft) {
  const source = byId(messages, draft.quoteId);
  if (!source || source.recalled || source.bad || typeof source.clientId !== 'string' ||
      !source.clientId || draft.quote !== quoteFor(source)) return;
  return { id:source.id, from:source.from, clientId:source.clientId };
}

export function quotedMessage(messages, reply) {
  const ref = reply.replyTo;
  if (!ref || !Number.isSafeInteger(reply.id) || !(ref.id < reply.id) ||
      typeof ref.clientId !== 'string' || !ref.clientId) return;
  const source = byId(messages, ref.id);
  if (source && !source.recalled && !source.bad && source.from === ref.from &&
      source.clientId === ref.clientId && reply.quote === quoteFor(source)) return source;
}
