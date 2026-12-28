import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as Q from '../public/qcrypto.js';

export async function testModeration({ api, check, alice, bob, carol, keys, dir, sync, tmp, restart }) {
  console.log('\n[群权限] 管理员与禁言');
  const group = 'g:' + randomUUID();
  const all = ['alice','bob','carol'];
  const base = actor => name => Q.derivePairBase(actor.priv, dir[name]);
  const get = async actor => (await sync(actor)).groups.find(g => g.group === group);
  const update = async (version, admins, members = all) => {
    const meta = { group, members, version, from:'alice' };
    const encrypted = await Q.sealGroup(meta, members, base(alice), { title:'Moderated team', admins });
    return { ...meta, ...encrypted, keys, admins };
  };
  const edit = (body, actor = alice) => api('PUT', '/api/groups', body, actor.token);
  const mute = (actor, member, muted, moderationVersion, version = 1) =>
    api('PUT', '/api/groups/mute', { group, version, moderationVersion, member, muted }, actor.token);
  const initial = await update(1, ['bob']);
  for (const admins of [['alice'],['nobody'],['carol','bob'],['bob','bob'],null]) {
    check('拒绝错误的管理员名单', (await edit({ ...initial, admins })).status === 400);
  }
  check('群主指定管理员', (await edit(initial)).status === 200);
  const current = await get(carol);
  const open = g => Q.openGroupProfile(base(carol), 'carol', g);
  check('可核对群主封装内的管理员名单', (await open(current)).admins.join() === 'bob');
  const mismatch = await open({ ...current, admins:['carol'] }).then(() => false, () => true);
  check('不接受与密文不符的角色', mismatch);
  const next = await update(2, ['bob']);
  check('管理员不能更改成员或任免角色', (await edit(next, bob)).status === 403);
  check('旧客户端不能静默清空角色', (await edit({ ...next, admins:undefined })).status === 409);
  check('不能操作群主、管理员、非成员或错误类型',
    (await mute(bob, 'alice', true, 0)).status === 403 && (await mute(alice, 'bob', true, 0)).status === 403 &&
    (await mute(alice, 'absent', true, 0)).status === 400 && (await mute(bob, 'carol', 1, 0)).status === 400);
  check('普通成员无禁言权限', (await mute(carol, 'bob', true, 0)).status === 403);
  const post = body => api('POST', '/api/messages', body, carol.token);
  const message = async () => {
    const meta = { group, version:1, from:'carol', clientId:randomUUID() };
    return { ...meta, keys, ...await Q.sealGroup(meta, all, base(carol), { t:'test moderation' }) };
  };
  const first = await message();
  const sent = await post(first);
  fs.mkdirSync(tmp);
  try {
    check('禁言写入失败不改变内存权限', (await mute(bob, 'carol', true, 0)).status === 500 &&
      !(await get(bob)).muted.length);
  } finally { fs.rmdirSync(tmp); }
  const rev = (await sync(carol)).revision;
  const waiting = api('GET', '/api/messages?since=999999&wait=5&revision=' + encodeURIComponent(rev), null, carol.token);
  const results = await Promise.all([mute(bob, 'carol', true, 0), mute(alice, 'carol', true, 0)]);
  const refresh = await waiting;
  check('并发操作仅提交一次并唤醒群成员', results.filter(r => r.status === 200).length === 1 &&
    results.some(r => r.status === 409) && refresh.data.groups.find(g => g.group === group)?.muted[0] === 'carol');
  await restart();
  const pending = await message();
  const denied = await post(pending);
  check('重启后继续拒绝被禁言成员发送，加密内容类型不影响规则', denied.status === 403 &&
    denied.data.code === 'GROUP_MUTED' && (await post({ ...pending, file:randomUUID() })).status === 403);
  check('禁言不破坏已确认消息的原样重试和读取', (await post(first)).data.id === sent.data.id &&
    (await sync(carol)).messages.some(m => m.id === sent.data.id));
  check('禁言不可用旧群版本覆盖', (await mute(alice, 'carol', false, 1, 2)).status === 409);
  check('管理员解除禁言后可以正常发言', (await mute(bob, 'carol', false, 1)).status === 200 &&
    (await post(pending)).status === 200);
  await mute(bob, 'carol', true, 2);
  const members = ['alice','carol'];
  const leave = { group, version:2, members, from:'bob' };
  const response = await api('POST', '/api/groups/leave', { ...leave, keys,
    ...await Q.sealGroup(leave, members, base(bob), { action:'leave' }) }, bob.token);
  const after = await get(carol);
  check('管理员退出取消角色，留下的群仍能核验', response.status === 200 && !(await open(after)).admins.length &&
    after.muted[0] === 'carol' && (await mute(bob, 'carol', false, 3, 2)).status === 404);
  check('重新入群不恢复管理员', (await edit(await update(3, []))).status === 200 &&
    (await mute(bob, 'carol', false, 3, 3)).status === 403);
  check('成员被移出后清除禁言，重新入群没有旧权限', (await edit(await update(4, [], ['alice','bob']))).status === 200 &&
    (await edit(await update(5, []))).status === 200 && !(await get(carol)).muted.length);

  check('群主重新任命管理员后可禁言普通成员', (await edit(await update(6, ['bob']))).status === 200 &&
    (await mute(bob, 'carol', true, 3, 6)).status === 200);
  const before = await get(bob);
  check('群主撤销管理员身份', (await edit(await update(7, []))).status === 200);
  const demoted = await get(carol);
  check('原管理员仍在群内，成员可核验角色变更', demoted.members.includes('bob') &&
    demoted.version === 7 && !(await open(demoted)).admins.length);
  for (const version of [before.version, demoted.version]) {
    check(`原管理员无法用群版本 ${version} 解除禁言`,
      (await mute(bob, 'carol', false, before.moderationVersion, version)).status === 403);
  }
  const unchanged = await get(carol);
  check('撤销角色和拒绝解禁均保留原禁言及版本', unchanged.version === demoted.version &&
    unchanged.muted.join() === 'carol' && unchanged.moderationVersion === before.moderationVersion);
  check('群主仍可解除原管理员设置的禁言',
    (await mute(alice, 'carol', false, unchanged.moderationVersion, unchanged.version)).status === 200);
  const released = await get(bob);
  for (const version of [before.version, released.version]) {
    check(`原管理员无法用群版本 ${version} 重新禁言`,
      (await mute(bob, 'carol', true, released.moderationVersion, version)).status === 403);
  }
  const final = await get(carol);
  check('只有群主解禁推进禁言版本', final.version === demoted.version &&
    !final.muted.length && final.moderationVersion === before.moderationVersion + 1);
}
