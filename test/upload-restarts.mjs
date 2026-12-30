import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as Q from '../public/qcrypto.js';

export async function testUploadRestarts({ api, check, alice, bob, keys, pair, receiver, base, start, stop, dataDir }) {
  console.log('\n[续传] 重启、断点记录与已绑定附件');
  const endpoint = '/api/files/upload';
  const { chunkSize, uploadCheckpoints } = (await api('GET', '/api/config')).data;
  const clientId = randomUUID(), context = 'qclb/file/v1|alice|' + clientId;
  const bytes = Buffer.alloc(chunkSize + 137, 101);
  const { ct, ...meta } = await Q.sealBytes(bytes, context);
  const size = ct.byteLength;
  const begin = (key = clientId) => api('POST', endpoint, { clientId:key, size }, alice.token);
  const { id } = (await begin()).data;
  const headers = { Authorization:'Bearer ' + alice.token };
  const send = (offset, data) => fetch(base() + endpoint + '?id=' + id + '&offset=' + offset,
    { method:'PUT', body:data, headers });
  const cancel = upload => api('DELETE', endpoint + '?id=' + upload, null, alice.token);
  const dataPath = upload => path.join(dataDir, 'attachments', upload);
  const record = upload => path.join(dataDir, 'upload-progress', upload + '.json');
  if (process.platform !== 'win32') check('分片文件和进度使用私有文件权限',
    [record(id), dataPath(id)].every(item => (fs.statSync(item).mode & 0o077) === 0));
  check('明确支持进度持久化，只记录路由与进度', uploadCheckpoints &&
    Object.keys(JSON.parse(fs.readFileSync(record(id)))).sort().join() === 'at,clientId,offset,size,username,version');
  const tmp = record(id) + '.tmp';
  fs.mkdirSync(tmp);
  try {
    check('进度写入失败不报告分片成功，原断点不变',
      (await send(0, ct.slice(0, chunkSize))).status === 500 && (await begin()).data.offset === 0);
  } finally { fs.rmdirSync(tmp); }
  await stop();
  await start();
  check('重启丢弃未确认首片，原密文可以从头补传',
    fs.statSync(dataPath(id)).size === 0 && (await send(0, ct.slice(0,chunkSize))).ok);
  const partial = (await begin()).data;
  await stop();
  fs.appendFileSync(dataPath(id), Buffer.alloc(8));
  fs.writeFileSync(tmp, 'incomplete');
  await start();
  const resumed = (await begin()).data;
  check('重启后保留完整片、截去未确认尾部并移除未完成记录',
    resumed.id === id && resumed.offset === chunkSize && partial.offset === chunkSize &&
    fs.statSync(dataPath(id)).size === chunkSize && !fs.existsSync(tmp));
  check('重启仍按原账号隔离', (await api('DELETE', endpoint + '?id=' + id, null, bob.token)).status === 409);
  check('从断点写完末片', (await send(chunkSize, ct.slice(chunkSize))).ok);
  const completed = fs.readFileSync(record(id));
  await stop();
  await start();
  const done = (await begin()).data;
  check('上传完成未发消息时重启不重复上传', done.id === id && done.offset === size);
  const body = { clientId, file:id, to:'bob', keys,
    ...await Q.encryptMessage(pair, 'alice', 'bob', '', { attachment:{ ...meta,id,name:'test.bin' } }) };
  const sent = await api('POST', '/api/messages', body, alice.token);
  check('消息落盘后清理断点', sent.status === 200 && !fs.existsSync(record(id)));
  const late = await begin();
  check('发送后迟到的续传请求不会创建新上传', late.status === 409 && late.data.code === 'MESSAGE_COMMITTED');
  const other = await api('POST', endpoint, { clientId, size }, bob.token);
  check('另一账号仍可独立使用相同的消息编号', other.status === 200 &&
    (await api('DELETE', endpoint + '?id=' + other.data.id, null, bob.token)).status === 200);
  const expired = (await begin(randomUUID())).data.id;
  const damaged = (await begin(randomUUID())).data.id;
  const truncated = (await begin(randomUUID())).data.id;
  await stop();
  // Simulate a committed message with an uncleared checkpoint, an expired upload,
  // a damaged record and a ciphertext file shorter than its claimed offset.
  fs.writeFileSync(record(id), completed);
  fs.writeFileSync(record(expired), JSON.stringify({ ...JSON.parse(fs.readFileSync(record(expired))),
    at:Date.now() - 3601000 }));
  fs.writeFileSync(record(damaged), '{');
  fs.writeFileSync(record(truncated), JSON.stringify({ ...JSON.parse(fs.readFileSync(record(truncated))),
    offset:chunkSize }));
  await start();
  check('过期时限不会随重启重置，损坏或缺失的进度不授予上传权限',
    !fs.existsSync(dataPath(expired)) && !fs.existsSync(record(expired)) &&
    !fs.existsSync(record(damaged)) && (await cancel(damaged)).status === 409 &&
    !fs.existsSync(record(truncated)) && (await cancel(truncated)).status === 409);
  const file = await fetch(base() + '/api/files?message=' + sent.data.id, {
    headers:{ Authorization:'Bearer ' + bob.token } });
  const msg = (await api('GET', '/api/messages?since=' + (sent.data.id - 1), null, bob.token)).data.messages[0];
  const payload = await Q.decryptMessage(receiver, msg);
  check('残留断点不能删除已绑定附件，收件人解密结果逐字节一致',
    !fs.existsSync(record(id)) && (await cancel(id)).status === 409 &&
    Buffer.from(await Q.openBytes(payload.attachment, await file.arrayBuffer(), context)).equals(bytes));
  // Damage on disk while the process is still running must not create a
  // sparse ciphertext when the next request writes at the old offset.
  for (const stage of ['POST', 'PUT', 'bind']) {
    const key = randomUUID();
    const init = (await begin(key)).data;
    const put = (offset, body) => fetch(base() + endpoint + '?id=' + init.id + '&offset=' + offset,
      { method:'PUT', headers, body });
    check(stage + ' 场景首片已确认', (await put(0, ct.slice(0, chunkSize))).ok);
    if (stage === 'bind') check('绑定前上传完成', (await put(chunkSize, ct.slice(chunkSize))).ok);
    fs.truncateSync(dataPath(init.id), chunkSize - 1);
    if (stage === 'PUT') {
      const result = await put(chunkSize, ct.slice(chunkSize));
      check('拒绝在缺损前缀后继续写入', result.status === 409 && (await result.json()).code === 'UPLOAD_EXPIRED');
    } else if (stage === 'bind') {
      const result = await api('POST', '/api/messages', { ...body, clientId:key, file:init.id }, alice.token);
      check('拒绝绑定截短的密文并允许重新上传', result.status === 409 && result.data.code === 'UPLOAD_EXPIRED');
    }
    const fresh = (await begin(key)).data;
    check(stage + ' 检出断点损坏后清理旧进度并从零开始', fresh.id !== init.id && fresh.offset === 0 &&
      !fs.existsSync(record(init.id)) && !fs.existsSync(dataPath(init.id)));
    await cancel(fresh.id);
  }
  const retry = await api('POST', '/api/messages', body, alice.token);
  check('重启后拒绝重复上传但允许原消息幂等重试', (await begin()).data.code === 'MESSAGE_COMMITTED' &&
    retry.status === 200 && retry.data.id === sent.data.id);
  const recalled = await api('POST', '/api/messages/recall', { id:sent.data.id, clientId }, alice.token);
  const stale = await begin();
  check('撤回后不能用原消息编号重新申请断点', recalled.status === 200 &&
    stale.status === 409 && stale.data.code === 'MESSAGE_RECALLED');
  const extra = (await begin(randomUUID())).data.id;
  await cancel(extra);
  check('放弃上传同时移除进度和密文', !fs.existsSync(record(extra)) && !fs.existsSync(dataPath(extra)));
}
