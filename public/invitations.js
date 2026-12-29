import { encryptMessage, decryptMessage, sealGroup } from './qcrypto.js';

const kind = 'qclb/group-invitation/v1';

// The recipient sees the title and proposed size before deciding. The service
// keeps the complete new profile private until it commits acceptance.
export async function createInvitation(group, to, getBase, keys) {
  if (group.invalid || group.members.includes(to) || group.members.length >= 24)
    throw new Error('群资料已变化或成员已满');
  const id = crypto.randomUUID();
  const members = [...group.members, to].sort();
  const meta = { group:group.group, version:group.version + 1, members, from:group.from };
  const note = await encryptMessage(await getBase(to), meta.from, to, kind, {
    invite:{ id, group:meta.group, version:meta.version, size:members.length, title:group.title },
  });
  const sealed = await sealGroup(meta, members, getBase, { title:group.title, admins:group.admins || [] });
  return { group:meta.group, version:meta.version, id, to, keys, note, ...sealed };
}

export async function readInvitation(item, me, getBase) {
  if (item.to !== me || !item.note) throw new Error('群邀请收件人不符');
  const data = await decryptMessage(await getBase(item.from), { ...item.note, from:item.from, to:me });
  const invite = data.invite;
  if (data.t !== kind || data.cid !== undefined || data.kind !== undefined || !invite ||
      invite.id !== item.id || invite.group !== item.group ||
      invite.version !== item.version || !Number.isInteger(invite.size) || invite.size < 2 || invite.size > 24 ||
      typeof invite.title !== 'string' || !invite.title.trim() || invite.title.length > 48)
    throw new Error('群邀请内容不匹配');
  return { title:invite.title, size:invite.size };
}
