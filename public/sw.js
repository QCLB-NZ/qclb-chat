// QCLB Service Worker：让安卓可“添加到主屏幕”以独立 App 方式运行，并负责系统通知。
// 只缓存静态外壳；/api/* 一律直连网络，绝不缓存（密文也不进缓存）。
const VERSION = 'qclb-shell-v103';
const SHELL = ['/', '/index.html', '/style.css', '/app.js', '/contacts.js', '/chat-ui.js', '/timeline.js', '/message-search.js', '/group-members.js', '/invitations.js', '/group-inbox.js', '/qcrypto.js', '/live-mls.js', '/live-chat.js', '/vendor/mls.js', '/verify.js', '/devices.js', '/backup.js', '/device-link.js', '/voice.js', '/android-documents.js', '/android-alerts.js', '/reactions.js', '/quotes.js', '/drafts.js', '/upload.js', '/upload-store.js', '/file-parts.js', '/file-transfer.js', '/preferences.js', '/notifications.js', '/vendor/qrcode.js', '/vendor/jsQR.js', '/manifest.webmanifest', '/icon-192.png', '/icon-512.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('qclb-shell-') && k !== VERSION) await caches.delete(k);
    await self.clients.claim();
    try {
      for (const n of await self.registration.getNotifications()) {
        if (n.tag.startsWith('qclb-') && n.data?.peer) n.close();
      }
    } catch { /* Older browsers may not support notification enumeration. */ }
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

// Bind each notification to the browser-assigned ID of its issuing window.
self.addEventListener('message', event => {
  if (event.data?.type === 'qclb-window-id' && event.source?.type === 'window')
    event.ports[0]?.postMessage(event.source.id);
});

function requestOpen(client, route) {
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => finish(false), 2000);
    function finish(ok) {
      clearTimeout(timer);
      channel.port1.close();
      resolve(ok);
    }
    channel.port1.onmessage = event => finish(event.data === true);
    try { client.postMessage({ type:'qclb-open-notice', route }, [channel.port2]); }
    catch { finish(false); }
  });
}

self.addEventListener('notificationclick', event => {
  const { client, route } = event.notification.data || {};
  event.notification.close();
  if (typeof client !== 'string' || typeof route !== 'string') return;
  event.waitUntil((async () => {
    const page = await self.clients.get(client);
    // Never forward a notification to a different account or a replacement tab.
    if (!page) return self.clients.openWindow('/');
    if (page.type === 'window' && await requestOpen(page, route)) await page.focus();
  })().catch(() => {}));
});
