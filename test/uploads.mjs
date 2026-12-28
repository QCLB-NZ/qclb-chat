import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { existsSync, statSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import * as Q from '../public/qcrypto.js';

export async function testUploads({ api, check, alice, bob, keys, base, pair, receiver, attachmentPath }) {
  const path = '/api/files/upload';
  const { chunkSize } = (await api('GET', '/api/config')).data;
  const clientId = randomUUID(), context = 'qclb/file/v1|alice|' + clientId;
  const bytes = Buffer.alloc(chunkSize + 137, 109);
  const { ct, ...meta } = await Q.sealBytes(bytes, context);
  const size = ct.byteLength;
  const start = (length = size) => api('POST', path, { clientId, size:length }, alice.token);
  const chunk = (id, offset, body, who = alice) => fetch(base + path + '?id=' + id + '&offset=' + offset,
    { method:'PUT', body, headers:{ Authorization:'Bearer ' + who.token } });
  const cancel = (id, who = alice) => api('DELETE', path + '?id=' + id, null, who.token);
  check('分片上传保持原大小限制', (await start(8 * 1024 * 1024 + 17)).status === 413);
  const { id } = (await start()).data;
  const body = { clientId, file:id, to:'bob', keys, ...await Q.encryptMessage(pair, 'alice', 'bob', '',
    { attachment:{ ...meta, id, name:'private-file.bin' } }) };
  const post = data => api('POST', '/api/messages', data, alice.token);
  check('重试初始化复用同一上传', id && (await start()).data.id === id && (await start(size + 1)).status === 409);
  check('只有上传者可以写入或放弃', (await chunk(id, 0, ct.slice(0, chunkSize), bob)).status === 409 &&
    (await cancel(id, bob)).status === 409);
  check('拒绝短分片且不推进进度', (await chunk(id, 0, ct.slice(0, 45))).status === 400 &&
    (await start()).data.offset === 0);
  // Drop a real HTTP upload after the server has already written a partial block.
  const partial = request(base + path + '?id=' + id + '&offset=0', {
    method:'PUT', headers:{ Authorization:'Bearer ' + alice.token, 'Content-Length':chunkSize },
  });
  partial.on('error', () => {});
  try {
    partial.write(Buffer.alloc(8192));
    for (let i = 0; i < 100 && !statSync(attachmentPath(id)).size; i++) await delay(20);
    check('写入期间不能并发取消或绑定附件', statSync(attachmentPath(id)).size === 8192 &&
      (await cancel(id)).data.code === 'UPLOAD_BUSY' && (await post(body)).data.code === 'UPLOAD_INCOMPLETE');
  } finally { partial.destroy(); }
  for (let i = 0; i < 100 && (await start()).data.busy; i++) await delay(20);
  check('连接中断后从上个完整分片继续', (await start()).data.offset === 0);
  check('写入首片后可重新读取已提交偏移', (await chunk(id, 0, ct.slice(0, chunkSize))).ok &&
    (await start()).data.offset === chunkSize);
  check('重复分片不会追加第二份', (await chunk(id, 0, ct.slice(0, chunkSize))).status === 409 &&
    (await start()).data.offset === chunkSize);
  check('不完整附件无法绑定消息', (await post(body)).data.code === 'UPLOAD_INCOMPLETE');
  check('末片支持非整块长度', (await chunk(id, chunkSize, ct.slice(chunkSize))).ok &&
    (await start()).data.offset === size);
  check('附件只能绑定到最初申请的消息', (await post({ ...body, clientId:randomUUID() })).status === 409);
  const sent = await post(body);
  check('已绑定的文件不能被上传取消操作删除', sent.status === 200 && (await cancel(id)).status === 409);
  const received = (await api('GET', '/api/messages?since=' + (sent.data.id - 1), null, bob.token)).data.messages[0];
  const payload = await Q.decryptMessage(receiver, received);
  const encrypted = await (await fetch(base + '/api/files?message=' + sent.data.id,
    { headers:{ Authorization:'Bearer ' + bob.token } })).arrayBuffer();
  check('续传后收件人可逐字节还原原文件', Buffer.compare(Buffer.from(encrypted), Buffer.from(ct)) === 0 &&
    Buffer.compare(Buffer.from(await Q.openBytes(payload.attachment, encrypted, context)), bytes) === 0);
  const other = (await api('POST', path, { clientId:randomUUID(), size }, alice.token)).data;
  check('取消未绑定上传后不能继续写入', (await cancel(other.id)).status === 200 &&
    (await chunk(other.id, 0, ct.slice(0, chunkSize))).status === 409);

  // Exercise both serial outcomes as controls, regardless of how HTTP schedules the race.
  for (const order of ['先绑定', '先取消', '并发取消与绑定']) {
    const clientId = randomUUID(), context = 'qclb/file/v1|alice|' + clientId;
    const original = Buffer.from('cancel race');
    const { ct, ...meta } = await Q.sealBytes(original, context);
    const { id } = (await api('POST', path, { clientId, size:ct.byteLength }, alice.token)).data;
    check(order + '：上传已完成', (await chunk(id, 0, ct)).ok);
    const body = { clientId, file:id, to:'bob', keys, ...await Q.encryptMessage(pair, 'alice', 'bob', '',
      { attachment:{ ...meta, id, name:'race.bin' } }) };
    let bound, cancelled;
    if (order === '先绑定') {
      bound = await post(body);
      cancelled = await cancel(id);
    } else if (order === '先取消') {
      cancelled = await cancel(id);
      bound = await post(body);
    } else {
      [bound, cancelled] = await Promise.all([post(body), cancel(id)]);
    }
    const expired = result => result.status === 409 && result.data.code === 'UPLOAD_EXPIRED';
    const linked = bound.status === 200;
    check(order + '：只有一方成功', linked
      ? order !== '先取消' && expired(cancelled)
      : order !== '先绑定' && cancelled.status === 200 && expired(bound));

    const retry = await post(body);
    check(order + '：重试不能改变绑定结果', (await cancel(id)).status === 409 &&
      (linked ? retry.status === 200 && retry.data.id === bound.data.id : expired(retry)));
    for (const user of [alice, bob]) {
      const feed = await api('GET', '/api/messages?since=' + sent.data.id, null, user.token);
      const matches = feed.data.messages.filter(m => m.clientId === clientId || m.file === id);
      check(order + '：' + user.username + ' 的消息与附件一致', linked
        ? matches.length === 1 && matches[0].id === bound.data.id && matches[0].file === id &&
          matches[0].clientId === clientId
        : matches.length === 0);
    }
    if (linked) {
      const download = await fetch(base + '/api/files?message=' + bound.data.id,
        { headers:{ Authorization:'Bearer ' + bob.token } });
      check(order + '：取消重试后收件人仍能下载并解密', download.ok &&
        original.equals(Buffer.from(await Q.openBytes(meta, await download.arrayBuffer(), context))));
    } else {
      check(order + '：取消后磁盘不残留附件', !existsSync(attachmentPath(id)));
    }
  }
}
