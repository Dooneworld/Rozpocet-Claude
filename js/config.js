/*
 * Nastavení připojení k databázi Supabase – zvlášť pro ostrou aplikaci a pro testovací prostředí.
 *
 * Která databáze se použije, určuje adresa stránky:
 *   - ostrá aplikace (PROD_HOSTS, tj. https://rozpocet-csmp.pages.dev)  → ostrá databáze (PROD),
 *   - cokoli jiného: testovací větev https://test.rozpocet-csmp.pages.dev, náhledy pull requestů
 *     (https://<cokoli>.rozpocet-csmp.pages.dev), localhost …              → testovací databáze (TEST).
 * Náhledy a zkoušky tak nikdy nesahají na ostrá data.
 *
 * Prázdné hodnoty = aplikace běží v režimu „data jen v tomto prohlížeči“ (vhodné na vyzkoušení).
 * Údaje jsou ze Supabase → Project Settings → API Keys (viz docs/NASAZENI.md a docs/TESTOVACI-PROSTREDI.md):
 *   supabaseUrl      – „Project URL“, např. https://abcdefghijkl.supabase.co
 *   supabaseAnonKey  – veřejný klíč „anon“ / „publishable“
 *
 * Oba údaje jsou veřejné (vidí je každý prohlížeč); data chrání přihlášení a oprávnění v databázi.
 * NIKDY sem nevkládejte klíč „service_role“ / „secret“ ani heslo k databázi.
 */
(function () {
    "use strict";

    /** Adresy ostré aplikace (vlastní doménu, až bude, přidejte sem). */
    const PROD_HOSTS = ["rozpocet-csmp.pages.dev"];

    const PROD = {
        supabaseUrl: "https://oudniizkiccgtrsdiieo.supabase.co",
        supabaseAnonKey: "sb_publishable_eVhh9gFs4hXE6xYx3QWNvA_tT5dFr8S"
    };

    /** Testovací databáze (druhý projekt Supabase rozpocet-csmp-test). Prázdné = test běží s daty jen v prohlížeči. */
    const TEST = {
        supabaseUrl: "https://crbdpagpeyxysbqdlwar.supabase.co",
        supabaseAnonKey: "sb_publishable_eOc15e0oNKzil6IF4DQUNw_0sF7nfck"
    };

    const host = (typeof location !== "undefined" && location.hostname) || "";
    const isProd = PROD_HOSTS.indexOf(host) >= 0;

    window.APP_CONFIG = Object.assign({ environment: isProd ? "prod" : "test" }, isProd ? PROD : TEST);

    // Testovací prostředí je na první pohled poznat: štítek „TEST“ nahoře, „TEST ·“ v názvu karty a oranžová ikona karty.
    function setTestIcon() {
        const head = document.head;
        if (!head) return;
        const current = head.querySelector('link[rel="icon"]');
        if (current && current.getAttribute("href") === TEST_ICON) return;
        head.querySelectorAll('link[rel~="icon"]').forEach(function (l) { l.parentNode.removeChild(l); });
        const link = document.createElement("link");
        link.rel = "icon";
        link.type = "image/svg+xml";
        link.href = TEST_ICON;
        head.appendChild(link);
    }
    const TEST_ICON = "icon-test.svg?v=2";

    // Ikona a manifest pro „Přidat na plochu“ (iPhone/iPad bere apple-touch-icon, Android manifest).
    // Prohlížeč si je přečte až ve chvíli přidání na plochu, proto stačí odkazy v hlavičce vyměnit hned
    // při načtení. Testovací soubory mají jiné názvy, takže se nemíchají s mezipamětí ostré ikony.
    // V ostré aplikaci (isProd) se nic nemění – zůstává modrá apple-touch-icon.png a manifest.webmanifest.
    const TEST_TOUCH_ICON = "apple-touch-icon-test.png";
    const TEST_MANIFEST = "manifest-test.webmanifest";
    function setTestHomeScreen() {
        const head = document.head;
        if (!head) return;
        head.querySelectorAll('link[rel="apple-touch-icon"], link[rel="apple-touch-icon-precomposed"]').forEach(function (l) {
            if (l.getAttribute("href") !== TEST_TOUCH_ICON) l.setAttribute("href", TEST_TOUCH_ICON);
        });
        if (!head.querySelector('link[rel="apple-touch-icon"]')) {
            const t = document.createElement("link");
            t.rel = "apple-touch-icon";
            t.href = TEST_TOUCH_ICON;
            head.appendChild(t);
        }
        const m = head.querySelector('link[rel="manifest"]');
        if (m && m.getAttribute("href") !== TEST_MANIFEST) m.setAttribute("href", TEST_MANIFEST);
    }
    if (!isProd && typeof document !== "undefined") setTestHomeScreen();

    if (!isProd && typeof document !== "undefined") {
        const mark = function () {
            if (document.getElementById("envBadge")) return;
            const b = document.createElement("div");
            b.id = "envBadge";
            b.textContent = "TEST";
            b.title = "Testovací prostředí – změny se nedostanou do ostré aplikace";
            b.setAttribute("style", "position:fixed;left:50%;top:0;transform:translateX(-50%);z-index:99999;" +
                "background:#d97706;color:#fff;font:700 11px/1 system-ui,sans-serif;letter-spacing:.12em;" +
                "padding:3px 10px 4px;border-radius:0 0 6px 6px;pointer-events:none;opacity:.92");
            document.body.appendChild(b);
            if (document.title.indexOf("TEST") !== 0) document.title = "TEST · " + document.title;
            // oranžová ikona na kartě prohlížeče (ostrá aplikace má dál modrou icon.svg)
            // Prohlížeče si ikonu karty pamatují, proto se starý odkaz nahradí novým prvkem (pouhá změna href
            // se v některých prohlížečích po obnovení stránky neprojeví).
            setTestIcon();
            setTestHomeScreen();
            window.addEventListener("load", setTestIcon);
            window.addEventListener("pageshow", setTestIcon);
        };
        if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mark);
        else mark();
    }
})();
