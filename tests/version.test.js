const test = require("node:test");
const assert = require("node:assert/strict");
const V = require("../js/version.js");

function headers(obj) {
    const m = new Map(Object.entries(obj || {}).map(([k, v]) => [k.toLowerCase(), v]));
    return { get: k => (m.has(k.toLowerCase()) ? m.get(k.toLowerCase()) : null) };
}

/** Falešný server: files = { název: { etag?, body } }; calls zaznamenává požadavky. */
function fakeServer(files) {
    const calls = [];
    const fetchFn = async (url, opts) => {
        calls.push({ url, method: (opts && opts.method) || "GET", cache: opts && opts.cache });
        if (files.offline) throw new TypeError("Failed to fetch");
        const f = files[url.replace(/^https:\/\/app\//, "")];
        if (!f) return { ok: false, status: 404, headers: headers(), text: async () => "" };
        return { ok: true, status: 200, headers: headers(f.etag ? { ETag: f.etag } : {}), text: async () => f.body || "" };
    };
    return { fetchFn, calls };
}

test("hashText je stabilní a rozliší obsah", () => {
    assert.equal(V.hashText("abc"), V.hashText("abc"));
    assert.notEqual(V.hashText("abc"), V.hashText("abd"));
    assert.match(V.hashText(""), /^[0-9a-f]{8}$/);
});

test("otisk z hlaviček: ETag (i slabý), jinak Last-Modified, jinak null", () => {
    assert.equal(V.headerFingerprint(headers({ ETag: '"x1"' })), 'e:"x1"');
    assert.equal(V.headerFingerprint(headers({ ETag: 'W/"x1"' })), 'e:"x1"');
    assert.equal(V.headerFingerprint(headers({ "Last-Modified": "Mon, 07 Dec 2026 10:00:00 GMT" })), "m:Mon, 07 Dec 2026 10:00:00 GMT");
    assert.equal(V.headerFingerprint(headers({})), null);
    assert.equal(V.headerFingerprint(null), null);
});

test("první kontrola uloží výchozí verzi, změna ETagu = nová verze", async () => {
    const files = { "a.js": { etag: '"1"' }, "b.css": { etag: '"2"' } };
    const { fetchFn, calls } = fakeServer(files);
    const w = new V.VersionWatcher(fetchFn, "https://app/", ["a.js", "b.css"]);
    assert.equal(await w.check(), false);
    assert.equal(await w.check(), false);
    files["b.css"].etag = '"3"';
    assert.equal(await w.check(), true);
    assert.ok(calls.every(c => c.method === "HEAD" && c.cache === "no-store"), "stačí HEAD, bez mezipaměti");
});

test("bez ETagu se porovná obsah souboru", async () => {
    const files = { "a.js": { body: "verze 1" } };
    const { fetchFn, calls } = fakeServer(files);
    const w = new V.VersionWatcher(fetchFn, "https://app/", ["a.js"]);
    assert.equal(await w.check(), false);
    assert.ok(calls.some(c => c.method === "GET"));
    files["a.js"].body = "verze 2";
    assert.equal(await w.check(), true);
});

test("offline nebo chybějící soubor = nelze zjistit, výchozí verze se nemění", async () => {
    const files = { "a.js": { etag: '"1"' }, offline: true };
    const { fetchFn } = fakeServer(files);
    const w = new V.VersionWatcher(fetchFn, "https://app/", ["a.js"]);
    assert.equal(await w.check(), null);
    assert.equal(w.baseline, null);
    files.offline = false;
    assert.equal(await w.check(), false);
    files.offline = true;
    assert.equal(await w.check(), null);
    files.offline = false;
    assert.equal(await w.check(), false, "po výpadku je verze stále stejná");
    const w2 = new V.VersionWatcher(fetchFn, "https://app/", ["a.js", "chybi.js"]);
    assert.equal(await w2.check(), null);
});

test("automatické obnovení ne znovu hned po předchozím (ochrana proti smyčce)", () => {
    const now = 10 * 60 * 1000;
    assert.equal(V.reloadAllowed(null, now), true);
    assert.equal(V.reloadAllowed(String(now - 30 * 1000), now), false);
    assert.equal(V.reloadAllowed(String(now - V.RELOAD_COOLDOWN - 1), now), true);
    assert.equal(V.reloadAllowed("nesmysl", now), true);
});

test("seznam hlídaných souborů obsahuje index.html i service worker", () => {
    assert.ok(V.FILES.includes("./"));
    assert.ok(V.FILES.includes("sw.js"));
    assert.ok(V.FILES.includes("js/app.js"));
});
