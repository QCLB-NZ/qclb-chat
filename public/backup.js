import * as Q from './qcrypto.js';

const $ = id => document.getElementById(id);

// Validate the envelope before accepting it from a file or rendering an export.
// Keep only fields emitted by wrapIdentity, even when a JSON file has extra fields.
export function backupEnvelope(source) {
  const { v, proto, username, iter, salt, iv, ct, pub, createdAt } = source;
  if (typeof username !== 'string' || !/^[a-z0-9][a-z0-9_.-]{2,31}$/.test(username) ||
      v !== 1 || proto !== Q.PROTO || iter !== Q.PBKDF2_ITER ||
      pub?.kty !== 'EC' || pub.crv !== 'P-256' || pub.d !== undefined ||
      ![pub.x, pub.y].every(value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value)) ||
      ![iv, salt, ct].every(value => typeof value === 'string' && value.length <= 4096) ||
      Q.b64dec(iv).length !== 12 || Q.b64dec(salt).length !== 16 || Q.b64dec(ct).length < 16)
    throw new Error('密钥备份格式错误');
  const { kty, crv, x, y } = pub;
  return { v, proto, username, iter, salt, iv, ct, pub:{ kty, crv, x, y },
    createdAt:Number.isSafeInteger(createdAt) ? createdAt : undefined };
}

export async function readBackup(file) {
  if (!file || file.size > 16384) throw new Error('请选择有效的 QCLB 密钥备份文件');
  try { return backupEnvelope(JSON.parse(await file.text())); }
  catch { throw new Error('不是有效的 QCLB 密钥备份文件'); }
}

export function initBackupCheck({ session, verified }) {
  const dialog = $('backup-dialog');
  const file = $('backup-file');
  const password = $('backup-password');
  const submit = $('backup-check');
  const status = $('backup-result');
  let attempt = 0;
  function reset() {
    attempt++;
    file.value = password.value = status.textContent = '';
    submit.disabled = false;
  }
  $('backup-open').onclick = () => {
    reset();
    dialog.showModal();
  };
  $('backup-close').onclick = () => dialog.close();
  dialog.onclose = reset;
  file.onchange = () => {
    attempt++;
    password.value = status.textContent = '';
    submit.disabled = false;
  };
  $('backup-form').onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const { token, username, fp } = session();
    const v = ++attempt;
    const current = () => dialog.open && v === attempt && session().token === token;
    const secret = password.value;
    password.value = '';
    submit.disabled = true;
    status.textContent = '正在本机解锁备份…';
    try {
      const blob = await readBackup(file.files[0]);
      if (blob.username !== username) throw new Error('备份属于其他账号');
      if (await Q.fingerprint(blob.pub) !== fp) throw new Error('备份与当前设备的身份指纹不一致');
      await Q.unwrapIdentity(blob, username, secret);
      if (!current()) return;
      verified(fp);
      file.value = '';
      status.textContent = '验证通过。备份可解锁，且与当前账号和密钥一致。';
    } catch (err) {
      if (current()) status.textContent = err.name === 'Error' ? err.message : '备份校验失败，请检查文件和口令';
    } finally {
      if (current()) submit.disabled = false;
    }
  };
  return () => { reset(); dialog.close(); };
}
