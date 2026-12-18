/*
 * Rozpočet ČSMP – rozpoznání nové verze aplikace (bez DOM).
 *
 * Otevřená karta prohlížeče běží na kódu, který si načetla při otevření; po nasazení nové verze
 * (Cloudflare Pages) by tak zůstala na staré, dokud ji uživatel ručně neobnoví. Proto se aplikace
 * občas zeptá serveru na „otisk“ svých souborů (ETag / Last-Modified, jinak hash obsahu) a porovná ho
 * s otiskem z doby načtení. Když se liší, je nasazená nová verze a stránku je potřeba načíst znovu.
 * Nevyžaduje žádný krok sestavení ani ruční číslo verze.
 */
(function (global) {
    "use strict";

    /** Soubory, jejichž změna znamená novou verzi ('./' = index.html; knihovna v js/vendor má verzi v názvu, takže se změní index.html). */
    const FILES = ["./", "sw.js", "css/app.css", "js/config.js", "js/theme-init.js", "js/model.js",
        "js/xlsx.js", "js/drafts.js", "js/help.js", "js/changelog.js", "js/version.js", "js/store-local.js", "js/store-supabase.js", "js/app.js"];

    /** Jak často nejvýš se ptát serveru (kontroluje se i při návratu na kartu). */
    const MIN_INTERVAL = 60 * 1000;
    /** Pravidelná kontrola, když je karta otevřená a viditelná. */
    const POLL_INTERVAL = 5 * 60 * 1000;
    /** Po automatickém obnovení stránky se další automatické obnovení nejdřív za tuto dobu (ochrana proti smyčce). */
    const RELOAD_COOLDOWN = 2 * 60 * 1000;

    /** Rychlý (nekryptografický) hash textu – FNV-1a, 32 bitů, jako hex. */
    function hashText(text) {
        let h = 0x811c9dc5;
        for (let i = 0; i < text.length; i++) {
            h ^= text.charCodeAt(i);
            h = Math.imul(h, 0x01000193) >>> 0;
        }
        return ("0000000" + h.toString(16)).slice(-8);
    }

    /** Otisk souboru z hlaviček odpovědi (ETag, jinak Last-Modified); null, když server žádnou nedal. */
    function headerFingerprint(headers) {
        if (!headers || typeof headers.get !== "function") return null;
        const etag = headers.get("etag");
        if (etag) return "e:" + etag.replace(/^W\//, "");
        const modified = headers.get("last-modified");
        return modified ? "m:" + modified : null;
    }

    /**
     * Hlídač verze. fetchFn = window.fetch (v testech náhrada), base = adresa aplikace (složka s index.html).
     * check() vrací true = nová verze, false = beze změny, null = nelze zjistit (offline, chyba serveru).
     */
    function VersionWatcher(fetchFn, base, files) {
        this.fetch = fetchFn;
        this.base = base || "";
        this.files = files || FILES;
        this.baseline = null;
    }

    /** Otisk jednoho souboru: HEAD (hlavičky), když nestačí, tak GET a hash obsahu. Obchází mezipaměť. */
    VersionWatcher.prototype._file = async function (name) {
        const url = this.base + name;
        const opts = { cache: "no-store", credentials: "same-origin" };
        const head = await this.fetch(url, Object.assign({ method: "HEAD" }, opts));
        if (!head.ok) throw new Error("HTTP " + head.status);
        const fp = headerFingerprint(head.headers);
        if (fp) return fp;
        const res = await this.fetch(url, opts);
        if (!res.ok) throw new Error("HTTP " + res.status);
        return "h:" + hashText(await res.text());
    };

    /** Otisk celé aplikace, nebo null, když se nepodařilo zjistit všechny soubory. */
    VersionWatcher.prototype.snapshot = async function () {
        try {
            const parts = await Promise.all(this.files.map(f => this._file(f)));
            return this.files.map((f, i) => f + "=" + parts[i]).join("\n");
        } catch (e) {
            return null;
        }
    };

    /** První úspěšné zjištění se zapamatuje jako výchozí verze; další se s ní porovnávají. */
    VersionWatcher.prototype.check = async function () {
        const snap = await this.snapshot();
        if (snap === null) return null;
        if (this.baseline === null) { this.baseline = snap; return false; }
        return snap !== this.baseline;
    };

    /** Smí se stránka obnovit automaticky? (ne znovu hned po předchozím automatickém obnovení) */
    function reloadAllowed(lastReloadAt, now) {
        const last = Number(lastReloadAt) || 0;
        return !(last && now - last >= 0 && now - last < RELOAD_COOLDOWN);
    }

    const api = { FILES, MIN_INTERVAL, POLL_INTERVAL, RELOAD_COOLDOWN, hashText, headerFingerprint, VersionWatcher, reloadAllowed };

    if (typeof module !== "undefined" && module.exports) module.exports = api;
    else global.BudgetVersion = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
