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
  let selection;

  function clearSelection() {
    selection = null;
    password.value = status.textContent = '';
    password.disabled = submit.disabled = true;
  }
  function reset() {
    clearSelection();
    file.value = '';
  }
  $('backup-open').onclick = () => {
    reset();
    dialog.showModal();
  };
  $('backup-close').onclick = () => dialog.close();
  dialog.onclose = () => { if (!dialog.open) reset(); };
  file.onchange = async () => {
    clearSelection();
    const selected = file.files[0];
    if (!selected) return;
    const { token, username, fp } = session();
    const check = {
      current() {
        const now = session();
        return selection === check && dialog.open && selected === file.files[0] &&
          token === now.token && username === now.username && fp === now.fp;
      },
    };
    selection = check;
    status.textContent = '正在本机检查备份…';
    try {
      const blob = await readBackup(selected);
      if (!check.current()) return;
      if (blob.username !== username) throw new Error('备份属于其他账号');
      if (await Q.fingerprint(blob.pub) !== fp) throw new Error('备份与当前设备的身份指纹不一致');
      if (!check.current()) return;
      check.blob = blob;
      password.disabled = submit.disabled = false;
      status.textContent = '账号和当前身份指纹匹配。仍需输入解锁口令才能完成验证。';
    } catch (err) {
      if (check.current()) status.textContent = err.name === 'Error' ? err.message : '不是有效的 QCLB 密钥备份文件';
    }
  };
  $('backup-form').onsubmit = async event => {
    event.preventDefault();
    const check = selection;
    if (submit.disabled || !check?.blob || !check.current()) return;
    const { username, fp } = session();
    const secret = password.value;
    password.value = '';
    password.disabled = submit.disabled = true;
    status.textContent = '正在本机解锁备份…';
    try {
      await Q.unwrapIdentity(check.blob, username, secret);
    } catch (err) {
      if (!check.current()) return;
      password.disabled = submit.disabled = false;
      status.textContent = err.name === 'Error' ? err.message : '备份校验失败，请检查文件和口令';
      return;
    }
    if (!check.current()) return;
    // An older cached app records success with no return value and can throw on quota.
    let recorded;
    try { recorded = verified(fp); }
    catch { recorded = false; }
    reset();
    status.textContent = recorded === false
      ? '验证通过，但未保存验证记录。请释放本机空间后重新选择文件验证。'
      : '验证通过。备份可解锁，且与当前账号和密钥一致。';
  };
  return () => { reset(); dialog.close(); };
}
