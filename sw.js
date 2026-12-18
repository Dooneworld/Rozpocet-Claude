// Service worker: aplikace funguje i bez připojení. Strategie „nejdřív síť, při výpadku cache“,
// takže nová verze se projeví hned po načtení a stará zůstane jako záloha offline. Požadavek obchází
// mezipaměť prohlížeče (cache: "no-cache" = vždy ověřit u serveru), aby se nepoužil starý CSS/JS.
const CACHE = "rozpocet-csmp-v108";
const FILES = ["./", "index.html", "css/app.css", "js/config.js", "js/theme-init.js", "js/vendor/supabase-2.119.0.js", "js/model.js", "js/xlsx.js", "js/drafts.js", "js/help.js", "js/changelog.js", "js/version.js", "js/store-local.js", "js/store-supabase.js", "js/app.js", "manifest.webmanifest", "icon.svg", "icon-test.svg", "manifest-test.webmanifest", "apple-touch-icon-test.png", "icon-192.png", "logo-csmp-znak.png"];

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
            // Síť selhala: vzít soubor z cache; když tam není (např. hned po aktivaci nové verze, která
            // smazala starou cache), zkusit síť ještě jednou obyčejně. Stránku (index.html) vracet jen
            // místo stránky – nikdy místo stylů nebo skriptu, jinak by se aplikace zobrazila bez vzhledu.
            .catch(async () => {
                const hit = await caches.match(e.request, { ignoreSearch: true });
                if (hit) return hit;
                if (e.request.mode === "navigate") {
                    const page = await caches.match("index.html");
                    if (page) return page;
                }
                return fetch(e.request);
            })
    );
});

// Push oznámení (migrace 039): obsah zašifrovaný serverovou funkcí notify-send → { title, body, url, tag }.
self.addEventListener("push", e => {
    let d = {};
    try { d = e.data ? e.data.json() : {}; } catch (_) { d = { body: e.data ? e.data.text() : "" }; }
    e.waitUntil(self.registration.showNotification(d.title || "Rozpočet", {
        body: d.body || "",
        tag: d.tag || undefined,
        icon: "icon-192.png",
        badge: "icon-192.png",
        lang: "cs",
        data: { url: d.url || self.registration.scope }
    }));
});

// Klepnutí na oznámení: přepne na otevřenou aplikaci a předá jí odkaz (#/rok/rozpočet/polozka/…),
// aplikace pak otevře změněnou položku; když aplikace otevřená není, otevře ji rovnou na odkazu.
self.addEventListener("notificationclick", e => {
    e.notification.close();
    const url = (e.notification.data && e.notification.data.url) || self.registration.scope;
    e.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(list => {
        const own = list.find(c => c.url.indexOf(self.registration.scope) === 0);
        if (own) {
            own.postMessage({ type: "open-url", url });
            return own.focus();
        }
        return self.clients.openWindow(url);
    }));
});
