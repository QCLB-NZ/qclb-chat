import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import * as Q from '../public/qcrypto.js';
import { createInvitation, readInvitation } from '../public/invitations.js';

export async function testInvites({ api, check, alice, bob, carol, keys, dir, sync, tmp, dbFile, start, stop }) {
  console.log('\n[群邀请] 确认前隔离和确认时原子提交');
  const group = 'g:' + randomUUID();
  const base = actor => name => Q.derivePairBase(actor.priv, dir[name]);
  const ownerBase = base(alice), targetBase = base(carol);
  const profile = async actor => (await sync(actor)).groups.find(g => g.group === group);
  const inbox = async actor => (await sync(actor)).invitations.find(v => v.group === group);
  const members = ['alice','bob'];
  const title = 'Hidden invitation title';
  const update = async (version, admins = []) => {
    const meta = { group, members, from:'alice', version };
    return api('PUT', '/api/groups', { ...meta, keys, admins,
      ...await Q.sealGroup(meta, members, ownerBase, { title, admins }) }, alice.token);
  };
  const proposal = async () => createInvitation({ ...await profile(alice), title }, 'carol', ownerBase, keys);
  const issue = (body, actor = alice) => api('POST', '/api/groups/invites', body, actor.token);
  const resolve = (item, action, actor = carol) => api('POST', '/api/groups/invites/resolve',
    { id:item.id, group, action }, actor.token);
  await update(1, ['bob']);
  const prior = { group, version:1, clientId:randomUUID(), from:'alice' };
  const sent = await api('POST', '/api/messages', { ...prior, keys,
    ...await Q.sealGroup(prior, members, ownerBase, { t:'before invite' }) }, alice.token);
  const first = await proposal();
  check('群主之外不能邀请，包括管理员', (await issue(first, bob)).status === 403 &&
    (await issue(first, carol)).status === 404);
  check('不能重复邀请现有成员，必须覆盖精确的新收件人集合',
    (await issue({ ...first, to:'bob' })).status === 400 && (await issue({ ...first, boxes:first.boxes.slice(1) })).status === 400);
  const created = await issue(first);
  check('邀请可原样重试，同一群不重叠签发',
    created.status === 200 && (await issue(first)).data.expiresAt === created.data.expiresAt &&
    (await issue(await proposal())).status === 409);
  const target = await inbox(carol);
  const notice = await readInvitation(target, 'carol', targetBase);
  check('只有目标能看到加密邀请内容，未接受时不披露成员名单', !(await inbox(bob)) && !(await inbox(alice)).note &&
    !target.members && !target.boxes && !target.keys && !target.sealed && notice.size === 3 && notice.title === title &&
    !fs.readFileSync(dbFile, 'utf8').includes(title));
  check('邀请与群标识、版本和编号绑定', (await Promise.all([{ id:randomUUID() }, { group:'g:' + randomUUID() },
    { version:9 }].map(change => readInvitation({ ...target, ...change }, 'carol', targetBase)
      .then(() => false, () => true)))).every(Boolean));
  check('受邀者接受前没有群访问或已读权限', !(await profile(carol)) &&
    !(await sync(carol)).messages.some(m => m.group === group) &&
    (await api('POST','/api/read',{ id:sent.data.id },carol.token)).status === 404);
  check('双方不能越权代办', (await resolve(first, 'accept', alice)).status === 403 &&
    (await resolve(first, 'cancel')).status === 403 && (await resolve(first, 'accept', bob)).status === 404);
  check('拒绝后双方收件箱清空，原群版本不变', (await resolve(first,'decline')).status === 200 &&
    !(await inbox(alice)) && !(await inbox(carol)) && (await profile(bob)).version === 1);
  const second = await proposal();
  await issue(second);
  check('群主可撤销，已拒绝的编号不能接受下一份邀请', (await resolve(first,'accept')).status === 404 &&
    (await resolve(second,'cancel', alice)).status === 200 && (await resolve(second,'accept')).status === 404);
  const stale = await proposal();
  await issue(stale);
  await update(2);
  check('群资料更新取消旧邀请', !(await inbox(carol)) && (await resolve(stale,'accept')).status === 404);
  const expired = await proposal();
  await issue(expired);
  await stop();
  const fixture = JSON.parse(fs.readFileSync(dbFile));
  fixture.invitations[group].expiresAt = Date.now() - 1000;
  fs.writeFileSync(dbFile, JSON.stringify(fixture));
  await start();
  check('过期清理并拒绝处理旧邀请', (await resolve(expired,'accept')).status === 404 &&
    !JSON.parse(fs.readFileSync(dbFile)).invitations[group]);
  const latest = await proposal();
  await issue(latest);
  await stop();
  await start();
  check('重启保留未过期邀请', (await inbox(carol)).id === latest.id);
  fs.mkdirSync(tmp);
  try {
    check('接受写盘失败时不入群且保留邀请', (await resolve(latest,'accept')).status === 500 &&
      !(await profile(carol)) && (await inbox(carol)).id === latest.id);
  } finally { fs.rmdirSync(tmp); }
  await api('PUT', '/api/groups/mute', { group, version:2, moderationVersion:0, member:'bob', muted:true }, alice.token);
  const acceptances = await Promise.all([resolve(latest, 'accept'), resolve(latest, 'accept')]);
  const after = await profile(carol);
  check('两设备同时接受只提交一次，保留最新禁言状态',
    acceptances.filter(r => r.status === 200).length === 1 && acceptances.some(r => r.status === 404) &&
    after.joined.carol === 3 && after.muted[0] === 'bob' && !(await inbox(alice)));
  check('新成员可验证群主预封装资料，不能读取入群前历史',
    (await Q.openGroupProfile(targetBase, 'carol', after)).title === title &&
    !(await sync(carol)).messages.some(m => m.group === group));
  const beforeRead = await sync(carol);
  await api('POST', '/api/read', { id:sent.data.id }, bob.token);
  const afterRead = await sync(carol);
  check('入群前消息的回执不暴露给新成员，也不推进其资料游标',
    (await sync(alice)).reads[group]?.bob === sent.data.id &&
    !afterRead.reads[group] && afterRead.revision === beforeRead.revision);
  const common = { ...prior, version:3, clientId:randomUUID() };
  const { id } = (await api('POST', '/api/messages', { ...common, keys,
    ...await Q.sealGroup(common, after.members, ownerBase, { t:'shared history' }) }, alice.token)).data;
  await api('POST', '/api/read', { id }, bob.token);
  check('所有当前收件人可见共同历史的新回执', (await sync(carol)).reads[group]?.bob === id &&
    (await sync(alice)).reads[group]?.bob === id);
  const recalled = await api('POST', '/api/messages/recall', { id, clientId:common.clientId }, alice.token);
  check('撤回保留原已读位置，原消息与撤回通知均不能再次上报',
    recalled.status === 200 && (await sync(carol)).reads[group]?.bob === id &&
    (await api('POST','/api/read',{ id },carol.token)).status === 404 &&
    (await api('POST','/api/read',{ id:recalled.data.id },carol.token)).status === 404);
  await stop();
  await start();
  check('重启恢复撤回前可见的已读位置', (await sync(carol)).reads[group]?.bob === id);
  await update(4);
  // 交换请求发起顺序，按实际胜出的操作核对结果，不依赖服务端调度顺序。
  for (const cancelFirst of [false, true]) {
    const race = await proposal();
    check('签发用于并发处理的群邀请', (await issue(race)).status === 200);
    const actions = cancelFirst ? ['cancel', 'accept'] : ['accept', 'cancel'];
    const results = await Promise.all(actions.map(action =>
      resolve(race, action, action === 'cancel' ? alice : carol)));
    const accepted = results[actions.indexOf('accept')].status === 200;
    check('同时接受和撤销只有一方成功，另一方收到 404',
      results.some(r => r.status === 200) && results.some(r => r.status === 404));

    const version = accepted ? race.version : race.version - 1;
    const expected = accepted ? [...members, 'carol'] : members;
    const matches = g => g?.version === version && g.members.join(',') === expected.join(',') &&
      g.joined.carol === (accepted ? version : undefined);
    const verify = async stage => {
      const [owner, peer, target] = await Promise.all([alice, bob, carol].map(profile));
      check(stage + '成员和版本一致，双方邀请清空', matches(owner) && matches(peer) &&
        (accepted ? matches(target) : !target) && !(await inbox(alice)) && !(await inbox(carol)));
      const meta = { group, version, clientId:randomUUID(), from:'carol' };
      const message = await api('POST', '/api/messages', { ...meta, keys,
        ...await Q.sealGroup(meta, [...members, 'carol'], targetBase, { t:'permission check' }) }, carol.token);
      check(stage + '受邀者发言权限与处理结果一致', message.status === (accepted ? 200 : 403));
    };
    await verify('并发处理后');
    await stop();
    await start();
    await verify('重启后');
    check('重启后无法再次接受或撤销已处理的邀请',
      (await resolve(race, 'accept')).status === 404 && (await resolve(race, 'cancel', alice)).status === 404);
    if (accepted) await update(version + 1);
  }
  const beforeKeyChange = await proposal();
  await issue(beforeKeyChange);
  return async () => !(await inbox(carol)) && (await resolve(beforeKeyChange, 'accept')).status === 404;
}
