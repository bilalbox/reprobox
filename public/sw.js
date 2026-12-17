// Offline app shell. The production build replaces the placeholder below with
// { version, urls } listing every file the app needs (tools/offline-manifest.mjs).
// Unbuilt (dev server), SHELL is null and this worker caches nothing.
// VM images are never cached here: they live in OPFS (src/lib/artifact-store.ts).
const SHELL = /*__REPROBOX_SHELL__*/ null;
const CACHE_PREFIX = "reprobox-shell-";
// Caches from earlier Reprobox releases that may be removed on activation.
const LEGACY_CACHES = ["net-jvm-lab-shell-v1"];
const CACHE_NAME = SHELL ? `${CACHE_PREFIX}${SHELL.version}` : null;

/** Browsers reject redirected responses for navigations; serve a plain copy. */
function unredirected(response) {
  if (!response.redirected) return response;
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

self.addEventListener("install", (event) => {
  if (!SHELL) return;
  // Precache the complete shell. addAll rejects if any request fails, which
  // fails the install and leaves the previous worker and cache in charge.
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) =>
      cache.addAll(SHELL.urls.map((url) => new Request(url, { cache: "reload" }))),
    ),
  );
  // No skipWaiting: open pages keep the shell version they loaded with.
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keep = CACHE_NAME;
      for (const key of await caches.keys()) {
        const ours = key.startsWith(CACHE_PREFIX) || LEGACY_CACHES.includes(key);
        if (ours && key !== keep) await caches.delete(key);
      }
      if (SHELL) await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  if (!SHELL) return;
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/artifacts/")) return;

  event.respondWith(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      // Navigations get the cached HTML of this shell version, so its hashed
      // asset references always resolve from the same cache. The HTML is
      // cached as "/" (production redirects /index.html to "/").
      if (req.mode === "navigate") {
        const html = await cache.match("/");
        if (html) return unredirected(html);
        return fetch(req);
      }
      const cached = await cache.match(req, { ignoreSearch: false });
      if (cached) return unredirected(cached);
      return fetch(req);
    })(),
  );
});
