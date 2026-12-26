// Only the device label, login/expiry dates and a public handle leave the server.
import { deriveAuth } from './qcrypto.js';

const $ = id => document.getElementById(id);
const format = ts => new Date(ts).toLocaleString('zh-CN', {
  month:'short', day:'numeric', hour:'2-digit', minute:'2-digit',
});

export function initDevices({ api, session }) {
  const dialog = $('devices-dialog');
  const list = $('devices-list');
  const status = $('devices-status');
  const revoke = $('revoke-form');
  const password = $('revoke-password');
  const others = $('revoke-others');
  const refresh = $('devices-refresh');
  const submit = $('revoke-submit');
  let version = 0, target;

  function cancelRevoke() {
    target = null;
    revoke.hidden = true;
    password.value = '';
    status.textContent = '';
  }
  function reset() {
    version++;
    list.replaceChildren();
    cancelRevoke();
    others.hidden = true;
    refresh.disabled = submit.disabled = false;
  }
  function valid(v) {
    return dialog.open && version === v && session().token;
  }
  function confirmRevoke(scope, name) {
    if (submit.disabled) return;
    cancelRevoke();
    target = scope;
    $('revoke-title').textContent = '确认退出' + name + '？';
    revoke.hidden = false;
    password.focus();
  }
  function row(device) {
    const li = document.createElement('li');
    const info = document.createElement('div');
    const heading = document.createElement('strong');
    const time = document.createElement('small');
    heading.textContent = device.device;
    const started = device.createdAt ? format(device.createdAt) + ' 登录 · ' : '';
    time.textContent = started + format(device.expiresAt) + ' 到期';
    info.append(heading, time);
    li.append(info);
    if (device.current) {
      const tag = document.createElement('span');
      tag.className = 'device-current';
      tag.textContent = '本机';
      li.append(tag);
    } else {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = '退出';
      button.className = 'device-exit';
      button.onclick = () => confirmRevoke({ id:device.id }, '「' + device.device + '」的这次登录');
      li.append(button);
    }
    return li;
  }
  async function load(message = '') {
    reset();
    const v = version;
    status.textContent = '正在获取登录记录…';
    refresh.disabled = true;
    try {
      const { sessions } = await api('GET', '/api/sessions', null, AbortSignal.timeout(12000));
      if (!valid(v)) return;
      list.replaceChildren(...sessions.map(row));
      others.hidden = sessions.length < 2;
      status.textContent = message || (others.hidden ? '仅本机会话有效' : '');
    } catch (err) {
      if (valid(v)) status.textContent = err.status === 404 ? '当前服务器暂不支持设备管理' : '无法读取登录记录，请刷新';
    } finally {
      if (valid(v)) refresh.disabled = false;
    }
  }
  revoke.onsubmit = async event => {
    event.preventDefault();
    if (!target || submit.disabled) return;
    const v = version;
    const { username, token } = session();
    const scope = target;
    const secret = password.value;
    password.value = '';
    refresh.disabled = submit.disabled = true;
    status.textContent = '正在验证…';
    try {
      const auth = await deriveAuth(username, secret);
      if (!valid(v) || session().token !== token || target !== scope) return;
      const result = await api('POST', '/api/sessions/revoke', { ...scope, auth }, AbortSignal.timeout(15000));
      if (valid(v)) await load('已退出 ' + result.revoked + ' 个会话');
    } catch (err) {
      if (!valid(v)) return;
      if (err.status === 404) await load('会话已结束');
      else status.textContent = err.status ? err.message : '未收到退出结果，请刷新确认';
    } finally {
      if (valid(v)) refresh.disabled = submit.disabled = false;
    }
  };
  $('devices-open').onclick = () => {
    dialog.showModal();
    load();
  };
  $('devices-close').onclick = () => dialog.close();
  $('revoke-cancel').onclick = cancelRevoke;
  refresh.onclick = () => load();
  others.onclick = () => confirmRevoke({ others:true }, '其他所有会话');
  dialog.addEventListener('close', reset);
  return () => { reset(); dialog.close(); };
}
