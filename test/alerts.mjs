import { createHmac, randomUUID } from 'node:crypto';
import * as Q from '../public/qcrypto.js';

export function alertClient(api) {
  return {
    issue:token => api('POST', '/api/alerts', null, token),
    poll:(ticket, since = 0, wait = 0) => api('GET', '/api/alerts?since=' + since + '&wait=' + wait, null, ticket),
    stop:ticket => api('DELETE', '/api/alerts', null, ticket),
  };
}

export async function testAlerts({ api, check, alice, bob, carol, keys, dir, readDb }) {
  console.log('\n[提醒] 临时只读凭证和免打扰匹配');
  const { issue, poll, stop } = alertClient(api);
  const lease = (await issue(bob.token)).data;
  const { ticket, tagKey, expiresAt } = lease;
  const tag = thread => createHmac('sha256', Buffer.from(tagKey, 'base64')).update(thread).digest('base64url');
  check('提醒按会话临时授权，不回放历史', /^a1\.[A-Za-z0-9_-]{43}$/.test(ticket) &&
    expiresAt > Date.now() && expiresAt <= Date.now() + 6 * 3600_000 &&
    (await poll(ticket)).data.events.length === 0);
  check('提醒凭证不能读取会话、私密目录、正文或签发新凭证',
    (await issue()).status === 401 && (await issue(ticket)).status === 401 &&
    (await poll(bob.token)).status === 401 && (await poll()).status === 401 &&
    (await api('GET', '/api/users', null, ticket)).status === 401 &&
    (await api('GET', '/api/sessions', null, ticket)).status === 401 &&
    (await api('GET', '/api/messages', null, ticket)).status === 401);
  check('拒绝异常游标和超长等待', (await poll(ticket, -1)).status === 400 &&
    (await poll(ticket, 'invalid')).status === 400 && (await poll(ticket, 0, 31)).status === 400);
  const own = (await issue(alice.token)).data;
  const other = (await issue(carol.token)).data;
  const base = await Q.derivePairBase(alice.priv, dir.bob);
  const clientId = randomUUID();
  const pending = poll(ticket, 0, 5);
  await new Promise(resolve => setTimeout(resolve, 120));
  check('同一凭证只允许一条在途轮询', (await poll(ticket)).status === 409);
  const direct = await api('POST', '/api/messages', { to:'bob', keys, clientId,
    ...await Q.encryptMessage(base, 'alice', 'bob', 'private notification text') }, alice.token);
  const result = await pending;
  const expected = { events:[{ id:direct.data.id, tag:tag('alice') }] };
  check('只返回新消息编号和本次订阅的标签', JSON.stringify(result.data) === JSON.stringify(expected) &&
    result.headers.get('cache-control') === 'no-store' &&
    (await poll(ticket, direct.data.id)).data.events.length === 0);
  check('不提醒自己和无关账号', (await poll(own.ticket)).data.events.length === 0 &&
    (await poll(other.ticket)).data.events.length === 0);
  check('未确认可以补拉，撤回后不再补拉', JSON.stringify((await poll(ticket)).data) === JSON.stringify(expected) &&
    (await api('POST', '/api/messages/recall', { id:direct.data.id, clientId }, alice.token)).status === 200 &&
    (await poll(ticket)).data.events.length === 0);
  const group = 'g:' + randomUUID();
  const perUser = name => Q.derivePairBase(alice.priv, dir[name]);
  const names = ['alice','bob','carol'];
  const edit = async (version, members) => {
    const profile = { group, version, members, from:'alice' };
    return api('PUT', '/api/groups', { ...profile, keys, ...await Q.sealGroup(profile, members, perUser,
      { title:'Hidden' }) }, alice.token);
  };
  await edit(1, names);
  const meta = { group, version:1, from:'alice', clientId:randomUUID() };
  const sent = await api('POST', '/api/messages', { ...meta, keys,
    ...await Q.sealGroup(meta, names, perUser, { t:'unread' }) }, alice.token);
  const a = await poll(ticket), b = await poll(other.ticket);
  check('群提醒不含群名或发送者，订阅间的标签不同',
    JSON.stringify(a.data) === JSON.stringify({ events:[{ id:sent.data.id, tag:tag(group) }] }) &&
    b.data.events.length === 1 && b.data.events[0].tag !== tag(group));
  await api('POST', '/api/read', { id:sent.data.id }, carol.token);
  check('其他设备已读后不再补拉提醒', (await poll(other.ticket)).data.events.length === 0);
  await edit(2, ['alice','carol']);
  check('退群后不再投递，重新入群不恢复历史提醒', !(await poll(ticket)).data.events.length &&
    (await edit(3, names)).status === 200 && !(await poll(ticket)).data.events.length);
  check('数据库不写入提醒凭证和标签密钥', !readDb().includes(ticket.slice(3)) && !readDb().includes(tagKey));
  const waiting = poll(ticket, 0, 5);
  await new Promise(resolve => setTimeout(resolve, 80));
  const renewed = (await issue(bob.token)).data;
  check('换发立即结束旧轮询，并轮换会话标签密钥', renewed.ticket !== ticket && renewed.tagKey !== tagKey &&
    (await waiting).status === 401 && (await poll(ticket)).status === 401);
  check('停用提醒不影响主登录', (await stop(renewed.ticket)).status === 200 &&
    (await poll(renewed.ticket)).status === 401 && (await api('GET', '/api/me', null, bob.token)).status === 200);
  await stop(own.ticket);
  await stop(other.ticket);
}
