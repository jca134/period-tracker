// Service worker: shows reminders. Reminder text is encrypted with the user's key,
// which lives only on this device (IndexedDB), so it's decrypted here.

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

function b64d(str) {
  const s = str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4);
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function getKey() {
  return new Promise((resolve) => {
    const r = indexedDB.open('cycle', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('keys');
    r.onerror = () => resolve(null);
    r.onsuccess = () => {
      try {
        const q = r.result.transaction('keys').objectStore('keys').get('dek');
        q.onsuccess = () => resolve(q.result?.key || null);
        q.onerror = () => resolve(null);
      } catch { resolve(null); }
    };
  });
}

async function decrypt(b64) {
  const key = await getKey();
  if (!key) return null;
  const data = b64d(b64);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.slice(0, 12) }, key, data.slice(12));
  return JSON.parse(new TextDecoder().decode(plain));
}

self.addEventListener('push', (event) => {
  event.waitUntil((async () => {
    let msg = { title: 'Period Tracker', body: 'You have a reminder. Open the app to see it.' };
    try {
      const data = event.data ? event.data.json() : {};
      if (data.enc) {
        const m = await decrypt(data.enc).catch(() => null);
        if (m) msg = m;
      } else if (data.title) {
        msg = data;
      }
    } catch {}
    // App icon badge: 1 = set (fertile window), 0 = clear.
    try {
      if (msg.badge === 1 && self.navigator.setAppBadge) await self.navigator.setAppBadge(1);
      if (msg.badge === 0 && self.navigator.clearAppBadge) await self.navigator.clearAppBadge();
    } catch {}
    await self.registration.showNotification(msg.title, {
      body: msg.body,
      icon: '/period-tracker/icons/icon-192.png',
      badge: '/period-tracker/icons/icon-192.png',
      data: { url: '/period-tracker/' },
    });
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of all) {
      if ('focus' in c) return c.focus();
    }
    return self.clients.openWindow('/period-tracker/');
  })());
});
