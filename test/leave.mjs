import { randomUUID } from 'node:crypto';
import * as Q from '../public/qcrypto.js';

export async function testLeave({ api, check, alice, bob, carol, keys, dir, sync }) {
  const group = 'g:' + randomUUID();
  const base = u => name => Q.derivePairBase(u.priv, dir[name]);
  const profile = async u => (await sync(u)).groups.find(g => g.group === group);
  async function change(actor, version, members, leave = false) {
    const meta = { group, version, members, from:actor.username };
    const body = { ...meta, keys, ...await Q.sealGroup(meta, members, base(actor),
      leave ? { action:'leave' } : { title:'Group title' }) };
    return api(leave ? 'POST' : 'PUT', leave ? '/api/groups/leave' : '/api/groups', body, actor.token);
  }
  const names = ['alice','bob','carol'];
  await change(alice, 1, names);
  const meta = { group, version:1, from:'alice', clientId:randomUUID() };
  const message = { ...meta, keys, ...await Q.sealGroup(meta, names, base(alice), { t:'before leave' }) };
  const sent = await api('POST', '/api/messages', message, alice.token);
  await api('POST', '/api/read', { id:sent.data.id }, bob.token);
  check('群主不能直接退群', (await change(alice, 2, ['bob','carol'], true)).status === 403);
  check('退群必须覆盖所有剩余成员', (await change(bob, 2, ['alice'], true)).status === 400);
  check('普通成员可主动退群', (await change(bob, 2, ['alice','carol'], true)).status === 200);
  const current = await profile(carol);
  check('保留群主加密群名且只返回本人的退群封装',
    (await Q.openGroupProfile(base(carol), 'carol', current)).title === 'Group title' &&
    !current.leaves[0].boxes && current.leaves[0].box.to === 'carol');
  check('清除退出者的群、历史和回执', !await profile(bob) && !(await sync(bob)).messages.some(m => m.group === group) &&
    !(await sync(alice)).reads[group]?.bob);
  check('旧版群编辑不能覆盖退群', (await change(alice, 2, names)).status === 409);
  check('连续退群后群主仍可解密', (await change(carol, 3, ['alice'], true)).status === 200 &&
    (await Q.openGroupProfile(base(alice), 'alice', await profile(alice))).title === 'Group title');
  check('群主重新邀请后建立新入群版本', (await change(alice, 4, ['alice','bob'])).status === 200 &&
    (await profile(bob)).joined.bob === 4 && !(await profile(bob)).leaves &&
    !(await sync(bob)).messages.some(m => m.group === group));
}
