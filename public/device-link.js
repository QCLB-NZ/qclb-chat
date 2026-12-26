// Transfer an existing password-wrapped identity. The random outer key travels
// over a local QR scan only. The relay sees the link ID, IV and ciphertext.
import * as Q from './qcrypto.js';

const protocol = 'qclb/device-link/v1';
const usernameRE = /^[a-z0-9][a-z0-9_.-]{2,31}$/;
const fingerprintRE = /^[A-F0-9]{4}( [A-F0-9]{4}){7}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const fields = link => [protocol, link.origin, link.id, link.username, link.fp];
const context = link => JSON.stringify(fields(link));

function pins(known) {
  if (!known || typeof known !== 'object' || Array.isArray(known)) throw new Error('联系人记录无效');
  const entries = Object.entries(known);
  if (entries.some(([name, fp]) => !usernameRE.test(name) || typeof fp !== 'string' || !fingerprintRE.test(fp)))
    throw new Error('联系人指纹记录无效');
  return Object.fromEntries(entries);
}

export function parseLink(text, origin) {
  const invalid = new Error('请扫描同一站点「关联新设备」生成的二维码');
  if (typeof text !== 'string' || text.length > 1024) throw invalid;
  let parts;
  try { parts = JSON.parse(text); } catch { throw invalid; }
  if (!Array.isArray(parts) || parts.length !== 6 || !parts.every(x => typeof x === 'string')) throw invalid;
  const [version, site, id, username, fp, key] = parts;
  if (version !== protocol || site !== origin || !usernameRE.test(username) ||
      !/^[a-f0-9-]{36}$/.test(id) || !fingerprintRE.test(fp) || !/^[A-Za-z0-9+/]{43}=$/.test(key))
    throw invalid;
  return { origin, id, username, fp, key };
}

export async function prepareLink(origin, blob, known) {
  const { username, pub } = blob;
  const link = { origin, id:crypto.randomUUID(), username, fp:await Q.fingerprint(pub) };
  const bytes = encoder.encode(JSON.stringify({ blob, known:pins(known) }));
  if (bytes.length > 72 * 1024 - 16) throw new Error('联系人记录过多，请改用密钥备份文件恢复');
  const { key, iv, ct } = await Q.sealBytes(bytes, context(link));
  const qr = JSON.stringify([...fields(link), key]);
  const request = { id:link.id, publicKey:pub.x + '.' + pub.y, iv, ct:Q.b64enc(ct) };
  return { qr, request };
}

export async function unpackLink(link, payload) {
  try {
    const bytes = await Q.openBytes({ key:link.key, iv:payload.iv }, Q.b64dec(payload.ct), context(link));
    const { blob, known } = JSON.parse(decoder.decode(bytes));
    if (blob.username !== link.username || await Q.fingerprint(blob.pub) !== link.fp)
      throw new Error();
    return { blob, known:pins(known) };
  } catch {
    throw new Error('设备关联数据校验失败，请重新生成关联码');
  }
}
