// Only the device label, login/expiry dates and a public handle leave the server.
import { deriveAuth, unwrapIdentity, fingerprint } from './qcrypto.js';
import { prepareLink } from './device-link.js';
import { drawCode } from './verify.js';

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
  const stopLink = initLinkIssuer({ api, session, refreshDevices:() => { if (dialog.open) load(); } });
  dialog.addEventListener('close', () => { stopLink(); reset(); });
  return () => { stopLink(); reset(); dialog.close(); };
}

// Keep the one-time secret out of URLs, server requests and Web Storage.
function initLinkIssuer({ api, session, refreshDevices }) {
  const dialog = $('link-dialog');
  const form = $('link-form');
  const submit = $('link-create');
  const password = $('link-password');
  const status = $('link-status');
  const canvas = $('link-code');
  let generation = 0, activeId = '', stopWatching;

  function clear(cancel = true) {
    generation++;
    stopWatching?.();
    stopWatching = null;
    const id = activeId;
    activeId = '';
    canvas.width = 0;
    canvas.hidden = true;
    password.value = '';
    submit.disabled = false;
    form.hidden = false;
    status.textContent = '';
    if (cancel && id && session().token)
      api('POST', '/api/links/cancel', { id }, AbortSignal.timeout(5000)).catch(() => {});
  }
  function watch(id, deadline, gen) {
    let poll, checking = false;
    const tick = () => {
      if (gen !== generation || !dialog.open) return false;
      const remaining = Math.ceil((deadline - Date.now()) / 1000);
      if (remaining <= 0) {
        clear();
        status.textContent = '关联码已过期，请重新生成。';
        return false;
      }
      status.textContent = '剩余 ' + Math.floor(remaining / 60) + ':' +
        String(remaining % 60).padStart(2, '0') + ' · 仅限使用一次';
      return true;
    };
    const check = async () => {
      if (!tick() || checking) return;
      clearTimeout(poll);
      checking = true;
      try {
        const { active } = await api('POST', '/api/links/status', { id }, AbortSignal.timeout(8000));
        if (!tick()) return;
        if (!active) {
          clear(false);
          status.textContent = '关联码已使用或失效。请关闭窗口核对设备列表。';
          refreshDevices();
          return;
        }
      } catch { /* The local countdown still expires when offline. */ }
      checking = false;
      if (gen === generation) poll = setTimeout(check, 3000);
    };
    // Background tabs can suspend both timers. Recheck before waiting for either.
    const resume = () => { if (!document.hidden) check(); };
    if (!tick()) return;
    const timer = setInterval(tick, 1000);
    poll = setTimeout(check, 3000);
    document.addEventListener('visibilitychange', resume);
    window.addEventListener('pageshow', resume);
    stopWatching = () => {
      clearInterval(timer);
      clearTimeout(poll);
      document.removeEventListener('visibilitychange', resume);
      window.removeEventListener('pageshow', resume);
    };
  }
  $('link-open').onclick = () => {
    clear();
    dialog.showModal();
    password.focus();
  };
  $('link-close').onclick = () => dialog.close();
  dialog.onclose = () => clear();
  form.onsubmit = async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const gen = ++generation;
    const { token, username, fp, known, identity } = session();
    const current = () => gen === generation && dialog.open && session().token === token;
    const secret = password.value;
    password.value = '';
    submit.disabled = true;
    status.textContent = '正在验证本机身份…';
    try {
      const blob = JSON.parse(identity());
      const id = await unwrapIdentity(blob, username, secret);
      if (await fingerprint(id.pubJwk) !== fp) throw new Error('本机密钥有变动，请重新登录');
      const { request, qr } = await prepareLink(location.origin, blob, known);
      if (!current()) return;
      const start = Date.now();
      const { ttl } = await api('POST', '/api/links', request, AbortSignal.timeout(12000));
      if (!current()) {
        if (session().token === token) api('POST', '/api/links/cancel', { id:request.id }).catch(() => {});
        return;
      }
      activeId = request.id;
      drawCode(canvas, qr);
      form.hidden = true;
      canvas.hidden = false;
      watch(request.id, start + ttl, gen);
    } catch (err) {
      if (current()) {
        clear();
        status.textContent = err.status === 404 ? '请先更新服务端以支持扫码关联' :
          err.name === 'Error' ? err.message : '关联码生成失败，请重试';
      }
    }
  };
  return () => { clear(); dialog.close(); };
}
