/*
 * Dakiya's service worker. It does two things:
 *  - keeps a copy of the app itself, so it opens (without mail) when there is no connection;
 *  - shows a notification when the server pushes one, even with Dakiya closed.
 * Mail and everything else under /api/ is never stored here.
 */
const SHELL = 'dakiya-shell-v1';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // Drop the copies kept by an earlier version of this file.
      for (const name of await caches.keys()) if (name !== SHELL) await caches.delete(name);
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  // Pages that are not the app: protected messages, files sent as links, the agents' server. Never kept as its shell.
  if (/^\/(m|files)\//.test(url.pathname) || url.pathname === '/mcp') return;

  if (request.mode === 'navigate') {
    // Always the newest page when online; the kept copy only when the network fails.
    event.respondWith(
      (async () => {
        try {
          const fresh = await fetch(request);
          if (fresh.ok) (await caches.open(SHELL)).put('/', fresh.clone());
          return fresh;
        } catch {
          return (await caches.match('/')) ?? Response.error();
        }
      })(),
    );
    return;
  }

  // Built files carry a fingerprint in their name, so a kept copy is never out of date.
  if (url.pathname.startsWith('/assets/') || /\/(icon-\d+\.png|manifest\.webmanifest)$/.test(url.pathname)) {
    event.respondWith(
      (async () => {
        const kept = await caches.match(request);
        if (kept) return kept;
        const fresh = await fetch(request);
        if (fresh.ok) (await caches.open(SHELL)).put(request, fresh.clone());
        return fresh;
      })(),
    );
  }
});

self.addEventListener('push', (event) => {
  let message = { title: 'New mail', body: '' };
  try {
    message = { ...message, ...event.data.json() };
  } catch {
    // A push that cannot be read still means mail arrived.
  }
  // The sender's picture (contact photo or brand logo, as chosen under Sender pictures) when the server gave one.
  event.waitUntil(
    self.registration.showNotification(message.title, {
      body: message.body,
      tag: message.tag || 'dakiya-new-mail',
      icon: message.icon || '/icon-192.png',
      badge: '/icon-192.png',
      data: { url: message.url || '/' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(
    (async () => {
      const open = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      // An open Dakiya is brought forward and told what to show; otherwise one opens on it.
      if (open.length > 0) {
        open[0].postMessage({ type: 'dakiya-open', url });
        return open[0].focus();
      }
      return self.clients.openWindow(url);
    })(),
  );
});
