import { randomUUID, randomFillSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { create, rehearse, restore, verify } from '../tools/backup.mjs';
import * as Q from '../public/qcrypto.js';

export async function testLargeFiles({ api, check, alice, bob, carol, keys, dir, sync, base, start, stop, dbFile }) {
  console.log('\n[大文件] 分块加密、配置、断点及成员变化');
  const endpoint = '/api/files/upload', mib = 1024 * 1024;
  const config = async () => (await api('GET', '/api/config')).data;
  const { chunkSize, maxAttachmentBytes } = await config();
  const segment = chunkSize - 16;
  const encrypted = length => length + Math.ceil(length / segment) * 16;
  const bytes = randomFillSync(Buffer.alloc(8 * mib + 1234));
  const size = encrypted(bytes.length), clientId = randomUUID();
  const begin = (length = size, id = clientId, v = 2) =>
    api('POST', endpoint, { size:length, fileVersion:v, clientId:id }, alice.token);
  const restart = async limit => { await stop(); await start(false, limit); };
  check('默认只允许 8 MiB', maxAttachmentBytes === 8 * mib && (await begin()).status === 413);
  await restart(65);
  check('越界配置回到 8 MiB', (await config()).maxAttachmentBytes === 8 * mib);
  await restart(64);
  check('大文件仅允许显式 v2，旧协议上限不变', (await config()).maxAttachmentBytes === 64 * mib &&
    (await api('POST', endpoint, { clientId, size }, alice.token)).status === 413 &&
    (await begin(size, clientId, 3)).status === 413);
  check('限制总明文大小并拒绝空末块', (await begin(encrypted(64*mib + 1))).status === 413 &&
    (await begin(encrypted(8*mib))).status === 413 && (await begin(17*chunkSize + 16)).status === 413);
  const reservations = [];
  for (let i = 0; i < 4; i++) reservations.push((await begin(encrypted(64*mib), randomUUID())).data.id);
  check('允许上限值并限制同账号未完成总量', reservations.every(Boolean) && (await begin()).status === 429);
  for (const id of reservations) await api('DELETE', endpoint + '?id=' + id, null, alice.token);
  const { id } = (await begin()).data;
  const parts = [];
  const context = i => 'qclb/file/v2|alice|' + clientId + '|' + bytes.length + '|' + i;
  for (let pos = 0; pos < bytes.length; pos += segment) {
    const offset = parts.length * chunkSize;
    const { ct, ...secret } = await Q.sealBytes(bytes.subarray(pos, pos + segment), context(parts.length));
    parts.push(secret);
    const response = await fetch(base() + endpoint + '?id=' + id + '&offset=' + offset,
      { method:'PUT', headers:{ Authorization:'Bearer ' + alice.token }, body:ct });
    if (!response.ok || (await response.json()).offset !== offset + ct.byteLength) throw new Error('上传分块失败');
    if (pos === 0) {
      await stop();
      const trial = fs.mkdtempSync(path.join(os.tmpdir(), 'qclb-large-recovery-'));
      try {
        const snapshot = path.join(trial, 'snapshot'), target = path.join(trial, 'restored');
        const { sha256 } = create(path.dirname(dbFile), snapshot);
        const { uploads } = await rehearse(snapshot, sha256, 30, 64);
        restore(snapshot, target, sha256);
        await start(false, 64, path.join(target, 'data'));
        const restored = (await begin()).data;
        check('升级演练、离线恢复和真实服务确认相同的大文件断点',
          uploads.resumed === 1 && uploads.confirmedBytes === chunkSize && restored.id === id &&
          restored.offset === chunkSize && restored.fileVersion === 2 && verify(snapshot, sha256).sha256 === sha256);
      } finally {
        await stop();
        fs.rmSync(trial, { recursive:true, force:true });
      }
      await start(false, 64);
      const resumed = (await begin()).data;
      check('大文件重启后保留协议、编号和进度',
        resumed.id === id && resumed.fileVersion === 2 && resumed.offset === chunkSize);
    }
  }
  const group = 'g:' + randomUUID(), members = ['alice', 'bob', 'carol'];
  const pair = name => Q.derivePairBase(alice.priv, dir[name]);
  async function change(version, names) {
    const meta = { group, members:names, version, from:'alice' };
    const profile = await Q.sealGroup(meta, names, pair, { title:'File test' });
    if ((await api('PUT', '/api/groups', { ...meta, keys, ...profile }, alice.token)).status !== 200)
      throw new Error('修改群成员失败');
  }
  await change(1, members);
  const meta = { group, from:'alice', clientId, version:1 };
  const attachment = { id, v:2, size:bytes.length, name:'private-large-file.bin', type:'application/octet-stream', parts };
  const msg = await Q.sealGroup(meta, members, pair, { t:'', attachment });
  const sent = await api('POST', '/api/messages', { ...meta, ...msg, keys, file:id }, alice.token);
  const stored = fs.readFileSync(dbFile, 'utf8');
  check('服务器只绑定 v2 密文，不保存文件名或分块密钥', sent.status === 200 && !stored.includes(attachment.name) &&
    !parts.some(p => stored.includes(p.key)));
  await restart(8);
  const m = (await sync(bob)).messages.find(m => m.id === sent.data.id);
  const download = (user, part) => fetch(base() + '/api/files?message=' + m.id +
    (part == null ? '' : '&part=' + part), { headers:{ Authorization:'Bearer ' + user.token } });
  check('关闭新上传后仍能读取旧消息，拒绝整件下载和越界请求', m.fileVersion === 2 &&
    (await download(bob)).status === 409 && (await download(bob, parts.length)).status === 400 &&
    (await download(bob, '-1')).status === 400 && (await download(bob, '00')).status === 400);
  const first = await download(carol, 0);
  check('在群成员可以读取首块', first.ok && (await first.arrayBuffer()).byteLength === chunkSize);
  await change(2, ['alice', 'bob']);
  check('被移出成员无法继续下载', (await download(carol, 1)).status === 404);
  await change(3, members);
  check('重新入群不恢复旧附件权限', (await download(carol, 1)).status === 404);
  const payload = await Q.openGroup(await Q.derivePairBase(bob.priv, dir.alice), 'bob', m);
  const restored = [];
  for (const [i, secret] of payload.attachment.parts.entries()) {
    const response = await download(bob, i);
    if (!response.ok || response.headers.get('cache-control') !== 'no-store' ||
        Number(response.headers.get('content-length')) !== Math.min(chunkSize, size - i * chunkSize))
      throw new Error('分块下载响应错误');
    restored.push(Buffer.from(await Q.openBytes(secret, await response.arrayBuffer(), context(i))));
  }
  check('持续在群成员逐块解密后与原文件一致', Buffer.concat(restored).equals(bytes));
  // Keep the bound file for the full offline backup and upgrade rehearsal.
}
