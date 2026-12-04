// Stage service worker: the whole app is stored on the phone the first time it opens,
// and from then on it always starts from that copy, online or not.
//  - install: download every file in PRECACHE (all of it, or the install fails and retries next start)
//  - fetch: answer from the stored copy first (instant, works offline); when online, refresh the copy
//    in the background so the next start gets the new version. Never makes the app wait for the network.
const CACHE = 'stage-v4';
const PRECACHE = ['./', './index.html', './pedal.js', './manifest.webmanifest', './icon-192.png', './icon-512.png',
  '../zoom-effect-mappings-ms60bp.json'];

self.addEventListener('install', e => {
  e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    // cache: 'reload' skips the HTTP cache so a new version is really fetched
    await c.addAll(PRECACHE.map(u => new Request(u, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== CACHE) await caches.delete(k);
    await self.clients.claim();
    for (const c of await self.clients.matchAll()) c.postMessage({ type: 'offline-ready' });
  })());
});

self.addEventListener('message', e => {
  if (e.data === 'status') e.source.postMessage({ type: 'offline-ready' });
  // the page lists every file it loaded (the shared pedal modules in the site root); store them too
  if (e.data?.type === 'store') e.waitUntil((async () => {
    const c = await caches.open(CACHE);
    for (const u of e.data.urls) if (new URL(u).origin === location.origin && !(await c.match(u))) {
      try { const r = await fetch(u); if (r.ok) await c.put(u, r); } catch {}
    }
  })());
});

async function refresh(req, key, isPage) {
  try {
    // a navigation Request cannot be re-sent with options, so fetch the page by URL
    const r = await fetch(isPage ? req.url : req, { cache: 'no-cache' });
    if (r.ok && r.type === 'basic') {
      const c = await caches.open(CACHE);
      const old = await c.match(key);
      await c.put(key, r.clone());
      // tell the app when the stored app page changed, so it can say "update ready"
      if (old && isPage && (await old.text()) !== (await r.clone().text()))
        for (const cl of await self.clients.matchAll()) cl.postMessage({ type: 'update-ready' });
    }
    return r;
  } catch { return null; }
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== location.origin) return;
  // every page navigation inside the app is answered with the stored app page
  const isPage = req.mode === 'navigate';
  const key = isPage ? './index.html' : req;
  e.respondWith((async () => {
    const hit = await caches.match(key, { ignoreSearch: true });
    const net = refresh(req, key, isPage);
    if (hit) { e.waitUntil(net); return hit; }
    return (await net) || new Response('Offline and not stored yet', { status: 503 });
  })());
});
