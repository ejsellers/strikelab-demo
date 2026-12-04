// StrikeLab's service worker: it only shows price alerts pushed by your StrikeLab server (Web Push), so they reach you
// while the browser runs even with no StrikeLab tab open. It caches nothing and doesn't touch page requests.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('push', e => {
  let d = {}; try { d = e.data ? e.data.json() : {}; } catch { d = {body: e.data ? e.data.text() : ''}; }
  e.waitUntil(self.registration.showNotification(d.title || 'StrikeLab alert', {body: d.body || '', tag: d.tag || 'sl', renotify: true, icon: '/favicon.svg', data: {url: d.url || '/'}}));
});
// Clicking it opens the alert's chart: in a StrikeLab tab if one is open, else a new one.
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL(e.notification.data?.url || '/', self.location.origin).href;
  e.waitUntil(self.clients.matchAll({type: 'window', includeUncontrolled: true}).then(ws => {
    const w = ws.find(x => new URL(x.url).origin === self.location.origin);
    if (!w) return self.clients.openWindow(url);
    w.postMessage({go: url});
    return w.focus();
  }));
});
