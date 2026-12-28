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
  async function send(version, t) {
    const meta = { group, version, from:'alice', clientId:randomUUID() };
    const message = { ...meta, keys, ...await Q.sealGroup(meta, names, base(alice), { t }) };
    return (await api('POST', '/api/messages', message, alice.token)).data.id;
  }
  const read = (user, id) => api('POST', '/api/read', { id }, user.token);
  const oldId = await send(1, 'before leave');
  check('退群前群主可见成员已读位置', (await read(bob, oldId)).status === 200 &&
    (await sync(alice)).reads[group]?.bob === oldId);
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
  check('群主重新邀请后建立新入群版本', (await change(alice, 4, names)).status === 200 &&
    (await profile(bob)).joined.bob === 4 && !(await profile(bob)).leaves &&
    !(await sync(bob)).messages.some(m => m.group === group));
  check('重新入群不能重放退群前的已读回执', (await read(bob, oldId)).status === 404 &&
    !(await sync(alice)).reads[group]?.bob);

  const id = await send(4, 'after rejoin');
  const received = (await sync(bob)).messages.filter(m => m.group === group);
  check('重入后只收到并解密本次入群的新消息', received.length === 1 && received[0].id === id &&
    (await Q.openGroup(await base(bob)('alice'), 'bob', received[0])).t === 'after rejoin');
  check('重入成员可正常上报新消息已读', (await read(bob, id)).status === 200 &&
    (await read(carol, id)).status === 200);
  const owner = await sync(alice);
  const peer = await sync(carol);
  check('群主与其他成员可见重入后的新回执', owner.reads[group]?.bob === id &&
    owner.reads[group]?.carol === id && peer.reads[group]?.bob === id);
  check('迟到的退群前已读仍被拒绝', (await read(bob, oldId)).status === 404);
  const after = await sync(alice);
  const other = await sync(carol);
  check('迟到回执不回退已读位置也不推进其他成员的资料游标',
    after.reads[group]?.bob === id && after.reads[group]?.carol === id && other.reads[group]?.bob === id &&
    after.revision === owner.revision && other.revision === peer.revision);

  check('重入后可再次主动退群', (await change(bob, 5, ['alice','carol'], true)).status === 200);
  const left = await sync(bob);
  const remaining = (await sync(alice)).reads[group];
  check('再次退群清除本人的群、消息和回执，保留其他成员回执',
    !left.groups.some(g => g.group === group) && !left.messages.some(m => m.group === group) &&
    !left.reads[group] && !remaining?.bob && remaining?.carol === id && !(await sync(carol)).reads[group]?.bob);
  check('再次退群后无法重放新消息已读', (await read(bob, id)).status === 404);
}
