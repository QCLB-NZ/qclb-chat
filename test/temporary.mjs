// Exercise only routing and retention here. MLS runs on the two clients.
import { randomBytes, randomUUID } from 'node:crypto';
import { alertClient } from './alerts.mjs';

const data = n => randomBytes(n).toString('base64');
const signal = () => ({ salt:data(16), iv:data(12), ct:data(225) });
export async function testTemporary({ api, check, start, stop, alice, bob, carol, bobSecond, signIn, keys, readDb }) {
  console.log('\n[临时会话] 双端确认、设备隔离和有界缓存');
  const a = alice.token, b = bob.token, c = carol.token;
  let id = randomUUID();
  const send = (token, action, input = {}) => api('POST', '/api/live', { id, action, ...input }, token);
  const invite = (token = a) => send(token, 'invite', { to:'bob', keys, box:signal() });
  const poll = async (token, cursor = '', revision = '', wait = 0) =>
    (await api('GET', '/api/messages?since=999999&revision=' + encodeURIComponent(revision) +
      '&live=' + encodeURIComponent(cursor) + '&wait=' + wait, null, token)).data;
  const rows = async token => (await poll(token)).live.rooms;
  const config = async () => (await api('GET', '/api/config')).data;
  check('默认关闭实验功能，旧轮询结果不受影响', !(await config()).experimentalMls &&
    !(await poll(a)).live && (await invite()).status === 404);
  await stop();
  await start(true);
  check('显式启用后仍要求账号登录', (await config()).experimentalMls && (await send(null,'invite')).status === 401);
  const alerts = alertClient(api);
  const ticket = (await alerts.issue(b)).data.ticket;
  const old = await poll(b);
  const waiting = poll(b, old.live.cursor, old.revision, 4);
  const box = signal();
  check('握手拒绝过期目录、无效密文和自己',
    (await send(a, 'invite', { to:'bob', keys:{ ...keys, bob:'wrong' }, box })).status === 409 &&
    (await send(a, 'invite', { to:'bob', keys, box:{} })).status === 400 &&
    (await send(a, 'invite', { to:'alice', keys, box })).status === 404);
  const invited = await send(a, 'invite', { to:'bob', keys, box });
  const incoming = await waiting;
  const notice = incoming.live.rooms[0];
  check('邀请限两分钟，唤醒独立游标且不改动消息和资料', invited.status === 200 &&
    notice.peer === 'alice' && notice.id === id && notice.side === 1 && notice.stage === 'invite' &&
    notice.expiresAt - incoming.live.now <= 120000 && notice.box.ct === box.ct &&
    !incoming.messages.length && !incoming.revision);
  const other = await signIn(alice);
  check('无关用户和发起人的其他登录不可操作，也不泄露给普通客户端',
    !(await rows(other)).length && !(await rows(c)).length && (await send(c,'close')).status === 404 &&
    (await send(other,'close')).status === 404 &&
    !(await api('GET', '/api/messages?revision=', null, b)).data.live);
  check('同一设备不能重复发起，同时拒绝越序数据',
    (await invite()).status === 409 && (await send(a,'send',{ n:1, packet:data(64) })).status === 409);
  const tryAccept = token => send(token, 'accept', { box:signal(), keys });
  const accepted = await Promise.all([tryAccept(b), tryAccept(bobSecond)]);
  const [winner, loser] = accepted[0].status === 200 ? [b,bobSecond] : [bobSecond,b];
  check('并发接受只选中一台设备，未选中者立即失去访问权',
    accepted.filter(r => r.status === 200).length === 1 && !(await rows(loser)).length &&
    (await send(loser,'close')).status === 404 && (await rows(a))[0].stage === 'accept');
  const welcome = signal();
  check('仅发起端能递交一次欢迎包且仅对方能取到',
    (await send(winner, 'welcome', { keys, box:welcome })).status === 409 &&
    (await send(a, 'welcome', { keys, box:welcome })).status === 200 &&
    !(await rows(a))[0].box && (await rows(winner))[0].box.ct === welcome.ct);
  const frame = (token, n, packet = data(96)) => send(token, 'send', { n, packet });
  const ready = data(64);
  check('由接受者先发送确认密文，允许原样重试，不接受重复编号换内容',
    (await frame(a,1)).status === 409 && (await frame(winner,1,ready)).status === 200 &&
    (await frame(winner,1,ready)).status === 200 && (await frame(winner,1)).status === 409 &&
    (await frame(winner,2)).status === 409 && (await rows(a))[0].frames.length === 1);
  const confirmed = await frame(a,1);
  check('双向确认后限时半小时，拒绝越号、超大包和其他登录',
    confirmed.status === 200 && confirmed.data.expiresAt - Date.now() <= 1800000 &&
    (await rows(winner))[0].stage === 'open' && (await frame(winner,3)).status === 409 &&
    (await frame(winner,2,data(13000))).status === 400 && (await frame(loser,2)).status === 404);
  const ack = (token, n) => send(token, 'ack', { n });
  check('接收确认只移除相应方向的已收密文，重试幂等',
    (await ack(a,2)).status === 409 && (await ack(a,1)).status === 200 && (await ack(a,1)).status === 200 &&
    !(await rows(a))[0].frames.length && (await rows(winner))[0].frames.length === 1 &&
    (await rows(winner))[0].acknowledged === 1 && (await frame(winner,1,ready)).status === 200);
  for (let i = 2; i <= 16; i++) await frame(a,i);
  check('未确认密文单向最多缓存 16 条，确认后可继续',
    (await rows(winner))[0].frames.length === 16 && (await frame(a,17)).status === 429 &&
    (await ack(winner,16)).status === 200 && (await frame(a,17)).status === 200);
  check('后台提醒与原始数据库均不含临时会话',
    !(await alerts.poll(ticket)).data.events.length &&
    ![id, ready, box.ct, welcome.ct].some(value => readDb().includes(value)));
  check('关闭后旧包与确认均失效', (await send(a,'close')).status === 200 &&
    !(await rows(winner)).length && (await frame(winner,2)).status === 404);
  id = randomUUID();
  await invite(other);
  await api('POST', '/api/logout', null, other);
  check('发起设备退出后邀请失效', !(await rows(b)).length);
  id = randomUUID();
  await invite();
  await stop();
  await start(true);
  check('重启不恢复临时会话', !(await rows(b)).length);
  id = randomUUID();
  await invite();
  await tryAccept(b);
  return async () => (await rows(a)).length === 0;
}
