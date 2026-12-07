// Service worker: aplikace funguje i bez připojení. Strategie „nejdřív síť, při výpadku cache“,
// takže nová verze se projeví hned po načtení a stará zůstane jako záloha offline. Požadavek obchází
// mezipaměť prohlížeče (cache: "no-cache" = vždy ověřit u serveru), aby se nepoužil starý CSS/JS.
const CACHE = "rozpocet-csmp-v43";
const FILES = ["./", "index.html", "css/app.css", "js/config.js", "js/theme-init.js", "js/vendor/supabase-2.119.0.js", "js/model.js", "js/xlsx.js", "js/drafts.js", "js/version.js", "js/store-local.js", "js/store-supabase.js", "js/app.js", "manifest.webmanifest", "icon.svg"];

self.addEventListener("install", e => {
    e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", e => {
    e.waitUntil(caches.keys()
        .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
        .then(() => self.clients.claim()));
});

self.addEventListener("fetch", e => {
    if (e.request.method !== "GET" || new URL(e.request.url).origin !== location.origin) return;
    e.respondWith(
        fetch(e.request.url, { cache: "no-cache", credentials: "same-origin" })
            .then(res => {
                if (!res.ok) return res;
                const copy = res.clone();
                caches.open(CACHE).then(c => c.put(e.request, copy));
                return res;
            })
            .catch(() => caches.match(e.request).then(r => r || caches.match("index.html")))
    );
});
