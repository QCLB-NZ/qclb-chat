// QCLB Service Worker：让安卓可“添加到主屏幕”以独立 App 方式运行，并负责系统通知。
// 只缓存静态外壳；/api/* 一律直连网络，绝不缓存（密文也不进缓存）。
const VERSION = 'qclb-shell-v35';
const SHELL = ['/', '/index.html', '/style.css', '/app.js', '/contacts.js', '/chat-ui.js', '/timeline.js', '/message-search.js', '/group-members.js', '/invitations.js', '/group-inbox.js', '/qcrypto.js', '/live-mls.js', '/live-chat.js', '/vendor/mls.js', '/verify.js', '/devices.js', '/backup.js', '/device-link.js', '/voice.js', '/android-documents.js', '/android-alerts.js', '/reactions.js', '/drafts.js', '/upload.js', '/file-parts.js', '/file-transfer.js', '/preferences.js', '/vendor/qrcode.js', '/vendor/jsQR.js', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('qclb-shell-') && k !== VERSION) await caches.delete(k);
    await self.clients.claim();
  })());
});

// 外壳：网络优先（保证拿到最新代码），断网时回退缓存
self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin ||
      !SHELL.includes(url.pathname) || url.search || e.request.headers.has('Authorization')) return;
  e.respondWith((async () => {
    try {
      const res = await fetch(e.request);
      if (res.status === 200 && !res.redirected) {
        // 存储已满也应返回成功的网络响应。
        try {
          const c = await caches.open(VERSION);
          await c.put(e.request, res.clone());
        } catch { /* best effort */ }
      }
      return res;
    } catch {
      const c = await caches.open(VERSION);
      const cached = await c.match(e.request) || (e.request.mode === 'navigate' && await c.match('/index.html'));
      return cached || Response.error();
    }
  })());
});

// 点击通知：回到已打开的窗口，否则新开
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) {
      c.postMessage({ type: 'open-peer', peer: e.notification.data && e.notification.data.peer });
      return c.focus();
    }
    return self.clients.openWindow('/');
  })());
});
