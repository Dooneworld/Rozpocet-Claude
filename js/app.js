/*
 * Rozpočet ČSMP – uživatelské rozhraní.
 *
 * Data obstarává „store“:
 *  - SupabaseStore (js/store-supabase.js): sdílená databáze, přihlášení, oprávnění, realtime,
 *    kontrola souběžných úprav – použije se, když je vyplněn js/config.js;
 *  - LocalStore (js/store-local.js): data jen v tomto prohlížeči – pro vyzkoušení bez databáze.
 */
(function () {
    "use strict";

    const M = window.BudgetModel;
    const D = window.BudgetDrafts;
    const V = window.BudgetVersion;
    const H = window.BudgetHelp;
    const UI_KEY = "rozpocet-csmp:ui:v1";
    const META_KEY = "rozpocet-csmp:meta:v1";
    const SETTINGS_KEY = "rozpocet-csmp:settings:v1";
    const APPSET_KEY = "rozpocet-csmp:app-settings:v1"; // kopie nastavení aplikace (název, motiv) pro rychlé vykreslení
    const ANNOUNCE_KEY = "rozpocet-csmp:announcement-hidden:v1"; // skryté oznámení (čas jeho poslední změny)
    const ACTIVITY_KEY = "rozpocet-csmp:activity:v1"; // poslední aktivita uživatele (sdílená mezi okny)
    const RELOAD_KEY = "rozpocet-csmp:version-reload"; // čas posledního automatického obnovení (sessionStorage)
    const EDIT_SESSION_KEY = "rozpocet-csmp:edit-mode"; // režim úprav v této kartě (sessionStorage, do zavření karty)
    const PREFS_KEY = "rozpocet-csmp:prefs:v1"; // kopie osobního nastavení (u účtu od migrace 023) + userId, komu patří
    const THEMES = [
        { value: "system", label: "Podle systému", hint: "Řídí se nastavením telefonu nebo počítače." },
        { value: "light", label: "Světlý" },
        { value: "dark", label: "Tmavý" }
    ];

    const $ = id => document.getElementById(id);
    const fmt = new Intl.NumberFormat("cs-CZ", { maximumFractionDigits: 2 });
    // částky vždy s haléři (dvě desetinná místa)
    const fmtMoney = new Intl.NumberFormat("cs-CZ", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const money = n => fmtMoney.format(Number(n) || 0) + "\u00a0Kč"; // nezalomitelná mezera: měna nikdy na dalším řádku
    // částka bez měny – do sloupců Alokováno / Vyčerpáno / Zbývá, kde je měna v záhlaví
    const amtCol = n => fmtMoney.format(Number(n) || 0);
    const CUR = " (Kč)";
    const esc = s => String(s === null || s === undefined ? "" : s)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

    const config = window.APP_CONFIG || {};
    const remote = !!(config.supabaseUrl && config.supabaseAnonKey);
    let store;
    // searchAll = „Hledat všude“ (všechny rozpočty roku), searchPast = i minulé roky
    let ui = { year: null, budget: null, view: "budget", adminTab: "users", settingsTab: "account", search: "", searchAll: false, searchPast: false };
    // null = výchozí motiv podle administrátora (Administrace → Nastavení). Volba se ukládá k účtu
    // (migrace 022); localStorage drží jen kopii pro rychlé vykreslení a userId, komu patří.
    let settings = { theme: null, userId: null };
    let cachedAppSettings = M.normalizeAppSettings(readJsonSafe(APPSET_KEY));
    // osobní nastavení: start, sbalené kapitoly, výchozí rozbalení, vlastní skryté sloupce, hustota (Nastavení → Zobrazení)
    let prefs = M.normalizePrefs(readJsonSafe(PREFS_KEY));
    let prefsOwner = (readJsonSafe(PREFS_KEY) || {}).userId || null;
    let prefsTimer = null;
    let recoveryLink = false; // aplikace otevřená z odkazu pro obnovu hesla (e-mail)
    let newcomer = false; // první přihlášení (dočasné heslo nebo zatím prázdné nastavení u účtu) → úvodní průvodce
    let starting = true; // během otevírání po přihlášení se „naposledy otevřený rozpočet“ nepřepisuje
    let prefsBudget = null; // rozpočet zvolený v Nastavení → Skryté sloupce
    let meta = { lastExport: null, changesSinceExport: 0 };
    let editing = null; // { kind: "item"|"chapter", id, version } – otevřený formulář úprav
    let formGuard = null; // { key, initial, version, original, dirty } – rozepsaný formulář s konceptem
    const drafts = new D.DraftStore((() => { try { return window.localStorage; } catch (e) { return null; } })());
    let adminData = null; // poslední načtená data záložky Administrace
    const rightsSel = { role: null, budget: null }; // výběr v kartě Podrobná práva v kapitolách

    // ------------------------------------------------------------ úložiště nastavení

    function readJsonSafe(key) {
        try { return JSON.parse(localStorage.getItem(key)); } catch (e) { return null; }
    }

    function readJson(key) {
        try {
            const raw = localStorage.getItem(key);
            return raw ? JSON.parse(raw) : null;
        } catch (e) {
            return null;
        }
    }

    function sessionGet(key) { try { return sessionStorage.getItem(key); } catch (e) { return null; } }
    function sessionSet(key, value) {
        try { if (value === null) sessionStorage.removeItem(key); else sessionStorage.setItem(key, value); } catch (e) { /* nevadí */ }
    }

    function writeJson(key, value) {
        try {
            localStorage.setItem(key, JSON.stringify(value));
            return true;
        } catch (e) {
            return false;
        }
    }

    function saveUi() {
        writeJson(UI_KEY, ui);
        if (!starting && ui.year !== null && ui.budget && (prefs.lastYear !== ui.year || prefs.lastBudget !== ui.budget)) {
            prefs.lastYear = ui.year;
            prefs.lastBudget = ui.budget;
            savePrefs();
        }
    }

    // ------------------------------------------------------------ osobní nastavení

    /** Uloží osobní nastavení: hned do prohlížeče, k účtu se zpožděním (víc změn = jeden zápis). */
    function savePrefs() {
        writeJson(PREFS_KEY, Object.assign({ userId: prefsOwner }, prefs));
        if (!(store && store.mode === "remote" && store.user && store.user.prefsReady)) return;
        clearTimeout(prefsTimer);
        prefsTimer = setTimeout(flushPrefs, 600);
    }

    /** Odešle čekající změnu osobního nastavení do databáze hned. */
    function flushPrefs() {
        if (!prefsTimer) return Promise.resolve();
        clearTimeout(prefsTimer);
        prefsTimer = null;
        if (!(store && store.mode === "remote" && store.user && store.user.prefsReady)) return Promise.resolve();
        return store.savePrefs(JSON.parse(JSON.stringify(prefs)))
            .catch(e => toast("Osobní nastavení se nepodařilo uložit: " + e.message));
    }

    /**
     * Po přihlášení převezme osobní nastavení z účtu. Je-li u účtu prázdné, nahraje tam
     * nastavení z tohoto prohlížeče (pokud nepatří jinému uživateli).
     */
    function syncUserPrefs() {
        const user = store.mode === "remote" ? store.user : null;
        if (!user || !user.prefsReady) return;
        const fromDb = user.prefs && typeof user.prefs === "object" ? user.prefs : {};
        newcomer = !!user.mustChangePassword || !Object.keys(fromDb).length;
        let upload = false;
        if (Object.keys(fromDb).length) prefs = M.normalizePrefs(fromDb);
        else if (prefsOwner && prefsOwner !== user.id) prefs = M.normalizePrefs(null);
        else upload = JSON.stringify(prefs) !== JSON.stringify(M.normalizePrefs(null));
        prefsOwner = user.id;
        writeJson(PREFS_KEY, Object.assign({ userId: prefsOwner }, prefs));
        applyDensity();
        if (upload) { savePrefs(); flushPrefs(); }
    }

    /**
     * Režim zobrazení / úprav (prefs.editMode; po přihlášení a otevření aplikace vždy zobrazení, viz afterSignedIn). V režimu zobrazení jsou skrytá tlačítka
     * „+ Kapitola“, „+ Položka“ a „+ Podkapitola“ i celé řádky s nimi a úchyty pro přesouvání (move v renderChapter/renderItem). Tlačítko ukazuje, kam se přepne:
     * Ikona ukazuje AKTIVNÍ režim (uživatel 2026-12-18): oko = teď zobrazení (klik → úpravy), tužka = teď úpravy (klik → zobrazení).
     */
    function renderEditMode() {
        const btn = $("editModeBtn");
        const can = canAddStructure();
        btn.hidden = !can; // ostatním se o tlačítko rozšíří hledání
        // bez úchytů pro přesouvání (zobrazení nebo bez práva) je odsazení řádků užší
        document.body.classList.toggle("view-mode", !prefs.editMode || !can);
        const edit = !!prefs.editMode;
        const label = edit ? "Režim úprav – přepnout na zobrazení" : "Režim zobrazení – přepnout na úpravy";
        btn.innerHTML = lineIcon(edit ? "pencil" : "eye");
        btn.title = label;
        btn.setAttribute("aria-label", label);
        btn.setAttribute("aria-pressed", String(edit));
    }

    /**
     * Skrýt přidávání a správu rozpočtů a roků („+“ u záložek rozpočtů, „Nový rok…“ a tužka/zámek/koš v nabídce roku)?
     * Ano v režimu zobrazení – ale jen tomu, kdo má přepínač režimu (jinak by se k nim nedostal); prázdný stav bez rozpočtu/roku tlačítka nechává.
     */
    function hideYearBudgetEdits() { return !prefs.editMode && canAddStructure(); }

    /** Smí uživatel v aktuálním rozpočtu přidávat kapitoly, podkapitoly nebo položky (aspoň někde)? */
    function canAddStructure(budget) {
        const b = budget || currentBudget();
        if (!b || !store.canEdit(b)) return false;
        if (store.canManageBudget(b)) return true;
        return b.expense.concat(b.income).some(r => !M.isChapterFinal(r) && store.chapterRights(b, r.id).structure);
    }

    function applyDensity() {
        const root = document.documentElement;
        if (prefs.density === "compact" || prefs.density === "dense") root.setAttribute("data-density", prefs.density);
        else root.removeAttribute("data-density");
    }

    /** Klíč rozpočtu pro zapamatované sbalení: id v databázi, lokálně „rok:KÓD“. */
    function collapseKey(b) { return b.id || ui.year + ":" + b.code; }

    // Sbalení kapitol: při „pamatovat si z minula“ se ukládá k účtu (prefs.collapsed),
    // jinak platí jen do odhlášení / obnovení stránky a začíná se výchozím rozbalením.
    let sessionCollapsed = {};
    function collapseStore() {
        return prefs.expand === "last" ? prefs : { collapsed: sessionCollapsed, expand: prefs.expand };
    }

    const defaultCollapsedMemo = new WeakMap();
    /** Je kapitola sbalená? Zapamatované sbalení rozpočtu, jinak výchozí rozbalení z osobního nastavení. */
    function isCollapsed(b, chapterId) {
        const saved = collapseStore().collapsed[collapseKey(b)];
        if (saved) return saved.indexOf(chapterId) >= 0;
        let memo = defaultCollapsedMemo.get(b);
        if (!memo || memo.expand !== prefs.expand) {
            memo = { expand: prefs.expand, set: new Set(M.defaultCollapsed(b, prefs.expand)) };
            defaultCollapsedMemo.set(b, memo);
        }
        return memo.set.has(chapterId);
    }

    function setCollapsed(b, chapterId, collapsed) {
        if (!b || isCollapsed(b, chapterId) === collapsed) return;
        M.setChapterCollapsed(collapseStore(), b, chapterId, collapsed, collapseKey(b));
        if (prefs.expand === "last") savePrefs();
    }

    /** Vlastní skryté sloupce aktuálního rozpočtu (jen zobrazení, oprávnění nemění). */
    function ownHidden() {
        const b = currentBudget();
        return new Set(b && prefs.hidden[ui.year + ":" + b.code] || []);
    }
    /** Skryté částky a poznámka v tabulce: podle práv role + vlastní volby. */
    function viewHidden(rights) {
        const own = ownHidden();
        if (!own.size) return rights.hidden;
        const all = new Set(rights.hidden);
        own.forEach(k => all.add(k));
        return all;
    }
    /** Vlastní sloupce v tabulce: viditelné podle práv a neskryté uživatelem. */
    function tableColumns(root, rights) {
        const own = ownHidden();
        return visibleColumns(root, rights).filter(c => !own.has("col:" + c.name));
    }
    function saveMeta() { writeJson(META_KEY, meta); }

    function showBanner(text) {
        const el = $("storageWarning");
        el.textContent = text;
        el.hidden = !text;
    }

    function setBusy(on) { document.body.classList.toggle("busy", !!on); }

    // Úvodní obrazovka se znakem svazu (index.html #splash): je vidět od načtení stránky a znovu po zadání
    // správného hesla, dokud nejsou data. Pak zmizí a obsah aplikace plynule najede (css: .splash, .app-enter).
    let splashShownAt = performance.now();
    let splashTimer = null;
    let splashClosing = false;

    function showSplash() {
        const el = $("splash");
        clearTimeout(splashTimer);
        splashClosing = false;
        el.classList.remove("is-leaving");
        if (!el.hidden) return;
        el.hidden = false;
        // animace složení znaku má začít znovu od začátku
        el.querySelectorAll(".splash-mark path, .splash-name, .splash-note").forEach(n => {
            n.style.animation = "none";
            void n.getBoundingClientRect();
            n.style.animation = "";
        });
        splashShownAt = performance.now();
    }

    /** Skryje úvodní obrazovku. withApp = pod ní je hotová aplikace (počká, až se znak složí, a obsah najede). */
    function hideSplash(withApp) {
        const el = $("splash");
        if (el.hidden || splashClosing) return;
        splashClosing = true;
        const wait = withApp ? Math.max(0, 750 - (performance.now() - splashShownAt)) : 0;
        clearTimeout(splashTimer);
        splashTimer = setTimeout(() => {
            el.classList.add("is-leaving");
            if (withApp && !$("app").hidden) {
                const app = $("app");
                app.classList.remove("app-enter");
                void app.offsetWidth;
                app.classList.add("app-enter");
                setTimeout(() => app.classList.remove("app-enter"), 700);
            }
            splashTimer = setTimeout(() => { el.hidden = true; el.classList.remove("is-leaving"); splashClosing = false; }, 380);
        }, wait);
    }

    // ------------------------------------------------------------ provádění změn

    /** Provede operaci úložiště, překreslí a ukáže potvrzení. Chyby propadají volajícímu. */
    async function run(label, fn) {
        setBusy(true);
        try {
            await fn();
        } finally {
            setBusy(false);
        }
        if (store.mode === "local") { meta.changesSinceExport++; saveMeta(); }
        ensureSelection();
        render();
        if (label) toast(label, store.canUndo);
    }

    /** Jako run, ale chybu ukáže jako hlášku (pro akce mimo formulář). */
    async function runSafe(label, fn) {
        try {
            await run(label, fn);
        } catch (e) {
            if (isConflict(e)) render();
            toast(e.message);
        }
    }

    function isConflict(e) {
        return e && e.name === "ConflictError";
    }

    async function undo() {
        if (!store.canUndo) return;
        const label = await store.undo();
        ensureSelection();
        render();
        if (label) toast("Vráceno: " + label);
    }

    // ------------------------------------------------------------ výběr

    function state() { return store.state; }
    function currentYear() { return M.getYear(state(), ui.year); }
    function currentBudget() { return asOfBudget() || M.getBudget(state(), ui.year, ui.budget); }
    function canEdit() { return store.canEdit(currentBudget()); }
    /** Je vybraný rok uzavřený (jen ke čtení pro všechny)? */
    function yearLocked() { const y = currentYear(); return !!(y && y.locked); }
    /** Administrátorské úpravy rozpočtů roku (přidat, přejmenovat, přesunout, smazat) – ne v uzavřeném roce. */
    function adminEdit() { return store.isAdmin() && !yearLocked(); }
    /** Zakládat rozpočty a roky smí administrátor i správce rozpočtu (lokálně vždy). */
    function canCreate() { return store.canCreateBudgets(); }
    /** Správce rozpočtu a admin (lokálně vždy): hlavní kapitoly, příjmy, čerpáno, pořadí částek. */
    function canManageBudget() { const b = currentBudget(); return !!b && store.canManageBudget(b); }
    /** Podrobná práva ke kapitole (podle její hlavní kapitoly); hlídá je i databáze. */
    function rightsFor(chapterId) {
        const b = currentBudget();
        const f = b && chapterId ? M.findChapter(b, chapterId) : null;
        return f ? store.chapterRights(b, f.root.id) : M.NO_RIGHTS;
    }
    /** Sloupce kapitoly přidává, mění a maže správce rozpočtu, admin nebo role s právem ke sloupcům této kapitoly. */
    function canManageColumns(chapterId) { return rightsFor(chapterId).columns; }
    /** Volitelné sloupce hlavní kapitoly, které uživatel vidí. */
    function visibleColumns(root, rights) {
        const hidden = (rights || store.chapterRights(currentBudget(), root.id)).hidden;
        return (root.columns || []).filter(c => !hidden.has(c.id));
    }

    function ensureSelection() {
        const s = state();
        if (!s.years.length) { ui.year = null; ui.budget = null; saveUi(); return; }
        if (!currentYear()) {
            const thisYear = new Date().getFullYear();
            const y = M.getYear(s, thisYear) || s.years[s.years.length - 1];
            ui.year = y.year;
        }
        const y = currentYear();
        if (!y.budgets.some(b => b.code === ui.budget)) ui.budget = y.budgets.length ? y.budgets[0].code : null;
        saveUi();
    }

    async function selectYear(year) {
        ui.year = Number(year);
        if (ui.view !== "overview") ui.view = "budget";
        setBusy(true);
        try {
            await store.loadYear(ui.year);
        } catch (e) {
            toast(e.message);
        } finally {
            setBusy(false);
        }
        ensureSelection();
        render();
    }

    // ------------------------------------------------------------ odkazy: adresa stránky nese, co je otevřené
    // #/2026/<id rozpočtu>[/polozka/<id>|/kapitola/<id>], #/2026/prehled, #/nastaveni (M.linkHash).
    // Rozpočet, kapitola a položka mají v odkazu stálé id: odkaz přežije přejmenování i přečíslování.
    // Odkazy vedou sem z e-mailů a push upozornění (notify-send) a z „Kopírovat odkaz“; Zpět v prohlížeči
    // se vrací mezi rozpočty a pohledy.

    let urlReady = false; // adresa se přepisuje až po přihlášení a otevření odkazu, s nímž byla stránka načtena
    let urlReplace = false; // příští zápis adresy nahradí současnou položku historie (otevření odkazu, oprava)
    let linkFocus = null; // { budget, item, chapter } – zvýrazněné místo z odkazu (dokud uživatel neodejde jinam)

    /** Stálé označení rozpočtu v odkazu: id v databázi, lokálně kód. */
    function budgetRef(b) { return b ? String(b.id || b.code) : null; }

    function budgetFromRef(year, ref) {
        const y = M.getYear(state(), year);
        return y ? y.budgets.find(b => budgetRef(b) === ref) || null : null;
    }

    function currentTarget() {
        if (ui.view === "settings" || ui.view === "admin" || ui.view === "help") return { view: ui.view };
        if (ui.view === "overview") return { view: "overview", year: ui.year };
        const ref = budgetRef(currentBudget());
        if (linkFocus && linkFocus.budget !== ref) linkFocus = null;
        return { view: "budget", year: ui.year, budget: ref, item: linkFocus && linkFocus.item, chapter: linkFocus && linkFocus.chapter };
    }

    /** Plná adresa odkazu (pro kopírování). */
    function linkUrl(t) { return location.origin + location.pathname + M.linkHash(t); }

    /** Zapíše otevřené místo do adresy: jiný rozpočet nebo pohled = nová položka historie (funguje Zpět). */
    function syncUrl() {
        if (!urlReady || !window.history || !history.replaceState) return;
        if (/access_token=|error_code=|type=recovery/.test(location.hash)) return; // odkaz z e-mailu pro obnovu hesla
        const h = M.linkHash(currentTarget());
        const replace = urlReplace;
        urlReplace = false;
        if (!h || h === location.hash) return;
        const prev = M.parseLink(location.hash);
        const next = M.parseLink(h);
        const same = prev && next && prev.view === next.view && prev.year === next.year && prev.budget === next.budget;
        try { history[replace || same || !prev ? "replaceState" : "pushState"](null, "", h); } catch (e) { /* např. file:// */ }
    }

    /** Odkaz se otevřel v jiném stavu (Zpět, vložená adresa, klepnutí na push oznámení v otevřené aplikaci). */
    function onUrlChange() {
        if (!urlReady) return;
        const t = M.parseLink(location.hash);
        if (!t || location.hash === M.linkHash(currentTarget())) return;
        openLink(t);
    }

    /** Přejde na adresu z oznámení (service worker) v už otevřené aplikaci. */
    function navigateToUrl(url) {
        let hash = "";
        try { hash = new URL(url, location.href).hash; } catch (e) { return; }
        const t = M.parseLink(hash);
        if (!t) return;
        if (!urlReady) { try { history.replaceState(null, "", hash); } catch (e) { /* nevadí */ } return; } // otevře se po přihlášení
        if (hash !== location.hash) { try { history.pushState(null, "", hash); } catch (e) { /* nevadí */ } }
        openLink(t);
    }

    /** Rozbalí nadřazené kapitoly (u kapitoly z odkazu i ji samotnou), aby byl cíl vidět. */
    function revealInBudget(b, chapterId, self) {
        const parent = {};
        M.walkChapters(b, (ch, info) => { parent[ch.id] = info.parent ? info.parent.id : null; });
        let id = self ? chapterId : parent[chapterId];
        while (id) { setCollapsed(b, id, false); id = parent[id]; }
    }

    function linkMessage(title, text) {
        return openDialog({ title, body: `<p>${text}</p>`, actions: [{ label: "Rozumím", value: "ok", cls: "btn-primary" }] });
    }

    /**
     * Otevře místo z odkazu. Rozpočet hledá podle id v roce z odkazu; když tam není (přesunutý rok,
     * bez práv, smazaný), zeptá se databáze (link_target) a ukáže srozumitelnou hlášku.
     */
    async function openLink(t) {
        if (!t || !store) return;
        if ($("dialog").open) closeDialog(null); // rozepsaný formulář zůstane jako koncept
        urlReplace = true;
        linkFocus = null;
        if (t.view === "settings" || t.view === "help") { ui.view = t.view; saveUi(); render(); window.scrollTo({ top: 0 }); return; }
        if (t.view === "admin") {
            ui.view = store.mode === "remote" && store.isAdmin() ? "admin" : ui.view;
            if (t.tab && ui.view === "admin") ui.adminTab = t.tab;
            saveUi(); render(); window.scrollTo({ top: 0 });
            return;
        }
        let year = t.year;
        const loadYear = async y => {
            if (store.loadedYear === y && M.getYear(state(), y)) return;
            setBusy(true);
            try { await store.loadYear(y); } finally { setBusy(false); }
        };
        try {
            if (!t.budget) {
                if (!M.getYear(state(), year)) {
                    render();
                    linkMessage("Rok " + year + " v aplikaci není", "Odkaz vede do roku, který v aplikaci není nebo k němu nemáte přístup.");
                    return;
                }
                await loadYear(year);
                ui.year = year;
                ui.view = t.view === "overview" ? "overview" : "budget";
                ensureSelection();
                saveUi(); render(); window.scrollTo({ top: 0 });
                return;
            }
            let b = null;
            if (M.getYear(state(), year)) { await loadYear(year); b = budgetFromRef(year, t.budget); }
            if (!b) {
                const r = await store.linkTarget(t.budget);
                if (r.status === "ok") {
                    year = r.year;
                    await loadYear(year);
                    b = budgetFromRef(year, t.budget);
                }
                if (!b) {
                    ensureSelection();
                    render();
                    if (r.status === "denied") linkMessage("K tomuto rozpočtu nemáte přístup",
                        "Odkaz vede do rozpočtu, který váš účet nemůže zobrazit. Pokud ho potřebujete, požádejte o přístup správce rozpočtu nebo administrátora.");
                    else linkMessage("Rozpočet z odkazu neexistuje",
                        "Rozpočet byl pravděpodobně smazán, nebo je odkaz neúplný. Zkuste si ho nechat poslat znovu.");
                    return;
                }
            }
            ui.year = year;
            ui.budget = b.code;
            ui.view = "budget";
            if (ui.search) { ui.search = ""; $("searchInput").value = ""; } // hledání by cíl mohlo skrýt
            closeSearchPanel();
            linkFocus = { budget: budgetRef(b), item: null, chapter: null };
            let missing = "";
            if (t.item) {
                const f = M.findItem(b, t.item);
                if (f) { linkFocus.item = t.item; revealInBudget(b, f.chapter.id, true); }
                else missing = "Položka z odkazu v rozpočtu už není – byla smazána nebo přesunuta do jiného rozpočtu.";
            } else if (t.chapter) {
                const f = M.findChapter(b, t.chapter);
                if (f) { linkFocus.chapter = t.chapter; revealInBudget(b, t.chapter, true); }
                else missing = "Kapitola z odkazu v rozpočtu už není – byla smazána nebo přesunuta.";
            }
            if (!linkFocus.item && !linkFocus.chapter) linkFocus = null;
            saveUi();
            render();
            if (missing) { window.scrollTo({ top: 0 }); toast(missing); return; }
            const el = linkFocus && (linkFocus.item
                ? document.querySelector(`.item-row[data-item="${CSS.escape(linkFocus.item)}"]`)
                : document.querySelector(`.chapter[data-chapter="${CSS.escape(linkFocus.chapter)}"] > .chapter-row`));
            if (!el) { window.scrollTo({ top: 0 }); return; }
            el.scrollIntoView({ block: "center", behavior: "smooth" });
            el.classList.remove("link-flash");
            void el.offsetWidth; // znovu spustit animaci
            el.classList.add("link-flash");
        } catch (e) {
            render();
            toast(e.message);
        }
    }

    /** Zkopíruje odkaz do schránky; když to prohlížeč nedovolí, ukáže ho k ručnímu zkopírování. */
    async function copyLink(t, what) {
        const url = linkUrl(t);
        try {
            if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error("bez schránky");
            await navigator.clipboard.writeText(url);
            toast("Odkaz na " + what + " zkopírován – vložte ho do e-mailu nebo zprávy.");
        } catch (e) {
            openDialog({
                title: "Odkaz na " + what,
                body: `<p class="muted">Zkopírujte odkaz a pošlete ho kolegovi. Otevře se mu jen tehdy, když má k rozpočtu přístup.</p>
                    <input type="text" readonly value="${esc(url)}" class="link-copy" aria-label="Odkaz">`,
                actions: [{ label: "Zavřít", value: "cancel" }]
            });
            const input = $("dialogBody").querySelector(".link-copy");
            if (input) { input.focus(); input.select(); }
        }
    }

    // ------------------------------------------------------------ vykreslení

    function render() {
        renderView();
        syncUrl();
    }

    function renderView() {
        if (store.warning !== undefined) showBanner(store.warning);
        syncAppSettings();
        $("authView").hidden = true;
        $("app").hidden = false;
        renderYears();
        renderTabs();
        if (ui.view === "admin" && !(store.mode === "remote" && store.isAdmin())) ui.view = "budget";
        const inAdmin = ui.view === "admin";
        const inSettings = ui.view === "settings";
        const inHelp = ui.view === "help";
        if (ui.view === "overview" && !currentYear()) ui.view = "budget";
        const inOverview = ui.view === "overview";
        $("settingsView").hidden = !inSettings;
        $("helpView").hidden = !inHelp;
        $("adminView").hidden = !inAdmin;
        $("overviewView").hidden = !inOverview;
        document.body.classList.toggle("read-only", !inSettings && !inAdmin && !inOverview && !inHelp && !canEdit());
        document.body.classList.toggle("no-root-edit", !canManageBudget());
        renderEditMode();
        $("undoBtn").hidden = store.mode !== "local";
        $("undoBtn").disabled = !store.canUndo;
        $("undoBtn").title = store.canUndo ? "Zpět: " + store.undoLabel : "Zpět";
        renderFooter();
        renderAsOfBar();
        if (inSettings || inAdmin || inOverview || inHelp) {
            document.querySelectorAll(".kind-section, .summary, .toolbar").forEach(el => { el.hidden = true; });
            closeSearchPanel();
            $("emptyState").hidden = true;
            layoutColumns(null);
            if (inSettings) renderSettings(); else if (inAdmin) renderAdmin(); else if (inHelp) renderHelp(); else renderOverview();
            updateSummaryCompact();
            return;
        }
        const b = currentBudget();
        const has = !!b;
        document.querySelectorAll(".kind-section, .summary, .toolbar").forEach(el => { el.hidden = !has; });
        if (!has) { layoutColumns(null); updateSummaryCompact(); }
        $("emptyState").hidden = has;
        if (!has) {
            const admin = canCreate() && !yearLocked();
            if (state().years.length) {
                $("emptyState").innerHTML = admin
                    ? `<p>V roce ${esc(ui.year)} zatím není žádný rozpočet.</p><button class="btn btn-primary" data-action="add-budget">+ Přidat rozpočet</button>`
                    : yearLocked() && canCreate() ? `<p>V uzavřeném roce ${esc(ui.year)} není žádný rozpočet.</p>`
                    : `<p>V roce ${esc(ui.year)} nemáte přístup k žádnému rozpočtu.</p><p class="muted">Požádejte administrátora o přidělení přístupu.</p>`;
            } else {
                $("emptyState").innerHTML = admin
                    ? `<p>Zatím není založen žádný rok.</p><button class="btn btn-primary" data-action="add-year">+ Přidat rok</button>`
                    : `<p>Zatím tu nejsou žádné rozpočty.</p><p class="muted">Administrátor musí nejdřív založit rok a přidělit vám přístup.</p>`;
            }
        }
        if (searchPanelOpen) renderSearchPanel();
        if (has) {
            layoutColumns(b);
            renderSummary(b);
            renderTree(b, "expense", $("expenseTree"));
            // Zdroje mění jen správce rozpočtu a administrátor; ostatní je vidí stejně jako výdaje, jen bez úprav
            renderTree(b, "income", $("incomeTree"));
        }
    }

    function renderYears() {
        const btn = $("yearBtn");
        $("yearLabel").textContent = currentYear() ? String(ui.year) : (canCreate() ? "Rok" : "");
        $("yearLock").toggleAttribute("hidden", !yearLocked()); // SVG nemá vlastnost hidden
        btn.setAttribute("aria-label", currentYear() ? "Rok " + ui.year + (yearLocked() ? " (uzavřený, jen ke čtení)" : "") : "Rok");
        btn.title = yearLocked() ? "Rok je uzavřený – jen ke čtení" : "";
        btn.hidden = !state().years.length && !canCreate();
    }

    /**
     * Položky nabídky výběru roku (tlačítko roku vedle nadpisu „Rozpočet“). Kdo má Správu roků (admin nebo role s tímto právem), má u otevřeného roku
     * tužku (přejmenovat), otevřený zámek (uzavřít) a koš (smazat); u uzavřeného jen zavřený zámek (odemknout).
     * Uzavřený rok je zašedlý, ale dá se vybrat k prohlížení; ostatní u něj vidí jen neaktivní zámek.
     */
    function yearEntries() {
        const hide = hideYearBudgetEdits(); // režim zobrazení: jen výběr roku
        const manage = store.canManageYears() && !hide;
        // nejnovější rok nahoře (sestupně podle čísla roku)
        const entries = state().years.slice().sort((a, b) => b.year - a.year).map(y => ({
            label: String(y.year), value: "y:" + y.year, icon: false, current: y.year === ui.year, muted: !!y.locked,
            actions: y.locked
                ? [manage ? { value: "u:" + y.year, icon: "lock", label: "Rok " + y.year + " je uzavřený – odemknout" }
                          : { icon: "lock", label: "Rok " + y.year + " je uzavřený (jen ke čtení)", disabled: true }]
                : manage ? [
                    { value: "r:" + y.year, icon: "edit", label: "Přejmenovat rok " + y.year },
                    { value: "l:" + y.year, icon: "unlock", label: "Uzavřít rok " + y.year },
                    { value: "d:" + y.year, icon: "trash", label: "Smazat rok " + y.year }
                ] : []
        }));
        if (canCreate() && !hide) entries.push({ label: "Nový rok…", value: "new-year", icon: "plus" });
        return entries;
    }

    async function yearMenu() {
        const btn = $("yearBtn");
        const entries = yearEntries();
        if (!entries.length) return;
        // „Nový rok…“ oddělit čarou od seznamu roků
        const i = entries.findIndex(e => e.value === "new-year");
        if (i > 0) entries.splice(i, 0, { sep: true });
        // rozbalovací seznam přímo pod tlačítkem: zarovnaný k jeho bližšímu okraji obrazovky
        // (na počítači je tlačítko vpravo → seznam končí s ním vpravo, na mobilu začíná s ním vlevo)
        const r = btn.getBoundingClientRect();
        const right = r.left + r.width / 2 > document.documentElement.clientWidth / 2;
        btn.classList.add("open");
        btn.setAttribute("aria-expanded", "true");
        const choice = await popupMenu(entries, {
            x: right ? r.right : r.left, y: r.bottom + 4, alignRight: right, minWidth: r.width,
            label: "Rok", returnFocus: btn, className: "year-menu dropdown" + (hideYearBudgetEdits() ? " year-view" : "") // zobrazení: jen roky → užší
        });
        btn.classList.remove("open");
        btn.setAttribute("aria-expanded", "false");
        yearChoice(choice);
    }

    /** Provede volbu z nabídky roku; vrací false, když volba roku nebyla. */
    function yearChoice(choice) {
        if (choice === "new-year") { addYearDialog(); return true; }
        if (!/^[yrdlu]:\d+$/.test(choice || "")) return false;
        const year = Number(choice.slice(2));
        if (choice[0] === "y") { if (year !== ui.year || ui.view !== "budget") selectYear(year); }
        else if (choice[0] === "r") renameYearDialog(year);
        else if (choice[0] === "d") deleteYearDialog(year);
        else if (choice[0] === "l") lockYearDialog(year, true);
        else if (choice[0] === "u") lockYearDialog(year, false);
        return true;
    }

    function renderTabs() {
        const y = currentYear();
        const inSettings = ui.view === "settings";
        const inAdmin = ui.view === "admin";
        const inOverview = ui.view === "overview";
        const onBudget = !inSettings && !inAdmin && !inOverview && ui.view !== "help";
        const showAdmin = store.mode === "remote" && store.isAdmin();
        // pořadí záložek mění přetažením administrátor a správce rozpočtu (u rozpočtů, které spravuje)
        const reorder = y && y.budgets.length > 1 && y.budgets.some(b => store.canManageBudget(b));
        const tabs = y ? y.budgets.map((b, i) =>
            `<button type="button" role="tab" class="tab tab-budget${onBudget && b.code === ui.budget ? " active" : ""}" aria-selected="${onBudget && b.code === ui.budget}" data-action="select-budget" data-code="${esc(b.code)}" aria-haspopup="menu" title="${esc(b.name)} – ${reorder && store.canManageBudget(b) ? "přetažením změníte pořadí, " : ""}pravým tlačítkem (na mobilu podržením) nabídka rozpočtu"${reorder ? `${store.canManageBudget(b) ? ` draggable="true"` : ""} data-drag="budget" data-key="${esc(b.code)}" data-root="year-${y.year}" data-index="${i}"` : ""}>
                <span class="tab-code">${esc(b.name)}</span></button>`).join("") : "";
        const overviewTab = y ? `<button type="button" role="tab" class="tab tab-overview${inOverview ? " active" : ""}" aria-selected="${inOverview}" data-action="open-overview" aria-label="Přehled roku${y ? " " + esc(y.year) : ""}" title="Přehled roku – souhrn všech rozpočtů a srovnání s minulým rokem">
                <span class="tab-code">${lineIcon("chart")}</span></button>` : "";
        $("budgetTabs").innerHTML = overviewTab + tabs
            + (y && canCreate() && !yearLocked() && !hideYearBudgetEdits() ? `<button type="button" class="tab tab-add" data-action="add-budget" title="Přidat rozpočet">+</button>` : "")
            ;
        $("adminSlot").innerHTML = (showAdmin ? `<button type="button" role="tab" class="tab tab-admin${inAdmin ? " active" : ""}" aria-selected="${inAdmin}" data-action="open-admin" aria-label="Administrace" title="Administrace">
                ${lineIcon("shield")}<span class="tab-text"><span class="tab-code">Administrace</span><span class="tab-name">Role a práva</span></span></button>` : "");
        $("bellSlot").innerHTML = bellButton();
    }

    function ratioBar(spent, allocated, compact) {
        if (!allocated && !spent) return compact ? "" : `<div class="bar"><span style="width:0"></span></div>`;
        const ratio = allocated ? spent / allocated : 1.01;
        const cls = M.ratioLevel(spent, allocated, appSettings().warnPercent);
        const w = Math.min(100, Math.max(0, ratio * 100));
        return `<div class="bar ${cls}" title="${allocated ? Math.round(ratio * 100) + " %" : "bez rozpočtu"}"><span style="width:${w}%"></span></div>`;
    }

    /** Ukazatel podílu value / total (0–100 %); inverse = plní se zprava. */
    function shareBar(value, total, inverse) {
        const ratio = total > 0 ? Math.max(0, Math.min(1, value / total)) : 0;
        const pct = Math.round(ratio * 100);
        return `<div class="bar${inverse ? " inv" : ""}" title="${total > 0 ? pct + " % zdrojů" : "bez zdrojů"}"><span style="width:${ratio * 100}%"></span></div>`;
    }

    function renderSummary(b) {
        const s = M.budgetSummary(b);
        const neg = n => n < 0 ? " neg" : "";
        const pct = n => s.income > 0 ? Math.round(n / s.income * 100) + " % zdrojů" : "&nbsp;";
        $("summary").innerHTML = `
            <div class="card stat">
                <div class="stat-label">Zdroje<span class="l-more"> (rozpočet)</span></div>
                <div class="stat-value">${money(s.income)}</div>
                <div class="stat-sub">Naplánováno<span class="m-hide"> ${money(s.allocated)}</span></div>
                ${shareBar(s.allocated, s.income)}
            </div>
            <div class="card stat">
                <div class="stat-label">K rozdělení</div>
                <div class="stat-value${neg(s.unassigned)}">${money(s.unassigned)}</div>
                <div class="stat-sub m-hide">Z ${money(s.income)}</div>
                ${shareBar(s.unassigned, s.income)}
            </div>
            <div class="card stat${canSpendChart() ? ` stat-link" data-action="spend-chart" role="button" tabindex="0" title="Vývoj čerpání v průběhu roku` : ""}">
                <div class="stat-label">Vyčerpáno</div>
                <div class="stat-value">${money(s.spent)}</div>
                <div class="stat-sub">${pct(s.spent)}</div>
                ${shareBar(s.spent, s.income)}
            </div>
            <div class="card stat">
                <div class="stat-label">Zbývá<span class="l-more"> dočerpat</span></div>
                <div class="stat-value${neg(s.remaining)}">${money(s.remaining)}</div>
                ${shareBar(s.remaining, s.income)}
            </div>`;
        measureSummary();
        updateSummaryCompact();
    }

    // ------------------------------------------------------------ přehled celého roku

    /** Přehled roku: načtené rozpočty minulých roků (rok → { budgets } | { error }; undefined = načítá se). */
    const overview = { cache: new Map(), seq: 0 };

    /** Rozpočty minulého roku pro srovnání (jednou za otevření přehledu); undefined = načítá se. */
    function overviewPrev(year) {
        if (year === null) return null;
        if (overview.cache.has(year)) return overview.cache.get(year);
        overview.cache.set(year, undefined);
        const seq = ++overview.seq;
        store.yearBudgets(year).then(list => {
            overview.cache.set(year, { budgets: list });
        }).catch(e => {
            overview.cache.set(year, { error: e.message || String(e) });
        }).then(() => {
            if (seq === overview.seq && ui.view === "overview") renderOverview();
        });
        return undefined;
    }

    /** Štítek změny proti minulému roku (▲ +13 %); bez loňské hodnoty „nový“. */
    function ovChip(cur, prev, prevYear) {
        if (prev === null || prev === undefined) return `<span class="ov-chip" title="V roce ${esc(prevYear)} nebyl">nový</span>`;
        const c = M.yearChange(cur, prev);
        const title = `Rok ${prevYear}: ${money(prev)} (${c.diff > 0 ? "+" : c.diff < 0 ? "−" : ""}${money(Math.abs(c.diff))})`;
        if (!c.diff) return `<span class="ov-chip" title="${esc(title)}">beze změny</span>`;
        const p = c.pct === null ? "" : ` ${fmt.format(Math.abs(Math.round(c.pct)))} %`;
        return `<span class="ov-chip" title="${esc(title)}"><span aria-hidden="true">${c.diff > 0 ? "▲" : "▼"}</span> ${c.diff > 0 ? "+" : "−"}${p.trim() || money(Math.abs(c.diff))}</span>`;
    }

    function ovAlertText(a, prevYear) {
        const b = `<b>${esc(a.budget)}</b>`;
        switch (a.type) {
            case "overChapter": return `${b} → <b>${esc(a.chapter)}</b>: vyčerpáno ${money(a.spent)} z alokovaných ${money(a.allocated)} (přečerpáno o ${money(a.amount)})`;
            case "overItems": return `${b}: ${a.count === 1 ? "1 přečerpaná položka" : a.count + (a.count < 5 ? " přečerpané položky" : " přečerpaných položek")}`;
            case "overPlan": return `${b}: alokováno o ${money(a.amount)} víc, než jsou zdroje`;
            case "unallocated": return `${b}: ${money(a.amount)} ze zdrojů zatím není alokováno`;
            case "new": return `${b} je nový rozpočet – v roce ${esc(prevYear)} nebyl`;
            case "gone": return `${b} byl v roce ${esc(prevYear)}, letos už není`;
        }
        return "";
    }

    function renderOverview() {
        const view = $("overviewView");
        const year = ui.year;
        const prevYear = M.previousYear(state(), year);
        const prevData = overviewPrev(prevYear);
        const loading = prevYear !== null && prevData === undefined;
        const prevBudgets = prevData && prevData.budgets ? prevData.budgets : null;
        const o = M.yearOverview(currentYear() ? currentYear().budgets : [], prevBudgets);
        const has = o.hasPrev;
        const t = o.total.cur, tp = o.total.prev;
        const pctOf = (a, b) => b > 0 ? Math.round(a / b * 100) + " %" : "–";
        const intro = "Rozpočty, ke kterým máte přístup. " + (prevYear === null
            ? "Starší rok pro srovnání v aplikaci není."
            : loading ? `Načítám rok ${esc(prevYear)} pro srovnání…`
            : prevData && prevData.error ? `Rok ${esc(prevYear)} se nepodařilo načíst: ${esc(prevData.error)}`
            : `Srovnání s rokem ${esc(prevYear)} porovnává alokaci; vyčerpáno v roce ${esc(prevYear)} je konečný stav roku.`);
        const rows = o.rows.filter(r => !r.onlyPrev);
        if (!rows.length) {
            view.innerHTML = `<div class="ov-head"><h2>Přehled roku ${esc(year)}</h2></div>
                <div class="empty"><p>V roce ${esc(year)} nemáte přístup k žádnému rozpočtu.</p></div>`;
            return;
        }
        const free = t.income.allocated - t.expense.allocated;
        const kpis = `
            <div class="ov-cards">
                <div class="card stat">
                    <div class="stat-label">Zdroje</div>
                    <div class="stat-value">${money(t.income.allocated)}</div>
                    <div class="stat-sub">${has ? `${ovChip(t.income.allocated, tp.income.allocated, prevYear)} proti ${esc(prevYear)}` : "&nbsp;"}</div>
                </div>
                <div class="card stat">
                    <div class="stat-label">Alokováno na výdaje</div>
                    <div class="stat-value">${money(t.expense.allocated)}</div>
                    <div class="stat-sub">${t.income.allocated > 0 ? pctOf(t.expense.allocated, t.income.allocated) + " zdrojů" : ""}${has ? ` · ${ovChip(t.expense.allocated, tp.expense.allocated, prevYear)}` : ""}</div>
                </div>
                <div class="card stat">
                    <div class="stat-label">Vyčerpáno</div>
                    <div class="stat-value">${money(t.expense.spent)}</div>
                    <div class="stat-sub">${pctOf(t.expense.spent, t.expense.allocated)} alokace</div>
                    ${ratioBar(t.expense.spent, t.expense.allocated)}
                </div>
                <div class="card stat">
                    <div class="stat-label">Zbývá vyčerpat</div>
                    <div class="stat-value${t.expense.allocated - t.expense.spent < 0 ? " neg" : ""}">${money(t.expense.allocated - t.expense.spent)}</div>
                    <div class="stat-sub${free < 0 ? " neg" : ""}">${free < 0 ? `alokováno o ${money(-free)} víc než zdroje` : `k alokaci ještě ${money(free)}`}</div>
                </div>
            </div>`;

        const card = r => {
            const c = r.cur, p = r.prev;
            const alloc = c.expense.allocated, spent = c.expense.spent;
            const freeB = c.income.allocated - alloc;
            const overCh = r.chapters.filter(x => x.kind === "expense" && !x.onlyPrev && M.isOverspent("expense", x.cur.allocated, x.cur.spent)).length;
            const warn = overCh ? `${overCh === 1 ? "1 přečerpaná kapitola" : overCh + (overCh < 5 ? " přečerpané kapitoly" : " přečerpaných kapitol")}`
                : r.overItems ? `${r.overItems === 1 ? "1 přečerpaná položka" : r.overItems + (r.overItems < 5 ? " přečerpané položky" : " přečerpaných položek")}` : "";
            return `<button type="button" class="card ov-budget" data-action="ov-open" data-code="${esc(r.code)}" title="Otevřít rozpočet ${esc(r.name)}">
                <span class="ov-b-head"><span class="ov-b-name">${esc(r.name)}</span>${has ? ovChip(alloc, p ? p.expense.allocated : null, prevYear) : ""}</span>
                <span class="ov-b-big"><b class="${M.isOverspent("expense", alloc, spent) ? "neg" : ""}">${money(spent)}</b><span>vyčerpáno z ${money(alloc)} · ${pctOf(spent, alloc)}</span></span>
                ${ratioBar(spent, alloc)}
                <span class="ov-b-rows">
                    <span>Zdroje</span><span>${money(c.income.allocated)}</span>
                    <span>Zbývá vyčerpat</span><span class="${alloc - spent < 0 ? "neg" : ""}">${money(alloc - spent)}</span>
                    <span>${freeB < 0 ? "Alokováno nad zdroje" : "Nealokováno"}</span><span class="${freeB < 0 ? "neg" : ""}">${money(Math.abs(freeB))}</span>
                </span>
                ${warn ? `<span class="ov-b-warn"><span aria-hidden="true">!</span> ${warn}</span>` : ""}
                ${has ? `<span class="ov-b-foot">${p ? `${esc(prevYear)}: alokováno ${money(p.expense.allocated)}, vyčerpáno ${pctOf(p.expense.spent, p.expense.allocated)}` : `V roce ${esc(prevYear)} nebyl`}</span>` : ""}
            </button>`;
        };

        const alerts = M.overviewAlerts(o);
        const alertBox = `
            <div class="card ov-alerts">
                <h3>Na co se podívat</h3>
                ${alerts.length ? `<ul>${alerts.map(a => `<li class="${a.level}"><span class="ov-dot" aria-hidden="true">${a.level === "over" ? "!" : "i"}</span><span>${ovAlertText(a, prevYear)}</span></li>`).join("")}</ul>`
                    : `<p class="muted">Nic neobvyklého: žádné přečerpání a všechny zdroje jsou alokované.</p>`}
            </div>`;

        view.innerHTML = `
            <div class="ov-head">
                <h2>Přehled roku ${esc(year)}${yearLocked() ? ` <span class="ov-chip">uzavřený</span>` : ""}</h2>
                <p class="muted">${intro}</p>
            </div>
            ${kpis}
            ${overviewSpendCard(year, currentYear().budgets)}
            <div class="ov-grid">${rows.map(card).join("")}</div>
            ${alertBox}`;
        drawSpendCharts(view);
    }

    // ------------------------------------------------------------ vývoj čerpání (graf z historie změn)
    // Jak rostlo Vyčerpáno po měsících proti Alokováno; průběh sestaví M.spendingTimeline z historie změn
    // a dnešního stavu. Přehled roku ukazuje souhrn (nebo vybraný rozpočet), rozpočet okno s grafem.

    const SPEND_CACHE_MS = 60000;
    const spend = { cache: new Map(), pick: "", charts: new Map() }; // rok → { at, entries } | { error } | { loading }
    const MONTHS_SHORT = ["led", "úno", "bře", "dub", "kvě", "čvn", "čvc", "srp", "zář", "říj", "lis", "pro"];
    const MONTHS_GEN = ["ledna", "února", "března", "dubna", "května", "června", "července", "srpna", "září", "října", "listopadu", "prosince"];

    const canSpendChart = () => store.mode === "remote" && hasHistory() && typeof store.loadSpendingLog === "function";

    /** Záznamy historie pro graf roku; undefined = načítá se (po načtení zavolá onReady). Starší než minuta se dočtou na pozadí. */
    function spendEntries(year, onReady) {
        const c = spend.cache.get(year);
        const fresh = c && c.entries && Date.now() - c.at < SPEND_CACHE_MS;
        if (fresh || (c && (c.error || c.loading) && !c.entries)) return c && c.loading ? undefined : c;
        if (c && c.loading) return c.entries ? c : undefined;
        const y = M.getYear(state(), year);
        const ids = y ? y.budgets.map(b => b.id).filter(Boolean) : [];
        const next = { loading: true, entries: c && c.entries, at: c && c.at };
        spend.cache.set(year, next);
        store.loadSpendingLog(ids).then(entries => {
            spend.cache.set(year, { entries, at: Date.now() });
        }).catch(e => {
            spend.cache.set(year, next.entries ? { entries: next.entries, at: Date.now() } : { error: e.message || String(e) });
        }).then(() => { if (onReady) onReady(); });
        return next.entries ? next : undefined;
    }

    /** Krátký zápis částky na osu (1,2 mil., 350 tis.). */
    function axisMoney(n) {
        const a = Math.abs(n);
        if (a >= 1e6) return fmt.format(Math.round(n / 1e5) / 10) + "\u00a0mil.";
        if (a >= 1e3) return fmt.format(Math.round(n / 100) / 10) + "\u00a0tis.";
        return fmt.format(Math.round(n));
    }

    /** Zaokrouhlené maximum osy a krok mřížky (4–5 čar). */
    function niceAxis(max) {
        if (!(max > 0)) return { max: 1, step: 0.25 };
        const raw = max / 4;
        const p = Math.pow(10, Math.floor(Math.log10(raw)));
        const step = [1, 2, 2.5, 5, 10].map(k => k * p).find(s => s >= raw);
        return { max: Math.ceil(max / step) * step, step };
    }

    const pointLabel = (p, year) => p.month === 0 ? `1. ledna ${year}`
        : p.x < p.month ? `Dnes (${new Date().getDate()}. ${p.month}.)` : `Konec ${MONTHS_GEN[p.month - 1]}`;

    /** Jedna věta, co graf říká (stav k poslednímu bodu, u delší doby i první pololetí). */
    function spendSentence(series, year) {
        const pts = series.months.filter(Boolean);
        const last = pts[pts.length - 1];
        if (!last) return "";
        const pct = (a, b) => b > 0 ? Math.round(a / b * 100) + "\u00a0%" : "–";
        const done = last.x >= 12;
        let s = done ? `Za rok ${esc(year)} vyčerpáno <b>${pct(last.spent, last.allocated)}</b> alokace.`
            : `K dnešku vyčerpáno <b>${pct(last.spent, last.allocated)}</b> alokace, při rovnoměrném čerpání by to bylo ${pct(last.pace, last.allocated)}.`;
        const half = series.months[5];
        if (half && last.month > 6 && last.spent > 0) {
            s += ` V 1. pololetí se utratilo ${pct(half.spent - (series.start ? series.start.spent : 0), last.spent - (series.start ? series.start.spent : 0))} z dosavadního čerpání.`;
        }
        return s;
    }

    /** Obsah karty / okna s grafem: věta, legenda, plocha grafu (kreslí drawSpendCharts) a tabulka. */
    function spendBlock(key, series, year) {
        spend.charts.set(key, { series, year });
        const pts = [series.start].concat(series.months).filter(Boolean);
        const rows = pts.map(p => `<tr><th scope="row">${esc(pointLabel(p, year))}</th><td>${money(p.allocated)}</td><td>${money(p.spent)}</td><td>${p.allocated > 0 ? Math.round(p.spent / p.allocated * 100) + " %" : "–"}</td><td>${money(p.pace)}</td></tr>`).join("");
        return `<p class="spend-sentence">${spendSentence(series, year)}</p>
            <div class="spend-legend" aria-hidden="true">
                <span><i class="sw sw-spent"></i>Vyčerpáno</span>
                <span><i class="sw sw-alloc"></i>Alokováno</span>
                <span><i class="sw sw-pace"></i>Rovnoměrné čerpání</span>
            </div>
            <div class="spend-chart" data-chart="${esc(key)}" role="img" aria-label="Graf vývoje čerpání po měsících roku ${esc(year)}"></div>
            <details class="spend-table"><summary>Tabulka po měsících</summary>
                <div class="spend-table-wrap"><table><thead><tr><th></th><th>Alokováno</th><th>Vyčerpáno</th><th>%</th><th>Rovnoměrně</th></tr></thead><tbody>${rows}</tbody></table></div>
            </details>
            <p class="muted small spend-note">Sestaveno z historie změn. Částky, u kterých historie změnu nezaznamenala (např. převzaté při kopii roku), se počítají v dnešní výši od začátku roku.</p>`;
    }

    /** Stav místo grafu (načítá se, chyba, rok nezačal, bez historie). */
    function spendStatus(year, data) {
        if (!canSpendChart()) return `<p class="muted">Graf vývoje se sestavuje z historie změn – je k dispozici jen se sdílenou databází.</p>`;
        if (data === undefined) return `<p class="muted">Načítám historii změn…</p>`;
        if (data.error) return `<p class="muted">Historii změn se nepodařilo načíst: ${esc(data.error)}</p>`;
        return "";
    }

    /** Průběh roku (souhrn nebo jeden rozpočet), nebo HTML stavu, když průběh není. */
    function spendSeries(year, budgetId, onReady) {
        if (!canSpendChart()) return { html: spendStatus(year) };
        const data = spendEntries(year, onReady);
        const status = spendStatus(year, data);
        if (status) return { html: status };
        const y = M.getYear(state(), year);
        const t = M.spendingTimeline(y ? y.budgets : [], data.entries, year, new Date());
        if (!t.lastMonth) return { html: `<p class="muted">Rok ${esc(year)} ještě nezačal – průběh čerpání bude vidět od ledna.</p>` };
        return { series: budgetId ? t.byBudget[budgetId] : t };
    }

    /** Karta Vývoj čerpání v Přehledu roku (s výběrem rozpočtu). */
    function overviewSpendCard(year, budgets) {
        if (spend.pick && !budgets.some(b => b.id === spend.pick)) spend.pick = "";
        const s = spendSeries(year, spend.pick || null, () => { if (ui.view === "overview") renderOverview(); });
        const pick = budgets.length > 1 ? `<label class="spend-pick"><span class="sr-only">Rozpočet</span><select data-spend-pick>
                <option value="">Všechny rozpočty</option>
                ${budgets.map(b => `<option value="${esc(b.id)}"${b.id === spend.pick ? " selected" : ""}>${esc(b.name)}</option>`).join("")}
            </select></label>` : "";
        return `<div class="card spend-card">
                <div class="spend-head"><h3>Vývoj čerpání</h3>${pick}</div>
                ${s.series ? spendBlock("ov", s.series, year) : s.html}
            </div>`;
    }

    /** Okno s grafem vývoje čerpání jednoho rozpočtu. */
    function openSpendDialog(code) {
        const b = budgetByCode(code || ui.budget);
        if (!b) return;
        const year = ui.year;
        const body = () => {
            const s = spendSeries(year, b.id, () => {
                const dlg = $("dialog");
                if (dlg.open && $("dialogBody").querySelector("[data-spend-dialog='" + b.id + "']")) {
                    $("dialogBody").innerHTML = body();
                    drawSpendCharts($("dialogBody"));
                }
            });
            return `<div class="spend-dialog" data-spend-dialog="${esc(b.id)}">${s.series ? spendBlock("dlg", s.series, year) : s.html}</div>`;
        };
        openDialog({ title: "Vývoj čerpání – " + b.name, body: body(), wide: true });
        drawSpendCharts($("dialogBody"));
    }

    /** Nakreslí grafy v kořeni (SVG v šířce kontejneru). */
    // ------------------------------------------------------------ stav rozpočtu k datu (zpětný report, jen pro čtení)

    /**
     * Uživatel (2026-12-19): „Zobrazit k datu“ ukáže rozpočet jen pro čtení tak, jak vypadal ke konci zvoleného dne
     * (např. 30. 6. pro pololetní zprávu výboru), s tiskem a exportem do Excelu s vyznačeným datem. Stav dopočítá
     * M.budgetAsOf z historie změn (store.loadBudgetHistory, migrace 055). Neslouží k hlídání plánu.
     * asOfView = { year, code, date, budget } – zobrazená kopie rozpočtu; currentBudget() ji vrací, dokud je otevřený
     * týž rozpočet (přepnutí rozpočtu, roku nebo pohledu stav k datu ukončí). Kopie má údaj asOf → isBudgetLocked = jen čtení.
     */
    let asOfView = null;
    const canAsOf = () => store.mode === "remote" && hasHistory() && typeof store.loadBudgetHistory === "function";
    function asOfBudget() {
        if (!asOfView) return null;
        if (asOfView.year !== ui.year || asOfView.code !== ui.budget || ui.view !== "budget") { asOfView = null; return null; }
        return asOfView.budget;
    }
    const isoDay = d => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");

    function asOfDialog(code) {
        const b = M.getBudget(state(), ui.year, code || ui.budget);
        if (!b || !canAsOf()) return;
        const year = Number(ui.year);
        const today = isoDay(new Date());
        const cur = asOfBudget();
        const def = cur && asOfView.code === b.code ? asOfView.date
            : year < new Date().getFullYear() ? year + "-12-31" : today;
        const quick = [["03-31", "31. 3."], ["06-30", "30. 6."], ["09-30", "30. 9."], ["12-31", "31. 12."]]
            .filter(q => year + "-" + q[0] <= today);
        const body = `<p class="muted asof-intro">Rozpočet se zobrazí jen pro čtení tak, jak vypadal na konci zvoleného dne. Stav se dopočítá z historie změn; můžete ho vytisknout nebo exportovat do Excelu.</p>
            <label class="field" for="f_asof"><span>Stav ke dni</span><input type="date" id="f_asof" name="date" value="${esc(def)}" max="${esc(today)}" required></label>
            ${quick.length ? `<div class="asof-quick" role="group" aria-label="Rychlá volba">${quick.map(q => `<button type="button" class="btn btn-ghost btn-sm" data-asof-quick="${year}-${q[0]}">${esc(q[1] + " " + year)}</button>`).join("")}</div>` : ""}`;
        openDialog({
            title: "Zobrazit k datu – " + b.name,
            body,
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Zobrazit", value: "ok", cls: "btn-primary" }],
            onSubmit: async (v, form) => {
                const date = String(form.elements.date.value || "");
                if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Zadejte datum.");
                if (date > today) throw new Error("Datum nesmí být v budoucnosti.");
                await showAsOf(b, date);
            }
        });
        $("dialogBody").querySelectorAll("[data-asof-quick]").forEach(btn => btn.addEventListener("click", () => {
            $("f_asof").value = btn.getAttribute("data-asof-quick");
        }));
    }

    async function showAsOf(b, date) {
        setBusy(true);
        try {
            const hist = await store.loadBudgetHistory(b.id, new Date(M.asOfLimit(date)).toISOString());
            const live = M.getBudget(state(), ui.year, b.code) || b; // mezitím mohl přijít nový stav
            asOfView = { year: ui.year, code: live.code, date, budget: M.budgetAsOf(live, hist, date) };
            ui.budget = live.code;
            ui.view = "budget";
            saveUi();
            render();
            window.scrollTo({ top: 0 });
        } finally {
            setBusy(false);
        }
    }

    function closeAsOf() {
        asOfView = null;
        render();
    }

    /** Pruh nad souhrnem: datum stavu, upozornění a tlačítka (jiné datum, tisk, Excel, zpět na dnešek). */
    function renderAsOfBar() {
        const el = $("asOfBar");
        const b = asOfBudget();
        el.hidden = !b;
        document.body.classList.toggle("as-of", !!b);
        if (!b) { el.innerHTML = ""; return; }
        const info = b.asOfInfo || {};
        const notes = [];
        if (info.notYet) notes.push("Rozpočet byl založen až po tomto dni – zobrazuje se stav po založení.");
        if (info.approx) notes.push(`U ${info.approx === 1 ? "1 položky nebo kapitoly" : info.approx + " položek nebo kapitol"} smazané dříve, než se začaly ukládat zálohy smazaných údajů, nejsou známé všechny částky (počítá se s posledními známými hodnotami).`);
        if (!info.changes) notes.push("Od tohoto dne se rozpočet nezměnil – stav odpovídá dnešku.");
        notes.push("Pořadí položek se v historii neukládá, položky jsou v dnešním pořadí. Změny provedené před zavedením historie změn (prosinec 2026) nejsou známé.");
        el.innerHTML = `<div class="asof-row">
                <div class="asof-title">${lineIcon("calendar")}<strong>Stav k ${esc(M.formatAsOf(b.asOf))}</strong><span class="asof-sub">jen pro čtení · dopočteno z historie změn</span></div>
                <div class="asof-actions">
                    <button type="button" class="btn btn-ghost btn-sm" data-action="asof-date">Jiné datum</button>
                    <button type="button" class="btn btn-ghost btn-sm" data-action="asof-print">Tisk / PDF</button>
                    <button type="button" class="btn btn-ghost btn-sm" data-action="asof-xlsx">Excel</button>
                    <button type="button" class="btn btn-primary btn-sm" data-action="asof-close">Zpět na dnešek</button>
                </div>
            </div>
            <ul class="asof-notes">${notes.map(n => `<li>${esc(n)}</li>`).join("")}</ul>`;
    }

    function exportAsOfXlsx() {
        const b = asOfBudget();
        if (!b) return;
        exportXlsx([b], fileName(b.name) + "_" + ui.year + "_k_" + b.asOf + ".xlsx", "budget");
        toast("Exportován stav k " + M.formatAsOf(b.asOf) + " do Excelu");
    }

    function drawSpendCharts(root) {
        (root || document).querySelectorAll(".spend-chart[data-chart]").forEach(el => {
            const d = spend.charts.get(el.getAttribute("data-chart"));
            if (d && el.clientWidth) drawSpendChart(el, d.series, d.year);
        });
    }

    function drawSpendChart(el, series, year) {
        const W = el.clientWidth;
        const narrow = W < 520;
        const H = narrow ? 210 : 250;
        const padL = narrow ? 50 : 62, padR = 14, padT = 12, padB = 26;
        const pts = [series.start].concat(series.months).filter(Boolean);
        const ax = niceAxis(Math.max(0, ...pts.map(p => Math.max(p.allocated, p.spent))));
        const X = x => padL + x / 12 * (W - padL - padR);
        const Y = v => padT + (1 - Math.max(0, v) / ax.max) * (H - padT - padB);
        const line = f => pts.map((p, i) => (i ? "L" : "M") + X(p.x).toFixed(1) + " " + Y(p[f]).toFixed(1)).join(" ");
        const grid = [];
        for (let v = 0; v <= ax.max + 1e-9; v += ax.step) {
            grid.push(`<line class="sc-grid${v === 0 ? " base" : ""}" x1="${padL}" x2="${W - padR}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}"/>`
                + `<text class="sc-ylab" x="${padL - 8}" y="${(Y(v) + 4).toFixed(1)}" text-anchor="end">${esc(axisMoney(v))}</text>`);
        }
        const months = MONTHS_SHORT.map((m, i) => (narrow && i % 2) ? ""
            : `<text class="sc-xlab" x="${X(i + 0.5).toFixed(1)}" y="${H - 8}" text-anchor="middle">${m}</text>`).join("");
        const ticks = MONTHS_SHORT.map((_, i) => i ? `<line class="sc-tick" x1="${X(i).toFixed(1)}" x2="${X(i).toFixed(1)}" y1="${H - padB}" y2="${H - padB + 4}"/>` : "").join("");
        const last = pts[pts.length - 1];
        const area = line("spent") + ` L${X(last.x).toFixed(1)} ${Y(0).toFixed(1)} L${X(pts[0].x).toFixed(1)} ${Y(0).toFixed(1)} Z`;
        const today = last.x < 12 ? `<line class="sc-today" x1="${X(last.x).toFixed(1)}" x2="${X(last.x).toFixed(1)}" y1="${padT}" y2="${H - padB}"/>` : "";
        el.innerHTML = `<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" aria-hidden="true">
                ${grid.join("")}${ticks}${months}${today}
                <path class="sc-area" d="${area}"/>
                <path class="sc-pace" d="${line("pace")}"/>
                <path class="sc-alloc" d="${line("allocated")}"/>
                <path class="sc-spent" d="${line("spent")}"/>
                <circle class="sc-end" cx="${X(last.x).toFixed(1)}" cy="${Y(last.spent).toFixed(1)}" r="4"/>
                <g class="sc-hover" visibility="hidden"><line class="sc-cross" y1="${padT}" y2="${H - padB}"/>
                    <circle class="sc-dot-alloc" r="4"/><circle class="sc-dot-spent" r="4.5"/></g>
                <rect class="sc-hit" x="${padL}" y="0" width="${W - padL - padR}" height="${H}" fill="transparent"/>
            </svg><div class="sc-tip" hidden></div>`;
        const svg = el.querySelector("svg"), hover = el.querySelector(".sc-hover"), tip = el.querySelector(".sc-tip");
        const show = clientX => {
            const r = svg.getBoundingClientRect();
            const x = (clientX - r.left - padL) / (W - padL - padR) * 12;
            let p = pts[0];
            pts.forEach(q => { if (Math.abs(q.x - x) < Math.abs(p.x - x)) p = q; });
            const cx = X(p.x);
            hover.setAttribute("visibility", "visible");
            hover.querySelector(".sc-cross").setAttribute("x1", cx); hover.querySelector(".sc-cross").setAttribute("x2", cx);
            hover.querySelector(".sc-dot-alloc").setAttribute("cx", cx); hover.querySelector(".sc-dot-alloc").setAttribute("cy", Y(p.allocated));
            hover.querySelector(".sc-dot-spent").setAttribute("cx", cx); hover.querySelector(".sc-dot-spent").setAttribute("cy", Y(p.spent));
            const pct = p.allocated > 0 ? ` (${Math.round(p.spent / p.allocated * 100)} %)` : "";
            tip.innerHTML = `<b>${esc(pointLabel(p, year))}</b>
                <span><i class="sw sw-spent"></i>Vyčerpáno</span><span>${money(p.spent)}${pct}</span>
                <span><i class="sw sw-alloc"></i>Alokováno</span><span>${money(p.allocated)}</span>
                <span><i class="sw sw-pace"></i>Rovnoměrně</span><span>${money(p.pace)}</span>`;
            tip.hidden = false;
            const tw = tip.offsetWidth;
            tip.style.left = Math.max(0, Math.min(W - tw, cx + (cx + 14 + tw > W ? -14 - tw : 14))) + "px";
        };
        const hide = () => { hover.setAttribute("visibility", "hidden"); tip.hidden = true; };
        const hit = el.querySelector(".sc-hit");
        hit.addEventListener("pointermove", e => show(e.clientX));
        hit.addEventListener("pointerdown", e => show(e.clientX));
        hit.addEventListener("pointerleave", e => { if (e.pointerType === "mouse") hide(); });
    }

    let spendResize = 0;
    window.addEventListener("resize", () => {
        clearTimeout(spendResize);
        spendResize = setTimeout(() => {
            if (ui.view === "overview") drawSpendCharts($("overviewView"));
            if ($("dialog").open) drawSpendCharts($("dialogBody"));
        }, 120);
    });

    /** Změří plnou výšku karet a přehledu (a výšku horní lišty), aby šlo animovat a stránka neposkakovala. */
    function measureSummary() {
        const summary = $("summary");
        document.documentElement.style.setProperty("--topbar-h", document.querySelector(".topbar").offsetHeight + "px");
        document.documentElement.style.setProperty("--vw", document.documentElement.clientWidth + "px");
        if (summary.hidden) return;
        const compact = summary.classList.contains("compact");
        summary.classList.remove("animated", "compact"); // měří se plná podoba, synchronně, takže nic nebliká
        summary.style.removeProperty("--stat-h");
        summary.style.removeProperty("--sum-h");
        const h = Math.max(0, ...[...summary.children].map(c => c.offsetHeight));
        summary.style.setProperty("--stat-h", h + "px");
        summary.style.setProperty("--sum-h", summary.offsetHeight + "px");
        summary.classList.toggle("compact", compact);
    }

    /**
     * Přehled je přilepený pod horní lištou; jakmile by začal odjíždět z obrazovky (dosáhne místa
     * přilepení), karty se zploští na popis a částku. Při návratu nahoru se zase roztáhnou.
     */
    function updateSummaryCompact() {
        const summary = $("summary");
        if (summary.hidden) { summary.classList.remove("compact"); document.documentElement.classList.remove("summary-docked"); return; }
        const stickTop = document.querySelector(".topbar").getBoundingClientRect().bottom + 8;
        const compact = summary.getBoundingClientRect().top <= stickTop + 0.5;
        if (summary.classList.contains("compact") !== compact) {
            summary.classList.add("animated");
            summary.classList.toggle("compact", compact);
        }
        // zasunutý přehled a horní lišta tvoří jednu skleněnou plochu (bez hranice mezi nimi)
        document.documentElement.classList.toggle("summary-docked", compact);
    }
    let summaryFrame = 0, summaryResized = false;
    const scheduleSummary = resize => {
        if (resize) summaryResized = true;
        if (!summaryFrame) summaryFrame = requestAnimationFrame(() => {
            summaryFrame = 0;
            if (summaryResized) { summaryResized = false; measureSummary(); }
            updateSummaryCompact();
        });
    };
    window.addEventListener("scroll", () => scheduleSummary(false), { passive: true });
    window.addEventListener("resize", () => scheduleSummary(true));
    if (document.fonts && document.fonts.ready) document.fonts.ready.then(() => scheduleSummary(true));

    function matchesSearch(text) {
        const q = treeSearch();
        return !q || String(text || "").toLowerCase().indexOf(q) >= 0;
    }

    /** Vrátí true, pokud kapitola nebo něco v jejím podstromu odpovídá hledání. */
    function chapterMatches(ch) {
        if (!treeSearch()) return true;
        if (matchesSearch(ch.name)) return true;
        if (ch.items.some(itemMatches)) return true;
        return ch.children.some(chapterMatches);
    }

    function itemMatches(it) {
        // data a termíny se hledají i v zobrazené podobě („1. 3. 2026“)
        const shown = v => M.splitRange(v) ? M.formatRange(v) : /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? M.formatDate(v) : "";
        return matchesSearch(it.name) || matchesSearch(it.note)
            || Object.keys(it.extra || {}).some(k => matchesSearch(it.extra[k]) || (shown(it.extra[k]) !== "" && matchesSearch(shown(it.extra[k]))));
    }

    // ------------------------------------------------------------ hledání napříč rozpočty („Hledat všude“)
    // Přepínač v liště hledání: místo stromu jednoho rozpočtu se ukážou výsledky ze všech rozpočtů roku
    // (volitelně i minulých let), seskupené podle rozpočtu. Databáze vydá jen rozpočty, ke kterým má uživatel
    // přístup; skryté sloupce (práva role) se neprohledávají ani neukazují. Klepnutí otevře položku odkazem.

    const SEARCH_LIMIT = 300;
    const SEARCH_CACHE_MS = 60000;
    const searchCache = new Map(); // rok → { at, budgets } (jiné než načtený rok; načtený se bere vždy čerstvý)
    let searchToken = 0;

    /** Text, podle kterého se filtruje strom rozpočtu (při „Hledat všude“ se strom nefiltruje, výsledky jsou v panelu). */
    function treeSearch() { return ui.searchAll ? "" : ui.search; }

    // Vyjížděcí panel pod lištou hledání (vzhled jako nabídky, šířka rozpočtu): nahoře volby
    // „Hledat všude“ a „i minulé roky“, pod nimi výsledky ze všech rozpočtů.
    let searchPanelOpen = false;

    function openSearchPanel() {
        if (searchPanelOpen) return;
        searchPanelOpen = true;
        $("searchPanel").hidden = false;
        $("searchInput").setAttribute("aria-expanded", "true");
        renderSearchPanel();
    }

    function closeSearchPanel() {
        if (!searchPanelOpen) return;
        searchPanelOpen = false;
        searchToken++;
        $("searchPanel").hidden = true;
        $("searchInput").setAttribute("aria-expanded", "false");
    }

    function renderSearchPanel() {
        $("spAll").checked = !!ui.searchAll;
        $("spPast").checked = !!ui.searchPast;
        $("spPast").disabled = !ui.searchAll;
        $("spPast").closest("label").classList.toggle("disabled", !ui.searchAll);
        $("searchInput").placeholder = ui.searchAll ? "Hledat ve všech rozpočtech…" : "Hledat položku nebo poznámku…";
        const box = $("searchResults");
        if (!ui.searchAll) {
            searchToken++;
            box.innerHTML = `<p class="muted sp-hint">Shody se ukazují přímo v rozpočtu. Zapněte <b>Hledat všude</b> pro hledání ve všech rozpočtech roku.</p>`;
            box.removeAttribute("data-query");
            return;
        }
        if (!ui.search) {
            searchToken++;
            box.innerHTML = `<p class="muted sp-hint">Napište, co hledat ve všech rozpočtech${ui.searchPast ? " včetně minulých let" : " roku " + esc(ui.year)}.</p>`;
            box.removeAttribute("data-query");
            return;
        }
        renderGlobalSearch();
    }

    /** Roky k prohledání: aktuální a s volbou „i minulé roky“ všechny starší (od nejnovějšího). */
    function searchYears() {
        const years = [ui.year];
        if (ui.searchPast) state().years.map(y => y.year).filter(y => y < ui.year).sort((a, b) => b - a).forEach(y => years.push(y));
        return years;
    }

    async function searchYearBudgets(year) {
        if (store.mode !== "remote" || year === store.loadedYear) return store.yearBudgets(year, { full: true });
        const hit = searchCache.get(year);
        if (hit && Date.now() - hit.at < SEARCH_CACHE_MS) return hit.budgets;
        const budgets = await store.yearBudgets(year, { full: true });
        searchCache.set(year, { at: Date.now(), budgets });
        return budgets;
    }

    /** Text se zvýrazněným hledaným výrazem (bezpečně escapovaný). */
    function markHit(text) {
        const s = String(text || "");
        const i = ui.search ? s.toLowerCase().indexOf(ui.search) : -1;
        if (i < 0) return esc(s);
        return esc(s.slice(0, i)) + "<mark>" + esc(s.slice(i, i + ui.search.length)) + "</mark>" + esc(s.slice(i + ui.search.length));
    }

    async function renderGlobalSearch() {
        const box = $("searchResults");
        const token = ++searchToken;
        const query = ui.search;
        const years = searchYears();
        const head = n => `<p class="muted gs-head">${n}</p>`;
        const key = query + "|" + years.join(",");
        if (box.getAttribute("data-query") !== key) box.innerHTML = head("Hledám…");
        box.setAttribute("data-query", key);
        const groups = []; // { year, budgets: [{ budget, results }] }
        let total = 0, searched = 0, failed = "";
        for (const year of years) {
            let budgets;
            try { budgets = await searchYearBudgets(year); } catch (e) { failed = e.message; break; }
            if (token !== searchToken) return; // mezitím se hledá něco jiného
            searched += budgets.length;
            const found = M.searchBudgets(budgets, query, {
                hiddenOf: (b, rootId) => store.chapterRights(b, rootId).hidden,
                limit: Math.max(0, SEARCH_LIMIT - total)
            });
            total += found.total;
            const byBudget = new Map();
            found.results.forEach(r => {
                if (!byBudget.has(r.budget)) byBudget.set(r.budget, []);
                byBudget.get(r.budget).push(r);
            });
            if (byBudget.size) groups.push({ year, budgets: [...byBudget].map(([budget, results]) => ({ budget, results })) });
        }
        if (token !== searchToken) return;
        const where = years.length > 1 ? "v letech " + years[years.length - 1] + "–" + years[0] : "v roce " + years[0];
        const scope = `${searched === 1 ? "1 rozpočtu" : searched + " rozpočtech"}, ke kterým máte přístup, ${where}`;
        const shownCount = groups.reduce((n, g) => n + g.budgets.reduce((m, x) => m + x.results.length, 0), 0);
        const summary = total
            ? `Nalezeno ${total} ${total === 1 ? "výsledek" : total <= 4 ? "výsledky" : "výsledků"} v ${scope}.`
                + (shownCount < total ? ` Zobrazeno prvních ${shownCount} – upřesněte hledání.` : "")
            : `Nic nenalezeno v ${scope}.`;
        const cols = `<div class="gs-row gs-cols" aria-hidden="true"><span>Č.</span><span>Název</span><span class="num">Alokováno (Kč)</span><span class="num">Vyčerpáno (Kč)</span></div>`;
        const amount = (v, label, cls) => `<span class="gs-amt num${cls ? " " + cls : ""}"><small>${label}</small>${v === null ? '<span class="muted">—</span>' : amtCol(v)}</span>`;
        const row = (year, r) => {
            const t = { view: "budget", year, budget: budgetRef(r.budget) };
            if (r.type === "item") t.item = r.id; else t.chapter = r.id;
            const path = r.path.length ? `<span class="gs-path">${r.path.map(esc).join(" › ")}</span>` : "";
            const note = r.type === "item" && r.note && r.note.toLowerCase().indexOf(ui.search) >= 0 ? `<span class="gs-note">${markHit(r.note)}</span>` : "";
            const tags = (r.type === "chapter" ? `<span class="gs-tag">kapitola</span>` : "") + (r.kind === "income" ? `<span class="gs-tag">Zdroje</span>` : "");
            return `<a class="gs-row gs-hit${r.type === "chapter" ? " gs-chapter" : ""}${r.over ? " is-over" : ""}" href="${esc(M.linkHash(t))}" data-action="search-open" title="Otevřít ${r.type === "chapter" ? "kapitolu" : "položku"} ${esc(r.number)} v rozpočtu ${esc(r.budget.name)}">
                <span class="gs-num">${esc(r.number)}</span>
                <span class="gs-name"><span class="gs-title">${markHit(r.name) || '<em class="muted">(bez názvu)</em>'}${tags}</span>${path}${note}</span>
                ${amount(r.allocated, "Alokováno")}
                ${amount(r.spent, "Vyčerpáno", r.over ? "neg" : "")}
            </a>`;
        };
        box.innerHTML = head(esc(summary) + (failed ? ` <span class="neg">Starší roky se nepodařilo načíst: ${esc(failed)}</span>` : ""))
            + groups.map(g => (years.length > 1 ? `<h3 class="gs-year">${esc(g.year)}</h3>` : "")
                + g.budgets.map(x => `<section class="gs-budget">
                    <header class="gs-bhead"><b>${esc(x.budget.name)}</b><span class="muted">${x.results.length}</span></header>
                    ${cols}${x.results.map(r => row(g.year, r)).join("")}
                </section>`).join("")).join("")
            + (!total && !ui.searchPast && state().years.some(y => y.year < ui.year)
                ? `<p class="muted sp-hint">Zkuste zapnout „I minulé roky“.</p>` : "");
    }

    let renderLocks = new Map(); // id kapitoly → zamčená kapitola nad ní (včetně ní), viz M.chapterLocks

    function renderTree(b, kind, container) {
        const list = b[kind];
        if (!list.length) {
            container.innerHTML = `<p class="muted pad">Žádné kapitoly.</p>`;
            return;
        }
        const infos = {};
        M.walkChapters(b, (ch, info) => { infos[ch.id] = info; });
        renderLocks = M.chapterLocks(b);
        const html = list.filter(chapterMatches).map(ch => renderChapter(ch, infos)).join("");
        container.innerHTML = html || `<p class="muted pad">Nic neodpovídá hledání.</p>`;
        applyXScroll();
    }

    const fmtNum = new Intl.NumberFormat("cs-CZ", { maximumFractionDigits: 4 });

    const AMOUNT_LABEL = {
        expense: { allocated: "Alokováno", spent: "Vyčerpáno", remaining: "Zbývá" },
        income: { allocated: "Alokováno", spent: "Vyčerpáno", remaining: "Zbývá" }
    };
    const amountOrderOf = root => M.isAmountOrder(root.amountOrder) ? root.amountOrder : M.AMOUNT_COLUMNS;

    /*
     * Tabulka má ve všech rozpočtech roku stejnou šířku a stejné rozložení: Číslo a Název vlevo, oddělovač,
     * tři částky a akce vpravo vždy na stejném místě, takže se při přepínání záložek nic neposouvá.
     * Rámec stránky (--frame-w) je pro celý rok stejný: výchozích 1200 px, širší jen tolik, aby se celý vešel
     * rozpočet roku s nejvíc vlastními sloupci (nejvýš do šířky okna). Zámek v posledním sloupci se počítá
     * také za celý rok.
     *
     * Vlastní sloupce mají v rozpočtu společnou oblast mezi Názvem a oddělovačem. Kapitola s užšími sloupci
     * ji vyplní úměrným roztažením svých sloupců, bez sloupců prázdnou oblastí, takže jsou sloupce pod sebou.
     * Název má nejméně 240 px (na úzké obrazovce až 140 px); když se sloupce vedle něj nevejdou, oblast se
     * zúží a vodorovně se posouvá jen ona (ve všech řádcích rozpočtu najednou, posuvník je v záhlaví).
     * Název i částky zůstávají na místě. Vodorovné posouvání celé tabulky zůstává jen jako záchrana
     * tam, kde se nevejde ani to (telefon na šířku).
     */
    const FINAL_W = 32; // zámek zamčené položky / kapitoly v posledním sloupci (musí odpovídat --act v css/app.css)
    const NAME_W = 240, NAME_W_MIN = 140, X_MIN = 160, GAP = 24; // vodorovná mezera mezi sloupci tabulky (musí odpovídat column-gap v css/app.css)
    let colLayout = { area: 0, view: 0, tracks: new Map() };
    let layoutSpecs = [];
    let xScroll = 0, xScrollKey = ""; // společné vodorovné posunutí vlastních sloupců a rozpočet, ke kterému patří
    let printing = false; // při tisku se vlastní sloupce neposouvají, ale jsou vidět celé

    const cssNum = (el, name, fallback) => { const v = parseFloat(getComputedStyle(el).getPropertyValue(name)); return isFinite(v) ? v : fallback; };
    const sum = list => list.reduce((a, b) => a + b, 0);

    /** Vlastní sloupce hlavní kapitoly rozpočtu b, jak je uživatel uvidí (práva role + vlastní skrytí). */
    function columnsOf(b, root) {
        const hidden = store.chapterRights(b, root.id).hidden;
        const own = new Set(prefs.hidden[ui.year + ":" + b.code] || []);
        return (root.columns || []).filter(c => !hidden.has(c.id) && !own.has("col:" + c.name));
    }
    /** Šířky vlastních sloupců každé hlavní kapitoly rozpočtu b. */
    const specsOf = b => ["expense", "income"].flatMap(k => b[k]).map(r => ({ id: r.id, widths: columnsOf(b, r).map(M.widthOf) }));
    /** Plná šířka oblasti vlastních sloupců (nejširší hlavní kapitola, včetně mezer mezi sloupci). */
    const areaOf = specs => Math.max(0, ...specs.filter(x => x.widths.length).map(x => sum(x.widths) + GAP * (x.widths.length - 1)));

    /** Sloupec Číslo je jen tak široký, jak potřebuje nejdelší číslo dané úrovně v rozpočtech roku, plus malá
     *  mezera (NUM_PAD), aby název stál kousek za číslem. Úroveň = počet částí čísla (3 = „1“, 3.2 = „1.2“…);
     *  šířky jsou v proměnných --nw1, --nw2… na #main, kapitola si svou bere přes --numc (renderChapter);
     *  položky čísla nezobrazují, jejich řádek má stejné rozložení jako řádek kapitoly.
     *  Stejné ve všech rozpočtech roku, takže tabulka má všude stejné rozložení. Vrací nejširší sloupec. */
    const NUM_PAD = 4, NUM_DEF = 32;
    let numCanvas = null, numLevels = 0;
    function numberWidths(budgets, el) {
        const longest = [];
        const note = n => { const k = n.split(".").length; if (!longest[k] || n.length > longest[k].length) longest[k] = n; };
        budgets.forEach(x => M.walkChapters(x, (ch, info) => {
            note(info.number);
            note(info.number + "." + Math.max(1, ch.items.length + ch.children.length));
        }));
        const cs = getComputedStyle(el);
        numCanvas = numCanvas || document.createElement("canvas");
        const ctx = numCanvas.getContext("2d");
        ctx.font = "700 " + cs.fontSize + " " + cs.fontFamily; // řádky kapitol jsou tučné
        let widest = 0;
        for (let k = 1; k < Math.max(longest.length, numLevels + 1); k++) {
            // číslice jsou tabulkové (stejně široké), proto stačí změřit číslo se samými osmičkami
            const n = longest[k] || "8" + ".8".repeat(k - 1);
            const w = Math.ceil(ctx.measureText(n.replace(/\d/g, "8")).width) + NUM_PAD;
            el.style.setProperty("--nw" + k, w + "px");
            widest = Math.max(widest, w);
        }
        numLevels = Math.max(numLevels, longest.length - 1);
        return widest || NUM_DEF;
    }

    /** Spočítá rámec stránky (stejný pro celý rok), šířku oblasti vlastních sloupců a stopy mřížky hlavních kapitol. */
    function layoutColumns(b) {
        const main = $("main"), rootEl = document.documentElement;
        if (b) {
            const key = ui.year + ":" + b.code;
            if (key !== xScrollKey) { xScrollKey = key; xScroll = 0; } // jiný rozpočet začíná od prvního sloupce
            layoutSpecs = specsOf(b);
        }
        if (!b && b !== undefined) layoutSpecs = [];
        const y = currentYear();
        // rozpočty, Přehled roku, Nastavení i Administrace mají společný rámec roku (stejně široký)
        const budgets = y ? y.budgets : [];
        main.classList.toggle("has-final", budgets.some(hasFinalColumn));
        main.style.setProperty("--numw", numberWidths(budgets, main) + "px"); // nejširší (pro výpočet místa)
        const pad = parseFloat(getComputedStyle(main).paddingLeft) || 0;
        // vše kromě Názvu a vlastních sloupců: stopy, mezery, odsazení řádku, okraj karty, rezerva na odsazení podkapitol
        const fixedOf = cols => cssNum(main, "--numw", NUM_DEF) + cssNum(main, "--sep", 28) + 3 * cssNum(main, "--amt", 130)
            + cssNum(rootEl, "--tap", 44) + (main.classList.contains("has-final") ? FINAL_W : 0) + GAP * (6 + (cols ? 1 : 0)) + 40 + 2 + 16;
        const widest = Math.max(0, ...budgets.map(x => { const a = areaOf(specsOf(x)); return fixedOf(a > 0) + NAME_W + a; }));
        rootEl.style.setProperty("--frame-w", Math.max(1200, Math.ceil(widest + 2 * pad)) + "px");
        const area = areaOf(layoutSpecs);
        const fixed = fixedOf(area > 0);
        const room = main.clientWidth - 2 * pad - fixed; // místo pro Název a vlastní sloupce
        let view = area;
        if (!printing && window.matchMedia("(min-width: 641px)").matches && area > room - NAME_W) {
            // nejdřív se zužuje oblast sloupců (až na 160 px), potom Název (až na 140 px); užší oblast už ne –
            // když se nevejde ani tak, posouvá se celá tabulka (min. šířka karty v css/app.css)
            view = Math.max(room - NAME_W, Math.min(area, X_MIN, room - NAME_W_MIN), Math.min(area, X_MIN));
            view = Math.floor(view);
        }
        main.style.setProperty("--xarea", area ? (view + GAP) + "px" : "0px");
        if (area) main.style.setProperty("--xview", view + "px"); else main.style.removeProperty("--xview");
        main.style.setProperty("--name-min", NAME_W_MIN + "px");
        main.classList.toggle("x-scroll", area > 0 && view < area);
        const map = new Map();
        layoutSpecs.forEach(x => {
            if (!area) return;
            if (!x.widths.length) { map.set(x.id, area + "px"); return; }
            const own = sum(x.widths), extra = area - (own + GAP * (x.widths.length - 1));
            map.set(x.id, x.widths.map(w => (Math.floor((w + extra * w / own) * 100) / 100) + "px").join(" "));
        });
        colLayout = { area, view, tracks: map };
    }

    /** Po změně velikosti okna přepočítá rozložení a přenese ho na vykreslené kapitoly. */
    function relayoutColumns() {
        if ($("main").hidden) return;
        layoutColumns();
        document.querySelectorAll("article.chapter.depth-1[data-chapter]").forEach(el => {
            const t = colLayout.tracks.get(el.getAttribute("data-chapter"));
            if (t) el.style.setProperty("--xcols", t); else el.style.removeProperty("--xcols");
        });
        applyXScroll();
    }
    let layoutFrame = 0;
    window.addEventListener("resize", () => { if (!layoutFrame) layoutFrame = requestAnimationFrame(() => { layoutFrame = 0; relayoutColumns(); }); });
    window.addEventListener("beforeprint", () => { printing = true; relayoutColumns(); });
    window.addEventListener("afterprint", () => { printing = false; relayoutColumns(); });

    /*
     * Společné posouvání vlastních sloupců: každý řádek má vlastní posuvnou oblast (.xs), posunutí jedné
     * se přenese na všechny ostatní. Hodnota, kterou jsme oblasti nastavili sami, se pamatuje, aby se
     * její pozdější událost „scroll“ nebrala jako pohyb uživatele (jinak by se oblasti přetahovaly).
     */
    const xSet = new WeakMap();
    function applyXScroll(except) {
        const max = Math.max(0, colLayout.area - colLayout.view);
        xScroll = Math.min(Math.max(0, xScroll), max);
        document.querySelectorAll("#main .xs").forEach(el => {
            if (el === except || el.scrollLeft === xScroll) return;
            xSet.set(el, xScroll);
            el.scrollLeft = xScroll;
        });
        const main = $("main");
        main.classList.toggle("x-more-l", xScroll > 1);
        main.classList.toggle("x-more-r", xScroll < max - 1);
    }
    document.addEventListener("scroll", e => {
        const el = e.target;
        if (!el.classList || !el.classList.contains("xs")) return;
        if (xSet.has(el)) {
            const mine = xSet.get(el) === el.scrollLeft;
            xSet.delete(el);
            if (mine) return;
        }
        if (el.scrollLeft === xScroll) return;
        xScroll = el.scrollLeft;
        applyXScroll(el);
    }, true);

    /** Stopy mřížky vlastních sloupců hlavní kapitoly (proměnná --xcols platí pro celý podstrom). */
    function xcolsStyle(root) {
        const t = colLayout.tracks.get(root.id);
        return t ? `--xcols:${t};` : "";
    }

    /** Oblast vlastních sloupců řádku (posouvá se, když se sloupce nevejdou); bez sloupců v rozpočtu nic. */
    const xWrap = inner => colLayout.area ? `<span class="xs"><span class="xs-in">${inner}</span></span>` : "";

    /**
     * Záhlaví sloupců hlavní kapitoly: Číslo, Název, vlastní sloupce (volně přetahovatelné), úzký oddělovač s + (přidat sloupec),
     * tři částky (přetahovatelné jen mezi sebou). Úpravy jen s právem ke sloupcům.
     */
    function renderColumnHead(root, kind) {
        const rights = store.chapterRights(currentBudget(), root.id);
        const manage = rights.columns;
        const amounts = canManageBudget(); // pořadí částek je společné pro celý rozpočet
        const all = root.columns || [];
        const cols = tableColumns(root, rights);
        const hid = viewHidden(rights);
        const rid = esc(root.id);
        const drag = (group, key, index, label) => (group === "amt" ? amounts : manage)
            ? ` draggable="true" data-drag="${group}" data-key="${esc(key)}" data-root="${rid}" data-index="${index}" title="${esc(label)} – přetažením změníte pořadí${group === "x" ? ", kliknutím upravíte" : ""}"`
            : ` title="${esc(label)}"`;
        return `<div class="col-head${manage ? " can-manage" : ""}" data-root="${rid}">
            <span title="Číslo">Č.</span>
            <span class="h-name">Název</span>
            ${xWrap(cols.map(c => manage
                ? `<button type="button" class="h-col h-x${M.isSumColumn(c) ? " num" : ""}" data-action="column-menu" data-id="${esc(c.id)}"${drag("x", c.id, all.indexOf(c), c.name)}>${esc(c.name)}</button>`
                : `<span class="h-col${M.isSumColumn(c) ? " num" : ""}"${drag("x", c.id, all.indexOf(c), c.name)}>${esc(c.name)}</span>`).join(""))}
            <span class="h-sep">${manage ? `<button type="button" class="col-add" data-action="column-add" data-id="${rid}" aria-label="Přidat další pole do kapitoly ${esc(root.name)}" data-tip="Přidat další pole">+</button>` : ""}</span>
            ${amountOrderOf(root).map((k, i) => hid.has(k)
                ? `<span class="h-col h-amt num" aria-hidden="true"></span>`
                : `<span class="h-col h-amt num"${drag("amt", k, i, AMOUNT_LABEL[kind][k] + CUR)}>${AMOUNT_LABEL[kind][k]}${CUR}</span>`).join("")}
            <span></span>
        </div>`;
    }

    /** Oddělovač a tři buňky částek v pořadí rozpočtu; když je čerpáno 100 % (zbývá 0), jsou zelené. */
    function amountCells(root, kind, allocated, spent, hidden, settle) {
        const rem = allocated - spent;
        const done = allocated > 0 && Math.abs(spent - allocated) < 1e-9 ? " done" : "";
        // settle = { id, diff }: alokace se dá vyrovnat s vyčerpáním → částka je tlačítko
        const alloc = settle
            ? `<button type="button" class="settle-btn" data-action="settle-item" data-id="${esc(settle.id)}" title="${esc(settle.diff > 0
                ? "Vyrovnat: nevyčerpaných " + money(settle.diff) + " převést do jiné položky"
                : "Vyrovnat: navýšit alokaci o " + money(-settle.diff) + " z jiné položky")}">${amtCol(allocated)}</button>`
            : amtCol(allocated);
        const cell = {
            allocated: `<span class="c-amt num${done}${settle ? " c-settle" : ""}" data-label="${AMOUNT_LABEL[kind].allocated}${CUR}">${alloc}</span>`,
            spent: `<span class="c-amt num${done}" data-label="${AMOUNT_LABEL[kind].spent}${CUR}">${amtCol(spent)}${hidden && hidden.has("allocated") ? "" : ratioBar(spent, allocated, true)}</span>`,
            remaining: `<span class="c-amt num${done}${rem < 0 && !done ? " neg" : ""}" data-label="Zbývá${CUR}">${amtCol(rem)}</span>`
        };
        // skrytý sloupec zůstane jako prázdná buňka, aby částky byly pod sebou
        return `<span class="c-sep" aria-hidden="true"></span>` + amountOrderOf(root)
            .map(k => hidden && hidden.has(k) ? `<span class="c-amt num c-hidden" aria-hidden="true"></span>` : cell[k]).join("");
    }

    /** Buňky vlastních sloupců pro položku (item) nebo kapitolu (součet číselných a měnových sloupců). */
    function extraCells(cols, item, chapter) {
        return xWrap(cols.map(c => {
            let v = "", full = "";
            const sum = M.isSumColumn(c);
            if (item) {
                v = M.formatColumnValue(c, item.extra[c.id] || "");
                full = M.formatColumnValue(c, item.extra[c.id] || "", true); // termín bez roku: celé datum v bublině
            } else if (sum) {
                const total = M.chapterColumnSum(chapter, c.id);
                v = total ? M.formatColumnValue(c, total) : "";
            }
            const kind = M.columnKind(c);
            return `<span class="c-x${sum ? " num" : ""}${kind === "date" || kind === "range" ? " x-date" : ""}${v === "" ? " x-empty" : ""}" data-label="${esc(c.name)}"${v ? ` title="${esc(full || v)}"` : ""}><span class="x-v">${esc(v)}</span></span>`;
        }).join(""));
    }

    function renderChapter(ch, infos) {
        const info = infos[ch.id];
        const t = M.chapterTotals(ch);
        const b = currentBudget();
        const collapsed = !treeSearch() && isCollapsed(b, ch.id);
        const items = ch.items.map((it, i) => ({ it, i })).filter(x => !treeSearch() || itemMatches(x.it) || matchesSearch(ch.name));
        const shownItems = new Set(items.map(x => x.i));
        const children = ch.children.filter(chapterMatches); // podkapitoly stojí mezi položkami (M.entries)
        const rights = store.chapterRights(b, info.root.id);
        const cols = tableColumns(info.root, rights);
        const hid = viewHidden(rights);
        const lock = renderLocks.get(ch.id) || null; // zamčená kapitola (ona sama nebo nadřazená): vše pod ní jen pro čtení
        const menu = canEdit() && (rights.structure || rights.columns || canManageBudget() || rights.finalize || store.canColorChapters());
        const move = prefs.editMode && canEdit() && rights.structure && info.depth > 1; // hlavní kapitoly tažením nepřesouváme; jen v režimu úprav
        const hue = M.normalizeHue(ch.hue); // vlastní barva (podkapitoly bez ní dědí barvu přes proměnné CSS)
        return `
        <article class="chapter depth-${Math.min(info.depth, 4)}${hue !== null ? " has-hue" : ""}" style="--lvl:${info.depth - 1};--numc:var(--nw${info.depth}, ${NUM_DEF}px);${info.depth === 1 ? xcolsStyle(ch) : ""}${hue !== null ? hueVars(hue) : ""}" data-chapter="${esc(ch.id)}">
            ${info.depth === 1 ? renderColumnHead(ch, info.kind) : ""}
            <div class="row chapter-row${collapsed ? " collapsed" : ""}${M.isChapterFinal(ch) ? " is-locked" : ""}${move ? " can-move" : ""}${linkFocus && linkFocus.chapter === ch.id ? " is-linked" : ""}">
                ${move ? `<span class="grip" data-grip-chapter="${esc(ch.id)}" title="Přetažením přesunete podkapitolu, i mezi položky; puštěním doprostřed záhlaví jiné podkapitoly ji do ní vnoříte" aria-hidden="true"></span>` : ""}
                <button type="button" class="toggle" data-action="toggle" data-id="${esc(ch.id)}" aria-expanded="${!collapsed}" aria-label="${collapsed ? "Rozbalit" : "Sbalit"} kapitolu">${collapsed ? "▸" : "▾"}</button>
                <span class="c-num">${esc(info.number)}</span>
                <span class="c-name">
                    <span class="name" title="${esc(ch.name)}">${esc(ch.name) || '<em class="muted">(bez názvu)</em>'}</span>
                </span>
                ${extraCells(cols, null, ch)}
                ${amountCells(info.root, info.kind, t.allocated, t.spent, hid)}
                <span class="c-act">${M.isChapterFinal(ch) ? lockMark("Zamčená kapitola – vše v ní je jen pro čtení") : ""}<button type="button" class="icon-btn more${menu ? "" : " more-link"}" data-action="chapter-menu" data-id="${esc(ch.id)}" aria-label="${menu ? "Akce" : "Odkaz na"} kapitoly ${esc(info.number)}">⋯</button></span>
            </div>
            ${collapsed ? "" : `
            <div class="chapter-body">
                ${M.entries(ch).map(e => e.type === "item"
                    ? (shownItems.has(e.index) ? renderItem(b, e.item, M.itemNumber(info, ch, e.index), info, rights, cols, hid, lock) : "")
                    : (children.includes(e.chapter) ? renderChapter(e.chapter, infos) : "")).join("")}
                ${rights.structure && !lock ? `<div class="row add-row">
                    <button type="button" class="btn btn-ghost btn-sm" data-action="add-item" data-id="${esc(ch.id)}">+ Položka</button>
                    <button type="button" class="btn btn-ghost btn-sm" data-action="add-sub" data-id="${esc(ch.id)}">+ Podkapitola</button>
                </div>` : ""}
            </div>`}
        </article>`;
    }

    /** Je v rozpočtu něco zamčené (položka nebo kapitola)? Pak má poslední sloupec místo na zámek. */
    function hasFinalColumn(b) {
        let any = false;
        M.walkChapters(b, ch => { if (!any && (M.isChapterFinal(ch) || ch.items.some(M.isFinal))) any = true; });
        return any;
    }

    /** Obrysový zámek na konci řádku zamčené položky nebo kapitoly (zamyká a odemyká se z nabídky ⋯). */
    function lockMark(title) {
        return `<span class="final-lock" title="${esc(title)}" role="img" aria-label="${esc(title)}">${lineIcon("lock")}</span>`;
    }

    /** Poslední buňka řádku položky: zámek zamčené položky a menu ⋯. */
    function itemActions(it, number, rights, menu) {
        const fin = M.isFinal(it) ? lockMark("Zamčená položka – jen pro čtení") : "";
        // ⋯ má každý (aspoň „Kopírovat odkaz“); kdo nemůže nic měnit, vidí ho jen při najetí myší / tlumeně
        const more = `<button type="button" class="icon-btn more${menu ? "" : " more-link"}" data-action="item-menu" data-id="${esc(it.id)}" aria-label="${menu ? "Akce" : "Odkaz na"} položky ${esc(it.name || number)}">⋯</button>`;
        return `<span class="c-act">${fin}${more}</span>`;
    }

    function renderItem(b, it, number, info, rights, cols, hid, lock) {
        const name = esc(it.name) || '<em class="muted">(bez názvu)</em>';
        const final = M.isFinal(it) || !!lock; // vlastní zámek nebo zamčená kapitola nad položkou
        const edit = M.canEditAnyField(rights);
        const open = edit && !final; // okno položky jen pro toho, kdo v ní smí něco měnit (ne v uzavřeném roce, ne zamčená)
        const move = prefs.editMode && canEdit() && rights.structure; // jen v režimu úprav; i zamčenou položku lze přesouvat (v zamčené kapitole jen v jejím rámci)
        const menu = edit && (!final || rights.structure) || canEdit() && rights.finalize && !lock;
        const diff = canEdit() && rights.allocated && !hid.has("allocated") && !lock ? M.settleDiff(info.kind, it) : 0;
        return `
            <div class="row item-row${M.isOverspent(info.kind, it.allocated, it.spent) ? " is-over" : ""}${final ? " is-final" : ""}${move ? " can-move" : ""}${linkFocus && linkFocus.item === it.id ? " is-linked" : ""}" data-item="${esc(it.id)}">
                ${move ? `<span class="grip" data-grip="${esc(it.id)}" title="Přetažením přesunete položku (i do jiné kapitoly)" aria-hidden="true"></span>` : ""}
                <span class="c-num" aria-hidden="true"></span>
                <span class="c-name">
                    ${open ? `<button type="button" class="link name" data-action="edit-item" data-id="${esc(it.id)}" title="${esc(it.name)}">${name}</button>` : `<span class="name" title="${esc(it.name)}">${name}</span>`}
                    ${it.note && !hid.has("note") ? `<span class="note" title="${esc(it.note)}">${esc(it.note)}</span>` : ""}
                </span>
                ${extraCells(cols, it, null)}
                ${amountCells(info.root, info.kind, it.allocated, it.spent, hid, diff ? { id: it.id, diff } : null)}
                ${itemActions(it, number, rights, menu)}
            </div>`;
    }

    // ------------------------------------------------------------ nastavení

    function renderSettings() {
        const remoteMode = store.mode === "remote";
        const account = remoteMode ? `
            <div class="card settings-card">
                <div class="settings-group">
                    <div class="account-name">${esc(store.user.displayName || store.user.email)}</div>
                    ${store.user.displayName ? `<div class="account-email">${esc(store.user.email)}</div>` : ""}
                    <div class="account-role">${store.user.roleNames.length ? esc(store.user.roleNames.join(", ")) : "bez role"}</div>
                    ${store.user.roleNames.length ? "" : `<p class="settings-line muted">Požádejte administrátora o přidělení role.</p>`}
                    ${currentYear() ? `<div class="account-rights">
                        <p class="settings-line">Pro vybraný rok mám tato oprávnění:</p>
                        ${store.isAdmin() ? `<ul class="role-list"><li>Všechny rozpočty: administrátor, vidí a upravuje vše</li></ul>`
                            : currentYear().budgets.length ? `<ul class="role-list">${currentYear().budgets.map(b => `<li>${esc(b.name)}: ${esc(store.roleLabel(b))}</li>`).join("")}</ul>`
                            : `<p class="settings-line muted">Žádné rozpočty.</p>`}
                    </div>` : ""}
                    <div class="settings-actions account-actions">
                        <button type="button" class="btn btn-ghost" data-action="change-password">Změnit heslo</button>
                    </div>
                </div>
            </div>` : `
            <div class="card settings-card">
                <div class="settings-group">
                    <div class="legend">Úložiště dat</div>
                    <p class="settings-line">Data jsou uložena <b>jen v tomto prohlížeči</b>. Pro sdílená data všech uživatelů nastavte databázi Supabase (návod v <code>docs/NASAZENI.md</code>).</p>
                </div>
                <div class="settings-group">
                    <div class="legend">Role a oprávnění</div>
                    <p class="settings-line">V tomto režimu nejsou žádní uživatelé, takže ani role. Záložka <b>Administrace</b> (role, práva k rozpočtům, uživatelé)
                    se objeví po připojení k Supabase: vyplňte <code>js/config.js</code> (kroky 1–3 v <code>docs/NASAZENI.md</code>) a přihlaste se jako administrátor.</p>
                </div>
            </div>`;
        const display = `
            <div class="card settings-card">
                <fieldset class="settings-group">
                    <legend>Režim zobrazení</legend>
                    ${[THEMES.slice(0, 1), THEMES.slice(1)].map(row => `
                    <div class="radio-row">${row.map(t => `
                        <label class="radio">
                            <input type="radio" name="theme" value="${t.value}"${effectiveTheme() === t.value ? " checked" : ""}>
                            <span><b>${esc(t.label)}</b>${t.hint ? `<small>${esc(t.hint)}</small>` : ""}</span>
                        </label>`).join("")}
                    </div>`).join("")}
                </fieldset>
            </div>
            ${renderPersonalSettings()}`;
        const notify = renderNotifySettings();
        const tabs = SETTINGS_TABS.filter(t => t.id !== "notify" || notify);
        if (!tabs.some(t => t.id === ui.settingsTab)) ui.settingsTab = tabs[0].id;
        const body = ui.settingsTab === "display" ? display : ui.settingsTab === "notify" ? notify : account;
        $("settingsView").innerHTML = `
            <h2>Nastavení</h2>
            <div class="admin-tabs settings-tabs" role="tablist" aria-label="Části nastavení">${tabs.map(t =>
                `<button type="button" role="tab" class="admin-tab${t.id === ui.settingsTab ? " active" : ""}" aria-selected="${t.id === ui.settingsTab}" data-action="settings-tab" data-id="${t.id}">${lineIcon(t.icon)}<span>${esc(t.label)}</span></button>`).join("")}</div>
            <div class="settings-panel" role="tabpanel">${body}</div>`;
    }

    /** Části Nastavení jako záložky nahoře, stejně jako v Administraci (Notifikace jen v databázovém režimu po migraci 037). */
    const SETTINGS_TABS = [
        { id: "account", label: "Účet", icon: "user" },
        { id: "display", label: "Zobrazení", icon: "eye" },
        { id: "notify", label: "Notifikace", icon: "bell" }
    ];

    // ------------------------------------------------------------ nápověda (☰ → Nápověda, #/napoveda)

    function openHelp() { ui.view = "help"; saveUi(); render(); window.scrollTo({ top: 0 }); }

    /** Stránka Nápověda: průvodce znovu, hledání a časté dotazy po skupinách (obsah v js/help.js). */
    function renderHelp() {
        const contact = (appSettings() || {}).adminContact;
        const groups = H.faqFor(helpContext()).map(g => `
            <section class="card help-group" data-help-group>
                <h3>${esc(g.title)}</h3>
                ${g.items.map(it => `
                <details class="help-item" id="faq-${esc(it.id)}" data-faq="${esc(it.id)}">
                    <summary>${esc(it.q)}</summary>
                    <div class="help-answer">${it.a}</div>
                </details>`).join("")}
            </section>`).join("");
        $("helpView").innerHTML = `
            <h2>Nápověda</h2>
            <div class="card help-intro">
                <div class="help-intro-row">
                    <input type="search" id="helpSearch" class="help-search" placeholder="Hledat v nápovědě…" aria-label="Hledat v nápovědě" autocomplete="off">
                    <button type="button" class="btn btn-primary help-tour-top" data-action="start-tour">${lineIcon("play")}<span>Spustit úvodního průvodce</span></button>
                </div>
            </div>
            <div class="help-groups">${groups}</div>
            <div class="help-tour-bottom"><button type="button" class="btn btn-primary" data-action="start-tour">${lineIcon("play")}<span>Spustit úvodního průvodce</span></button></div>
            <p class="help-empty muted" id="helpEmpty" hidden>Nic jsme nenašli. Zkuste jiné slovo${contact ? " nebo se obraťte na administrátora" : ""}.</p>
            <p class="help-contact muted">${contact
                ? `Nenašli jste odpověď? Obraťte se na administrátora: ${contactHtml(contact)}`
                : "Nenašli jste odpověď? Obraťte se na administrátora."}</p>`;
    }

    /** Hledání v nápovědě: skryje nesouvisející dotazy; při pár výsledcích je rovnou rozbalí. */
    function filterHelp(query) {
        const view = $("helpView");
        const q = String(query || "").trim();
        const hits = new Set(H.searchFaq(q, helpContext()).map(it => it.id));
        view.querySelectorAll("[data-faq]").forEach(el => {
            const on = hits.has(el.getAttribute("data-faq"));
            el.hidden = !on;
            if (q) el.open = on && hits.size <= 3;
        });
        view.querySelectorAll("[data-help-group]").forEach(g => { g.hidden = !g.querySelector("[data-faq]:not([hidden])"); });
        $("helpEmpty").hidden = hits.size > 0;
    }

    // ------------------------------------------------------------ úvodní průvodce (po prvním přihlášení)
    // Karta s popisem ukazuje postupně na prvky stránky (kroky a texty v js/help.js). Proběhne jednou:
    // po dokončení nebo přeskočení se uloží prefs.tourDone k účtu; znovu ho spustí Nápověda.

    const tour = { steps: [], i: 0, root: null, target: null, prev: null, frame: 0 };

    /** Co uživatel v otevřeném roce má – podle toho se ukazují dotazy v Nápovědě (js/help.js faqFor). */
    /** Smí uživatel v některém rozpočtu roku měnit alokace výdajů (a tedy vyrovnávat přečerpané položky)? */
    function canSettle(y) {
        return !!(y && y.budgets.some(b => store.canEdit(b)
            && b.expense.some(r => !M.isChapterFinal(r) && store.chapterRights(b, r.id).allocated)));
    }

    function helpContext() {
        const y = currentYear();
        const list = y ? y.budgets : [];
        return {
            edit: list.some(b => store.canEdit(b)),
            structure: list.some(b => canAddStructure(b)),
            allocation: canSettle(y),
            incomeReadOnly: list.some(b => !store.managesBudget(b)),
            history: hasHistory(),
            notify: store.mode === "remote" && !!(store.user && store.user.notifyReady)
        };
    }

    function tourContext() {
        const y = currentYear();
        return {
            year: !!y,
            budget: !!(y && y.budgets.length),
            editMode: !!(y && y.budgets.length && canAddStructure()),
            allocation: canSettle(y),
            history: hasHistory(),
            notify: store.mode === "remote" && !!(store.user && store.user.notifyReady)
        };
    }

    /** Nového uživatele provede aplikací (jen poprvé, ne když se otevřel odkazem nebo nad otevřeným oknem). */
    function maybeStartTour() {
        if (prefs.tourDone || !newcomer || tour.root || $("dialog").open) return;
        startTour();
    }

    function startTour() {
        if (tour.root) return;
        if (bell.open) closeBell();
        if (closeMenu) closeMenu(null);
        if (ui.view !== "budget" && ui.view !== "overview") {
            tour.prev = ui.view; // spuštěno z Nápovědy (nebo Nastavení): po skončení se tam vrátit
        } else tour.prev = null;
        tour.steps = H.tourSteps(tourContext());
        tour.i = 0;
        const root = document.createElement("div");
        root.className = "tour";
        root.setAttribute("role", "dialog");
        root.setAttribute("aria-modal", "true");
        root.setAttribute("aria-labelledby", "tourTitle");
        root.innerHTML = `
            <div class="tour-spot" aria-hidden="true"></div>
            <div class="tour-card">
                <div class="tour-count" id="tourCount"></div>
                <h3 id="tourTitle"></h3>
                <p id="tourText"></p>
                <div class="tour-dots" id="tourDots" aria-hidden="true"></div>
                <div class="tour-actions">
                    <button type="button" class="btn btn-ghost btn-sm tour-skip" data-tour="skip">Přeskočit</button>
                    <span class="tour-gap"></span>
                    <button type="button" class="btn btn-ghost btn-sm" data-tour="back">Zpět</button>
                    <button type="button" class="btn btn-primary btn-sm" data-tour="next">Další</button>
                </div>
            </div>`;
        root.addEventListener("click", e => {
            const b = e.target.closest("[data-tour]");
            if (!b) return;
            const what = b.getAttribute("data-tour");
            if (what === "skip") endTour();
            else if (what === "back") showTourStep(tour.i - 1);
            else if (tour.i >= tour.steps.length - 1) endTour();
            else showTourStep(tour.i + 1);
        });
        document.body.appendChild(root);
        document.body.classList.add("touring");
        tour.root = root;
        document.addEventListener("keydown", onTourKey, true);
        window.addEventListener("resize", queueTourLayout);
        window.addEventListener("scroll", queueTourLayout, { passive: true });
        showTourStep(0);
    }

    function onTourKey(e) {
        if (!tour.root || $("dialog").open) return;
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); endTour(); }
        else if (e.key === "ArrowRight") { e.preventDefault(); if (tour.i < tour.steps.length - 1) showTourStep(tour.i + 1); }
        else if (e.key === "ArrowLeft") { e.preventDefault(); if (tour.i > 0) showTourStep(tour.i - 1); }
        else if (e.key === "Tab") {
            // fokus zůstává v kartě průvodce
            const btns = [...tour.root.querySelectorAll("button")].filter(b => !b.hidden);
            const i = btns.indexOf(document.activeElement);
            e.preventDefault();
            btns[(i + (e.shiftKey ? -1 : 1) + btns.length) % btns.length].focus();
        }
    }

    /** Je prvek opravdu vidět (ne skrytý, ne nulové velikosti)? */
    function visibleEl(el) {
        if (!el || el.closest("[hidden]")) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
    }

    function showTourStep(i) {
        if (!tour.root || i < 0 || i >= tour.steps.length) return;
        tour.i = i;
        const step = tour.steps[i];
        // otevřít pohled, ve kterém je prvek kroku (Přehled roku / rozpočet)
        if (step.view && ui.view !== step.view) {
            const y = currentYear();
            if (step.view === "overview" && y) { ui.view = "overview"; urlReplace = true; saveUi(); render(); }
            else if (step.view === "budget" && y && y.budgets.length) { ensureSelection(); ui.view = "budget"; urlReplace = true; saveUi(); render(); }
        }
        let target = null;
        if (step.target) target = step.target.split(",").map(sel => document.querySelector(sel.trim())).find(visibleEl) || null;
        tour.target = target;
        if (target) target.scrollIntoView({ block: "center", inline: "nearest" });
        $("tourCount").textContent = "Krok " + (i + 1) + " z " + tour.steps.length;
        $("tourTitle").textContent = step.title;
        $("tourText").innerHTML = step.text; // texty jsou pevné v js/help.js
        $("tourDots").innerHTML = tour.steps.map((_, k) => `<span${k === i ? ` class="on"` : ""}></span>`).join("");
        const back = tour.root.querySelector('[data-tour="back"]');
        back.hidden = i === 0;
        const next = tour.root.querySelector('[data-tour="next"]');
        next.textContent = i === 0 ? "Začít" : i === tour.steps.length - 1 ? "Hotovo" : "Další";
        tour.root.querySelector('[data-tour="skip"]').hidden = i === tour.steps.length - 1;
        layoutTour();
        next.focus({ preventScroll: true });
    }

    function queueTourLayout() {
        if (!tour.root || tour.frame) return;
        tour.frame = requestAnimationFrame(() => { tour.frame = 0; layoutTour(); });
    }

    /** Rozmístí zvýraznění a kartu: pod prvek, když se nevejde, nad něj; bez prvku doprostřed. */
    function layoutTour() {
        if (!tour.root) return;
        const spot = tour.root.querySelector(".tour-spot");
        const card = tour.root.querySelector(".tour-card");
        const vw = document.documentElement.clientWidth, vh = window.innerHeight;
        const t = tour.target && visibleEl(tour.target) ? tour.target.getBoundingClientRect() : null;
        tour.root.classList.toggle("no-target", !t);
        card.style.left = card.style.top = "";
        card.classList.remove("at-top", "at-bottom");
        if (!t) { spot.hidden = true; return; }
        const pad = 6;
        spot.hidden = false;
        Object.assign(spot.style, {
            left: (t.left - pad) + "px", top: (t.top - pad) + "px",
            width: (t.width + pad * 2) + "px", height: (t.height + pad * 2) + "px"
        });
        const ch = card.offsetHeight, cw = card.offsetWidth, gap = 14;
        if (vw <= 640) {
            // telefon: karta přes celou šířku dole, nebo nahoře, když je prvek v dolní polovině
            card.classList.add(t.top + t.height / 2 > vh / 2 ? "at-top" : "at-bottom");
            return;
        }
        let top = t.bottom + pad + gap;
        if (top + ch > vh - 12 && t.top - pad - gap - ch >= 12) top = t.top - pad - gap - ch;
        top = Math.max(12, Math.min(top, vh - ch - 12));
        const left = Math.max(12, Math.min(t.left + t.width / 2 - cw / 2, vw - cw - 12));
        card.style.left = left + "px";
        card.style.top = top + "px";
    }

    function endTour() {
        if (!tour.root) return;
        document.removeEventListener("keydown", onTourKey, true);
        window.removeEventListener("resize", queueTourLayout);
        window.removeEventListener("scroll", queueTourLayout);
        if (tour.frame) cancelAnimationFrame(tour.frame);
        tour.frame = 0;
        tour.root.remove();
        tour.root = null;
        tour.target = null;
        document.body.classList.remove("touring");
        newcomer = false;
        if (!prefs.tourDone) { prefs.tourDone = true; savePrefs(); }
        if (tour.prev) { ui.view = tour.prev; tour.prev = null; urlReplace = true; saveUi(); render(); }
        window.scrollTo({ top: 0 });
    }

    // ------------------------------------------------------------ nastavení upozornění (migrace 037)

    const NOTIFY_CHANNEL_LABEL = { email: "E-mail", push: "Push" };

    function notifySettings() { return M.normalizeNotify(store.user && store.user.notify); }

    /** Nastavení → Notifikace: co sledovat, jakým kanálem, prahy čerpání, kdy posílat e-maily. */
    function renderNotifySettings() {
        if (store.mode !== "remote" || !store.user || !store.user.notifyReady) return "";
        const n = notifySettings();
        const events = M.NOTIFY_EVENTS.filter(e => !e.admin || store.isAdmin());
        const y = currentYear();
        const budgets = y ? y.budgets : [];
        const all = n.follow.all;
        const budgetRows = budgets.map(b => {
            const whole = n.follow.budgets.indexOf(b.code) >= 0;
            const roots = b.expense.concat(b.income);
            return `
                    <div class="notify-budget">
                        <label class="chip-check"><input type="checkbox" name="n_budget" value="${esc(b.code)}"${whole ? " checked" : ""}${all ? " disabled" : ""}> <b>${esc(b.name)}</b> <span class="muted">celý rozpočet</span></label>
                        ${roots.length ? `<div class="pref-chips pref-indent">${roots.map(r => `<label class="chip-check"><input type="checkbox" name="n_chapter" value="${esc(r.id)}"${whole || n.follow.chapters.indexOf(r.id) >= 0 ? " checked" : ""}${all || whole ? " disabled" : ""}> ${esc(r.name) || "(bez názvu)"}</label>`).join("")}</div>` : ""}
                    </div>`;
        }).join("");
        const digest = n.email.mode === "digest";
        return `
            <div class="card settings-card">
                <fieldset class="settings-group notify-settings">
                    <legend>Upozornění</legend>
                    <p class="muted small">Vyberte, co vám má aplikace hlásit a jak. Vlastní změny se nehlásí. Novinky v aplikaci (ikona historie) fungují vždy.
                    Push oznámení je potřeba zapnout na každém zařízení zvlášť (níže).</p>
                    <table class="notify-table">
                        <thead><tr><th scope="col">Co hlásit</th>${M.NOTIFY_CHANNELS.map(c => `<th scope="col">${NOTIFY_CHANNEL_LABEL[c]}</th>`).join("")}</tr></thead>
                        <tbody>${events.map(e => `
                            <tr><th scope="row">${esc(e.label)}</th>${M.NOTIFY_CHANNELS.map(c => `<td><input type="checkbox" name="n_event" value="${e.key}:${c}"${(n.events[e.key] || []).indexOf(c) >= 0 ? " checked" : ""} aria-label="${esc(e.label)} – ${NOTIFY_CHANNEL_LABEL[c]}"></td>`).join("")}</tr>`).join("")}
                        </tbody>
                    </table>
                    <label class="pref-line"><span>Prahy čerpání</span>
                        <input type="text" class="acc notify-thresholds" name="n_thresholds" inputmode="numeric" value="${esc(n.thresholds.join(", "))}" aria-label="Prahy čerpání v procentech, oddělené čárkou"> %
                        <small class="muted">upozorní, když čerpání položky nebo zdroje překročí některý práh (např. 80, 100)</small>
                    </label>
                </fieldset>
                <fieldset class="settings-group">
                    <legend>Push oznámení na tomto zařízení</legend>
                    <div id="pushArea">${pushAreaHtml()}</div>
                </fieldset>
                <fieldset class="settings-group">
                    <legend>Sledované rozpočty a kapitoly</legend>
                    <p class="muted small">Týká se změn a čerpání. Celý rozpočet se sleduje ve všech letech, jednotlivé kapitoly jen v roce${ui.year !== null ? ` ${esc(String(ui.year))}` : ""} (jiný rok vyberete nahoře v aplikaci).</p>
                    <label class="chip-check notify-all"><input type="checkbox" name="n_all"${all ? " checked" : ""}> <b>Všechny rozpočty, ke kterým mám přístup</b></label>
                    ${budgetRows || `<p class="muted small">V tomto roce nemáte žádný rozpočet.</p>`}
                </fieldset>
                <fieldset class="settings-group">
                    <legend>Kdy posílat e-maily</legend>
                    <div class="radio-row">
                        <label class="radio"><input type="radio" name="n_mode" value="instant"${digest ? "" : " checked"}>
                            <span><b>Ihned po změně</b><small>Změny během ${esc(String(appSettings().notifyBatchMinutes))} minut přijdou v jednom e-mailu.</small></span></label>
                        <label class="radio"><input type="radio" name="n_mode" value="digest"${digest ? " checked" : ""}>
                            <span><b>Souhrn</b><small>Jeden e-mail se vším od minulého souhrnu.</small></span></label>
                    </div>
                    <div class="pref-line pref-indent">
                        <span>v</span> <input type="time" class="acc" name="n_time" value="${esc(n.email.time)}" step="300" aria-label="Čas souhrnu"${digest ? "" : " disabled"}>
                        <span class="pref-chips notify-days">${M.NOTIFY_DAYS.map((d, i) => `<label class="chip-check"><input type="checkbox" name="n_day" value="${i + 1}"${n.email.days.indexOf(i + 1) >= 0 ? " checked" : ""}${digest ? "" : " disabled"}> ${d}</label>`).join("")}</span>
                    </div>
                    <div class="settings-actions">
                        <button type="button" class="btn btn-ghost" data-action="notify-test" data-channel="email">Poslat zkušební e-mail</button>
                        <span class="muted small">přijde do minuty na ${esc(store.user.email)}</span>
                    </div>
                </fieldset>
                ${store.isAdmin() && store.notifyStatus ? `<fieldset class="settings-group">
                    <legend>Stav odesílání (vidí jen administrátor)</legend>
                    <div id="notifyStatusArea">${notifyStatusHtml()}</div>
                </fieldset>` : ""}
            </div>`;
    }

    // ------------------------------------------------------------ stav odesílání pro administrátora (migrace 041)

    let notifyStatusState = null;   // { data, error, at }
    let notifyStatusLoading = false;

    async function loadNotifyStatus() {
        if (notifyStatusLoading) return;
        notifyStatusLoading = true;
        let st;
        try {
            st = { data: await store.notifyStatus() };
        } catch (e) {
            st = { error: e.message };
        } finally {
            notifyStatusLoading = false;
        }
        notifyStatusState = Object.assign(st, { at: Date.now() });
        const el = $("notifyStatusArea");
        if (el) el.innerHTML = notifyStatusHtml();
    }

    /** Srozumitelná rada k chybě e-mailové služby nebo serverové funkce. */
    function notifyErrorHint(text) {
        const t = String(text || "");
        if (/\bIP\b|unrecogni[sz]ed ip|authori[sz]ed ip/i.test(t)) return "Brevo blokuje neznámé IP adresy. V Brevo otevřete Security → Authorised IPs a blokování vypněte (Deactivate blocking) – serverová funkce nemá stálou IP adresu.";
        if (/sender|odesílatel/i.test(t) && /HTTP 4/.test(t)) return "Odesílací adresa (EMAIL_FROM) není v Brevo ověřená: Senders, Domains &amp; Dedicated IPs → Senders.";
        if (/^HTTP 401/.test(t) || /key not found|invalid api key|unauthori[sz]ed/i.test(t)) return "E-mailová služba odmítla klíč. EMAIL_API_KEY musí být API klíč Brevo (začíná „xkeysib-“), ne SMTP klíč („xsmtpsib-“). Po změně secrets funkci notify-send znovu nasaďte (Deploy).";
        if (/^HTTP 403/.test(t)) return "E-mailová služba odesílání nepovolila – zkontrolujte v Brevo, že je účet aktivovaný (údaje o organizaci) a odesílatel ověřený.";
        if (/^HTTP 429/.test(t)) return "Dosažen limit e-mailové služby, zbytek odejde později.";
        return "";
    }

    function notifyStatusHtml() {
        if (!notifyStatusState || Date.now() - notifyStatusState.at > 30000) {
            setTimeout(loadNotifyStatus, 0);
            if (!notifyStatusState) return `<p class="muted small">Zjišťuji stav…</p>`;
        }
        const st = notifyStatusState;
        if (st.error) return `<p class="form-error">Stav se nepodařilo zjistit: ${esc(st.error)}</p>`;
        const d = st.data;
        if (!d) return `<p class="muted small">Stav odesílání bude k dispozici po aktualizaci databáze.</p>`;
        const lines = [];
        lines.push(d.registered
            ? `<li>Serverová funkce <b>notify-send</b> je zaregistrovaná.</li>`
            : `<li class="form-error">Serverová funkce není zaregistrovaná – obnovte stránku (aplikace ji zaregistruje po přihlášení administrátora).</li>`);
        lines.push(`<li>Naposledy odeslaný e-mail: <b>${d.last_email ? esc(fmtTime(d.last_email)) : "zatím žádný"}</b>${d.last_push ? ` · push: ${esc(fmtTime(d.last_push))}` : ""}</li>`);
        if (d.sent_month !== undefined) {
            lines.push(`<li>Odesláno e-mailů: dnes <b>${esc(String(d.sent_today))}</b> z 300 · tento měsíc <b>${esc(String(d.sent_month))}</b>`
                + ` <span class="muted small">(Brevo zdarma má limit 300 e-mailů denně, den začíná v 1:00 našeho času, v létě ve 2:00; e-maily s obnovou hesla se sem nepočítají)</span></li>`);
        }
        lines.push(`<li>Čeká na odeslání: ${d.pending_email} e-mail${d.pending_email === 1 ? "" : d.pending_email >= 2 && d.pending_email <= 4 ? "y" : "ů"}${d.pending_push ? `, ${d.pending_push} push` : ""}</li>`);
        const h = d.http;
        if (h) {
            const bad = h.error || (h.status && h.status >= 300);
            const body = String(h.body || "");
            const hint = h.status === 404 ? "Funkce notify-send v Supabase neexistuje – nasaďte ji (docs/NASAZENI.md, krok 5b)."
                : h.status === 401 && /jwt|authorization/i.test(body) ? "U funkce notify-send vypněte Verify JWT (Edge Functions → notify-send → Details)."
                : /nenastaveno/.test(body) ? "Ve funkci chybí secrets EMAIL_API_KEY a EMAIL_FROM (Edge Functions → Secrets), pak funkci znovu nasaďte."
                : "";
            lines.push(`<li${bad || hint ? ` class="form-error"` : ""}>Poslední odpověď funkce (${esc(fmtTime(h.at))}): ${h.error ? esc(h.error) : "HTTP " + esc(String(h.status))} <code class="small">${esc(body.slice(0, 200))}</code>${hint ? `<br><b>${hint}</b>` : ""}</li>`);
        }
        let errors = "";
        if (d.errors && d.errors.length) {
            errors = `<p class="settings-line"><b>Poslední chyby</b></p><ul class="notify-status">${d.errors.map(e => {
                const hint = notifyErrorHint(e.error);
                return `<li><span class="muted small">${esc(fmtTime(e.at))} · ${e.channel === "push" ? "push" : "e-mail"}${e.final ? " · vzdáno" : " · zkusí se znovu"}</span><br><code class="small">${esc(e.error)}</code>${hint ? `<br><b>${hint}</b>` : ""}</li>`;
            }).join("")}</ul>`;
        }
        const integrity = d.integrity && store.integrityRun ? integrityHtml(d.integrity) : "";
        const clear = ((d.errors && d.errors.length) || d.failed) && d.sent_month !== undefined
            ? `<button type="button" class="btn btn-ghost" data-action="notify-clear-errors" title="Skryje chyby a zahodí zprávy, které se nepodařilo odeslat">Vymazat chyby a neodeslané</button>` : "";
        const retry = d.failed ? `<button type="button" class="btn btn-ghost" data-action="notify-retry">Znovu poslat neodeslané (${d.failed})</button>` : "";
        return `<ul class="notify-status">${lines.join("")}</ul>${errors}
            <div class="settings-actions">${retry}${clear}<button type="button" class="btn btn-ghost" data-action="notify-status-refresh">Obnovit stav</button></div>${integrity}`;
    }

    let integrityRunning = false;

    /** Noční kontrola konzistence dat (migrace 054): poslední běh a nálezy. */
    function integrityHtml(k) {
        const when = k.at ? `poslední ${esc(fmtTime(k.at))}${k.manual ? " (ručně)" : ""}` : "zatím neproběhla";
        const nightly = k.at && k.manual && k.last_nightly ? `, noční ${esc(fmtTime(k.last_nightly))}` : "";
        const head = `<p class="settings-line integrity-head"><b>Kontrola dat</b> <span class="muted small">každou noc ověří součty kapitol, alokaci proti zdrojům, čerpání po zdrojích a návaznost položek a kapitol · ${when}${nightly}</span></p>`;
        let body;
        if (!k.at) body = `<p class="muted small">Poprvé proběhne v noci, nebo ji spusťte tlačítkem.</p>`;
        else if (!k.count) body = `<p class="integrity-ok">Bez nálezů – data jsou v pořádku.</p>`;
        else {
            const list = (k.findings || []).map(f => {
                const where = f.budget ? `${esc(f.budget)}${f.year ? " " + esc(String(f.year)) : ""}` : "Neznámý rozpočet";
                return `<li><span class="muted small">${where}</span><br>${esc(f.text)}</li>`;
            }).join("");
            const rest = k.count - (k.findings || []).length;
            body = `<p class="form-error">${k.count === 1 ? "1 nález" : k.count <= 4 ? `${k.count} nálezy` : `${k.count} nálezů`}:</p>
                <ul class="notify-status integrity-list">${list}${rest > 0 ? `<li class="muted small">… a dalších ${rest}</li>` : ""}</ul>`;
        }
        return `${head}${body}<div class="settings-actions"><button type="button" class="btn btn-ghost" data-action="integrity-run"${integrityRunning ? " disabled" : ""}>${integrityRunning ? "Kontroluji…" : "Zkontrolovat data teď"}</button></div>`;
    }

    // ------------------------------------------------------------ push oznámení na tomto zařízení (migrace 039)

    let pushState = null;   // { status, devices, at }
    let pushLoading = false;
    const pushSupported = () => "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
    const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const isStandalone = () => (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) || navigator.standalone === true;

    /** Popis zařízení pro seznam odběrů (prohlížeč a systém). */
    function deviceLabel() {
        const ua = navigator.userAgent;
        const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) || isIos() ? "iPad" : /Android/.test(ua) ? "Android"
            : /Windows/.test(ua) ? "Windows" : /Mac OS X/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : "";
        const br = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "prohlížeč";
        return br + (os ? " – " + os : "");
    }

    function urlB64ToBytes(text) {
        const s = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4));
        return Uint8Array.from(s, c => c.charCodeAt(0));
    }

    /** Registrace service workeru (bez ní push nejde); null, když není do 5 s k dispozici. */
    function swReady() {
        return Promise.race([navigator.serviceWorker.ready, new Promise(r => setTimeout(() => r(null), 5000))]);
    }

    async function loadPushState() {
        if (pushLoading) return;
        pushLoading = true;
        let st;
        try {
            if (!pushSupported()) st = { status: isIos() && !isStandalone() ? "ios" : "unsupported" };
            else {
                const key = await store.pushPublicKey();
                if (key === undefined) st = { status: "nomigration" };
                else if (Notification.permission === "denied") st = { status: "denied" };
                else {
                    const reg = await swReady();
                    const sub = reg ? await reg.pushManager.getSubscription() : null;
                    const s = await store.pushStatus(sub ? sub.endpoint : null);
                    st = { status: !reg ? "nosw" : !key ? "nokey" : sub && s.thisDevice ? "on" : "off", devices: s.devices };
                }
            }
        } catch (e) {
            st = { status: "error", error: e.message };
        } finally {
            pushLoading = false;
        }
        pushState = Object.assign(st, { at: Date.now() });
        const el = $("pushArea");
        if (el) el.innerHTML = pushAreaHtml();
    }

    function pushAreaHtml() {
        if (!pushState || Date.now() - pushState.at > 30000) {
            setTimeout(loadPushState, 0);
            if (!pushState) return `<p class="muted small">Zjišťuji stav…</p>`;
        }
        const st = pushState;
        const others = st.devices ? st.devices - (st.status === "on" ? 1 : 0) : 0;
        const more = others > 0 ? ` <span class="muted small">Push máte zapnutý i na ${others === 1 ? "dalším 1 zařízení" : `dalších ${others} zařízeních`}.</span>` : "";
        switch (st.status) {
            case "ios": return `<p class="muted small">Na iPhonu a iPadu fungují push oznámení jen v aplikaci přidané na plochu: v Safari klepněte na <b>Sdílet → Přidat na plochu</b>, otevřete aplikaci z plochy a tady push zapněte (iOS 16.4 a novější).</p>`;
            case "unsupported": return `<p class="muted small">Tento prohlížeč push oznámení nepodporuje.</p>`;
            case "nomigration": return `<p class="muted small">Push oznámení zatím nejsou v databázi připravená.</p>`;
            case "denied": return `<p class="muted small">Oznámení jsou pro tuto stránku v prohlížeči zakázaná. Povolte je v nastavení prohlížeče (ikona zámku vedle adresy → Oznámení) a stránku obnovte.</p>`;
            case "nosw": return `<p class="muted small">Push oznámení fungují jen v nasazené aplikaci (https).</p>`;
            case "nokey": return `<p class="muted small">Push oznámení se připravují – zkuste to znovu za pár minut.</p>`;
            case "error": return `<p class="form-error">Stav push oznámení se nepodařilo zjistit: ${esc(st.error || "")}</p>`;
            case "on": return `<p class="settings-line"><b>Zapnuto</b> na tomto zařízení.${more}</p>
                    <div class="settings-actions">
                        <button type="button" class="btn btn-ghost" data-action="notify-test" data-channel="push">Poslat zkušební push</button>
                        <button type="button" class="btn btn-ghost" data-action="push-off">Vypnout na tomto zařízení</button>
                    </div>`;
            default: return `<p class="muted small">Oznámení se ukážou v telefonu nebo počítači, i když aplikaci nemáte otevřenou. Co se hlásí, vyberete výše ve sloupci Push.${more}</p>
                    <div class="settings-actions"><button type="button" class="btn btn-primary" data-action="push-on">Zapnout na tomto zařízení</button></div>`;
        }
    }

    // Zapnutý push si zařízení pamatuje pro uživatele: po odhlášení nechodí (zařízení může použít někdo jiný),
    // po dalším přihlášení stejného uživatele se zase zapne.
    const pushWantedKey = () => "rozpocet-csmp:push:" + (store.user ? store.user.id : "");

    async function currentPushSub() {
        if (!pushSupported() || location.protocol !== "https:") return null;
        const reg = await swReady();
        return reg ? reg.pushManager.getSubscription() : null;
    }

    /** Při odhlášení: toto zařízení přestane dostávat push oznámení odhlášeného uživatele. */
    async function pushOnSignOut() {
        try {
            if (store.mode !== "remote" || !store.user || !localStorage.getItem(pushWantedKey())) return;
            const sub = await currentPushSub();
            if (sub) await store.pushUnsubscribe(sub.endpoint);
        } catch (e) { /* odhlášení nesmí selhat kvůli push */ }
    }

    /** Po přihlášení: uživatel měl push na tomto zařízení zapnutý → přihlásit odběr znovu. */
    async function pushOnSignIn() {
        try {
            pushState = null;
            if (store.mode !== "remote" || !store.user || !localStorage.getItem(pushWantedKey())) return;
            if (!pushSupported() || Notification.permission !== "granted") return;
            const sub = await currentPushSub();
            if (sub) await store.pushSubscribe(sub, deviceLabel());
        } catch (e) { /* nevadí, jde zapnout ručně v Nastavení */ }
    }

    async function enablePush() {
        try {
            const perm = await Notification.requestPermission();
            if (perm !== "granted") { toast("Bez povolení oznámení v prohlížeči push nepůjde."); await loadPushState(); return; }
            const reg = await swReady();
            if (!reg) throw new Error("Service worker není k dispozici.");
            const key = await store.pushPublicKey();
            if (!key) throw new Error("Push oznámení se teprve připravují, zkuste to za pár minut.");
            let sub = await reg.pushManager.getSubscription();
            const want = urlB64ToBytes(key);
            const same = sub && sub.options && sub.options.applicationServerKey
                && new Uint8Array(sub.options.applicationServerKey).join() === want.join();
            if (sub && !same) { await sub.unsubscribe(); sub = null; } // odběr s jiným klíčem (např. po obnově databáze)
            if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: want });
            await store.pushSubscribe(sub, deviceLabel());
            localStorage.setItem(pushWantedKey(), "1");
            toast("Push oznámení zapnuta na tomto zařízení");
        } catch (e) {
            toast("Push oznámení se nepodařilo zapnout: " + e.message);
        }
        pushState = null;
        await loadPushState();
    }

    async function disablePush() {
        try {
            const reg = await swReady();
            const sub = reg ? await reg.pushManager.getSubscription() : null;
            if (sub) {
                await store.pushUnsubscribe(sub.endpoint);
                await sub.unsubscribe();
            }
            localStorage.removeItem(pushWantedKey());
            toast("Push oznámení na tomto zařízení vypnuta");
        } catch (e) {
            toast("Nepodařilo se vypnout: " + e.message);
        }
        pushState = null;
        await loadPushState();
    }

    let notifySaveTimer = null;

    /** Změna v nastavení upozornění: uloží se k účtu (s krátkým zpožděním, ať se nevolá při každém kliknutí). */
    function onNotifyChange(t) {
        const n = notifySettings();
        const name = t.name;
        const toggle = (list, v, on) => { const i = list.indexOf(v); if (on && i < 0) list.push(v); if (!on && i >= 0) list.splice(i, 1); };
        let rerender = false;
        if (name === "n_event") {
            const [key, ch] = t.value.split(":");
            const list = n.events[key] || (n.events[key] = []);
            toggle(list, ch, t.checked);
        } else if (name === "n_thresholds") {
            n.thresholds = M.parseThresholds(t.value);
            t.value = n.thresholds.join(", ");
        } else if (name === "n_all") { n.follow.all = t.checked; rerender = true; }
        else if (name === "n_budget") {
            toggle(n.follow.budgets, t.value, t.checked);
            const b = currentYear() && currentYear().budgets.find(x => x.code === t.value);
            // celý rozpočet zahrnuje jeho kapitoly v tomto roce
            if (b && t.checked) b.expense.concat(b.income).forEach(r => toggle(n.follow.chapters, r.id, false));
            rerender = true;
        } else if (name === "n_chapter") toggle(n.follow.chapters, t.value, t.checked);
        else if (name === "n_mode") { n.email.mode = t.value === "digest" ? "digest" : "instant"; rerender = true; }
        else if (name === "n_time") n.email.time = t.value;
        else if (name === "n_day") toggle(n.email.days, Number(t.value), t.checked);
        else return;
        store.user.notify = M.normalizeNotify(n);
        if (rerender) {
            renderSettings();
            const el = $("settingsView").querySelector(`input[name="${name}"]${name === "n_all" ? "" : `[value="${t.value}"]`}`);
            if (el) el.focus();
        }
        clearTimeout(notifySaveTimer);
        const value = JSON.parse(JSON.stringify(store.user.notify));
        notifySaveTimer = setTimeout(() => store.saveNotify(value)
            .catch(e => toast("Nastavení upozornění se nepodařilo uložit: " + e.message)), 400);
    }

    const HIDDEN_LABEL = { allocated: "Alokováno", spent: "Vyčerpáno", remaining: "Zbývá", note: "Poznámka" };

    /** Nastavení → Zobrazení: start, rozbalení, hustota, vlastní skryté sloupce. */
    function renderPersonalSettings() {
        const p = prefs;
        const y = currentYear();
        const budgets = y ? y.budgets : [];
        const fixed = p.start === "fixed";
        const years = state().years.map(x => x.year);
        const yearOpts = [["current", "Aktuální rok (" + new Date().getFullYear() + ")"]].concat(years.slice().reverse().map(v => [v, String(v)]));
        if (typeof p.startYear === "number" && years.indexOf(p.startYear) < 0) yearOpts.push([p.startYear, String(p.startYear)]);
        const startYear = p.startYear === null ? "current" : p.startYear;
        const codes = budgets.map(b => [b.code, b.name]);
        if (p.startBudget && !codes.some(c => c[0] === p.startBudget)) codes.push([p.startBudget, "(rozpočet z jiného roku)"]);
        const startBudget = p.startBudget || (codes[0] && codes[0][0]) || "";
        const radio = (name, value, label, hint) => `
                    <label class="radio">
                        <input type="radio" name="${name}" value="${value}"${p[name.slice(2)] === value ? " checked" : ""}>
                        <span><b>${esc(label)}</b>${hint ? `<small>${hint}</small>` : ""}</span>
                    </label>`;
        // skryté sloupce: rozpočet vybraného roku zvolený v nastavení (výchozí aktuální)
        if (!budgets.some(b => b.code === prefsBudget)) prefsBudget = ui.budget;
        const hb = budgets.find(b => b.code === prefsBudget) || null;
        let hiddenHtml = `<p class="muted small">V tomto roce nemáte žádný rozpočet.</p>`;
        if (hb) {
            const own = new Set(p.hidden[ui.year + ":" + hb.code] || []);
            const names = [];
            ["expense", "income"].forEach(k => hb[k].forEach(root => visibleColumns(root, store.chapterRights(hb, root.id))
                .forEach(c => { if (names.indexOf(c.name) < 0) names.push(c.name); })));
            own.forEach(k => { if (k.indexOf("col:") === 0 && names.indexOf(k.slice(4)) < 0) names.push(k.slice(4)); });
            const keys = M.PREF_HIDDEN_KEYS.map(k => [k, HIDDEN_LABEL[k]]).concat(names.map(n => ["col:" + n, n]));
            hiddenHtml = `
                    ${budgets.length > 1 ? `<label class="pref-line"><span>Rozpočet ${esc(String(ui.year))}</span> <select class="acc" name="p_hiddenBudget">${budgets.map(b => `<option value="${esc(b.code)}"${b.code === hb.code ? " selected" : ""}>${esc(b.name)}</option>`).join("")}</select></label>` : ""}
                    <div class="pref-chips">${keys.map(([k, l]) => `<label class="chip-check"><input type="checkbox" name="p_hidden" value="${esc(k)}"${own.has(k) ? " checked" : ""}> ${esc(l)}</label>`).join("")}</div>`;
        }
        return `
            <div class="card settings-card">
                <fieldset class="settings-group">
                    <legend>Po přihlášení otevřít</legend>
                    ${radio("p_start", "overview", "Přehled aktuálního roku", "Souhrn všech rozpočtů roku " + new Date().getFullYear() + "; dokud není založený, nejnovějšího roku.")}
                    ${radio("p_start", "last", "Naposledy otevřený rok a rozpočet")}
                    ${radio("p_start", "fixed", "Vždy tento rok a rozpočet")}
                    <div class="pref-line pref-indent">
                        <select class="acc" name="p_startYear" aria-label="Rok po přihlášení"${fixed ? "" : " disabled"}>${yearOpts.map(([v, l]) => `<option value="${v}"${String(v) === String(startYear) ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>
                        <select class="acc" name="p_startBudget" aria-label="Rozpočet po přihlášení"${fixed && codes.length ? "" : " disabled"}>${codes.map(([v, l]) => `<option value="${esc(v)}"${v === startBudget ? " selected" : ""}>${esc(l)}</option>`).join("")}</select>
                    </div>
                </fieldset>
            </div>
            <div class="card settings-card">
                <fieldset class="settings-group">
                    <legend>Výchozí rozbalení kapitol</legend>
                    ${radio("p_expand", "last", "Pamatovat si z minula", "Kapitoly zůstanou sbalené tak, jak jste je v rozpočtu nechali naposledy.")}
                    ${radio("p_expand", "all", "Vše rozbalené")}
                    ${radio("p_expand", "main", "Jen hlavní kapitoly", "Podkapitoly a položky se ukážou po rozbalení.")}
                </fieldset>
            </div>
            <div class="card settings-card">
                <fieldset class="settings-group">
                    <legend>Zobrazení položek</legend>
                    <div class="radio-row">
                        ${radio("p_density", "normal", "Velké")}
                        ${radio("p_density", "compact", "Normální")}
                        ${radio("p_density", "dense", "Kompaktní")}
                    </div>
                </fieldset>
            </div>
            <div class="card settings-card">
                <fieldset class="settings-group">
                    <legend>Moje skryté sloupce</legend>
                    <p class="muted small">Zaškrtnuté sloupce v tabulce rozpočtu neuvidíte. Platí pro rozpočet ve vybraném roce${ui.year !== null ? ` (${esc(String(ui.year))})` : ""}, jiný rok vyberete nahoře v aplikaci. Na oprávnění to nemá vliv.</p>
                    ${hiddenHtml}
                </fieldset>
            </div>`;
    }

    /** Změna v Osobním nastavení. */
    function onPersonalChange(t) {
        const name = t.name;
        if (name === "p_start") {
            prefs.start = t.value === "fixed" || t.value === "last" ? t.value : "overview";
            if (prefs.start === "fixed" && prefs.startYear === null) prefs.startYear = "current";
            if (prefs.start === "fixed" && !prefs.startBudget) prefs.startBudget = ui.budget || null;
        } else if (name === "p_startYear") prefs.startYear = t.value === "current" ? "current" : Number(t.value);
        else if (name === "p_startBudget") prefs.startBudget = t.value || null;
        else if (name === "p_expand") { prefs.expand = t.value; prefs.collapsed = {}; sessionCollapsed = {}; }
        else if (name === "p_density") { prefs.density = M.normalizePrefs({ density: t.value }).density; applyDensity(); }
        else if (name === "p_hiddenBudget") { prefsBudget = t.value; renderSettings(); return; }
        else if (name === "p_hidden") {
            const code = prefsBudget || ui.budget;
            if (!code || ui.year === null) return;
            const key = ui.year + ":" + code;
            const own = new Set(prefs.hidden[key] || []);
            if (t.checked) own.add(t.value); else own.delete(t.value);
            if (own.size) prefs.hidden[key] = Array.from(own); else delete prefs.hidden[key];
        } else return;
        prefs = M.normalizePrefs(prefs);
        savePrefs();
        if (name === "p_start") {
            renderSettings();
            const el = $("settingsView").querySelector(`input[name="p_start"][value="${prefs.start}"]`);
            if (el) el.focus();
        }
    }

    // ------------------------------------------------------------ administrace (jen administrátor)

    const ACCESS_OPTIONS = [["", "nic"], ["read", "čtení"], ["edit", "úpravy"], ["manage", "správce rozpočtu"]];
    const ACCESS_RANK = { read: 1, edit: 2, manage: 3 };
    const ACCESS_LABEL = { read: "čtení", edit: "úpravy", manage: "správce rozpočtu" };
    const RIGHT_COLUMNS = [
        ["allocated", "Alokováno", "Měnit alokované částky"],
        ["extra", "Hodnoty sloupců", "Měnit hodnoty volitelných sloupců"],
        ["note", "Poznámka", "Měnit poznámku"],
        ["structure", "Položky a podkapitoly", "Přidávat, mazat, přejmenovávat a přesouvat položky a podkapitoly"],
        ["columns", "Spravovat sloupce", "Přidávat, mazat, upravovat a přehazovat volitelné sloupce kapitoly"],
        ["finalize", "Uzamykat položky a kapitoly", "Zamknout položku nebo kapitolu (nabídka ⋯ / podržení řádku) – pak je jen pro čtení i se vším pod ní"]
    ];
    const RIGHT_DEFAULTS = { allocated: true, extra: true, note: true, structure: true, columns: false, finalize: false };
    /** Výchozí podrobná práva (bez nastavení): správce rozpočtu smí vše, úpravy vše kromě sloupců a čerpání po zdrojích. */
    function rightDefaults(access) {
        return access === "manage" ? { allocated: true, extra: true, note: true, structure: true, columns: true, finalize: true, spending: "edit" }
            : Object.assign({ spending: "none" }, RIGHT_DEFAULTS);
    }
    /** Právo vybrané role k rozpočtu („všechny rozpočty“ od migrace 040 neexistují). */
    function roleAccessTo(roleId, code) {
        return permOf(roleId, code);
    }
    const SPENDING_OPTIONS = [["none", "nevidí"], ["view", "vidí"], ["edit", "mění"]];
    let adminSeq = 0;

    /** Načte role, práva a uživatele a vykreslí záložku Administrace. */
    async function renderAdmin() {
        const view = $("adminView");
        if (!adminData) view.innerHTML = `<h2>Administrace</h2><p class="muted">Načítám…</p>`;
        const seq = ++adminSeq;
        try {
            const data = await store.loadAdmin();
            if (seq !== adminSeq || ui.view !== "admin") return;
            adminData = data;
            drawAdmin();
        } catch (e) {
            if (seq !== adminSeq) return;
            view.innerHTML = `<h2>Administrace</h2><p class="form-error">${esc(e.message)}</p>`;
        }
    }

    function permOf(roleId, code) {
        const p = adminData.permissions.find(x => x.role_id === roleId && x.budget_code === code);
        return p ? p.access : "";
    }

    /** Osobní přístup uživatele k rozpočtu (zakladatel, migrace 040). */
    function userAccessOf(userId, code) {
        const p = (adminData.userAccess || []).find(x => x.user_id === userId && x.budget_code === code);
        return p ? p.access : "";
    }

    function rolesOfUser(userId) {
        const ids = adminData.userRoles.filter(x => x.user_id === userId).map(x => x.role_id);
        return adminData.roles.filter(r => ids.includes(r.id));
    }

    /** Výsledný přístup uživatele: "admin" nebo { kód: "read" | "edit" | "manage" } (platí nejvyšší právo z rolí). */
    function effectiveAccess(userId) {
        const roles = rolesOfUser(userId);
        if (roles.some(r => r.is_admin)) return "admin";
        const out = {};
        adminData.budgetCodes.forEach(b => {
            let best = "";
            roles.map(r => permOf(r.id, b.code)).concat(userAccessOf(userId, b.code)).forEach(a => {
                if (a && (!best || ACCESS_RANK[a] > ACCESS_RANK[best])) best = a;
            });
            if (best) out[b.code] = best;
        });
        return out;
    }

    function accessSelect(roleId, code, label) {
        const v = permOf(roleId, code);
        return `<select class="acc acc-${v || "none"}" data-perm-role="${esc(roleId)}" data-perm-code="${esc(code)}" aria-label="${esc(label)}">
            ${ACCESS_OPTIONS.map(([val, l]) => `<option value="${val}"${v === val ? " selected" : ""}>${l}</option>`).join("")}</select>`;
    }

    /** Hromadné nastavení role pro všechny dnešní rozpočty; ukazuje společnou hodnotu, jinak „různé“. */
    function accessAllSelect(roleId, codes, label) {
        const vals = [...new Set(codes.map(c => permOf(roleId, c)))];
        const v = vals.length === 1 ? vals[0] : null;
        return `<select class="acc acc-${v === null ? "mixed" : v || "none"}" data-perm-all="${esc(roleId)}" aria-label="${esc(label)}" title="Nastaví právo role ke všem dnešním rozpočtům najednou; nové rozpočty se tím nepřidávají">
            ${v === null ? `<option value="" selected disabled hidden>různé</option>` : ""}
            ${ACCESS_OPTIONS.map(([val, l]) => `<option value="${val}"${v === val ? " selected" : ""}>${l}</option>`).join("")}</select>`;
    }

    function userAccessSelect(userId, code, label) {
        const v = userAccessOf(userId, code);
        return `<select class="acc acc-${v || "none"}" data-uacc-user="${esc(userId)}" data-uacc-code="${esc(code)}" aria-label="${esc(label)}">
            ${ACCESS_OPTIONS.map(([val, l]) => `<option value="${val}"${v === val ? " selected" : ""}>${l}</option>`).join("")}</select>`;
    }

    const ADMIN_TABS = [
        { id: "users", label: "Uživatelé", icon: "users" },
        { id: "permissions", label: "Oprávnění", icon: "shield" },
        { id: "roles", label: "Role", icon: "tag" },
        { id: "app", label: "Nastavení", icon: "sliders" }
    ];

    const userLabel = u => u.display_name || u.email;

    function drawAdmin() {
        if (!ADMIN_TABS.some(t => t.id === ui.adminTab)) ui.adminTab = ADMIN_TABS[0].id;
        const tabs = `<div class="admin-tabs" role="tablist" aria-label="Části administrace">${ADMIN_TABS.map(t =>
            `<button type="button" role="tab" class="admin-tab${t.id === ui.adminTab ? " active" : ""}" aria-selected="${t.id === ui.adminTab}" data-action="admin-tab" data-id="${t.id}">${lineIcon(t.icon)}<span>${esc(t.label)}</span></button>`).join("")}</div>`;
        const body = ui.adminTab === "permissions" ? drawAdminPermissions() : ui.adminTab === "roles" ? drawAdminRoles()
            : ui.adminTab === "app" ? drawAdminApp() : drawAdminUsers();
        $("adminView").innerHTML = `
            <h2>Administrace</h2>
            ${tabs}
            <div class="admin-panel" role="tabpanel">${body}</div>`;
    }

    function plural(n) { return n === 1 ? "1 uživatel" : n >= 2 && n <= 4 ? n + " uživatelé" : n + " uživatelů"; }

    /** Záložka Uživatelé: založení účtu, role, stav účtu (dočasné heslo, zablokování). */
    function drawAdminUsers() {
        const d = adminData;
        const managed = d.users.length && "blocked_at" in d.users[0]; // migrace 017 je spuštěná
        const effText = u => {
            const e = effectiveAccess(u.user_id);
            if (e === "admin") return `<span class="chip chip-admin">vše (administrátor)</span>`;
            const keys = Object.keys(e);
            if (!keys.length) return `<span class="muted">nic</span>`;
            const nameOf = k => (d.budgetCodes.find(b => b.code === k) || {}).name || "smazaný rozpočet";
            return keys.map(k => `<span class="chip acc-${e[k]}"><b>${esc(nameOf(k))}</b> ${ACCESS_LABEL[e[k]] || e[k]}</span>`).join(" ");
        };
        const status = u => {
            if (!managed) return "";
            if (u.blocked_at) return `<span class="chip chip-blocked" title="Zablokován ${esc(fmtTime(u.blocked_at))}">zablokován</span>`;
            const out = [];
            if (u.must_change_password) out.push(`<span class="chip chip-temp" title="Uživatel se ještě nepřihlásil a nezměnil dočasné heslo">dočasné heslo</span>`);
            out.push(`<span class="muted small">${u.last_sign_in_at ? "přihlášen " + esc(fmtTime(u.last_sign_in_at)) : "zatím nepřihlášen"}</span>`);
            return out.join(" ");
        };
        const roleChecks = d.roles.map(r => `<label class="chip-check"><input type="checkbox" name="role" value="${esc(r.id)}"> ${esc(r.name)}</label>`).join("");
        const sorted = d.users.slice().sort((x, y) => (x.blocked_at ? 1 : 0) - (y.blocked_at ? 1 : 0) || x.email.localeCompare(y.email));
        return `
            ${managed ? `
            <div class="card admin-card">
                <h3>Nový uživatel</h3>
                <p class="muted small">Účet se založí hned, bez potvrzovacího e-mailu. Uživateli předejte e-mail a dočasné heslo (nebo mu je po založení odešlete e-mailem); po prvním přihlášení si zvolí vlastní.</p>
                <form id="userAddForm" class="user-add" autocomplete="off">
                    <label class="field"><span>E-mail</span><input type="email" name="email" required maxlength="200" autocomplete="off" placeholder="jmeno@example.cz"></label>
                    <label class="field"><span>Jméno (nepovinné)</span><input type="text" name="name" maxlength="100" autocomplete="off"></label>
                    <label class="field"><span>Dočasné heslo</span><span class="pw-row"><input type="text" name="password" required minlength="8" maxlength="72" autocomplete="off" spellcheck="false" value="${esc(tempPassword())}"><button type="button" class="btn btn-ghost btn-sm" data-action="gen-password" title="Vygenerovat jiné heslo">Jiné</button></span></label>
                    <fieldset class="role-pick"><legend>Role</legend><div class="role-checks">${roleChecks}</div></fieldset>
                    <div class="user-add-actions"><button type="submit" class="btn btn-primary">+ Založit účet</button></div>
                </form>
            </div>` : `
            <div class="card admin-card">
                <h3>Nový uživatel</h3>
                <p class="muted small">Zakládání účtů v aplikaci potřebuje migraci <code>017_sprava_uzivatelu.sql</code> a serverovou funkci <code>admin-users</code> (docs/NASAZENI.md, krok 5a). Do té doby se účty zakládají v Supabase (Authentication → Users → Add user, s Auto Confirm User).</p>
            </div>`}

            <div class="card admin-card">
                <h3>Uživatelé a jejich role</h3>
                <div class="table-scroll">
                <table class="matrix users">
                    <thead><tr><th scope="col">Uživatel</th><th scope="col">Zobrazované jméno</th>${managed ? `<th scope="col">Stav</th>` : ""}${d.roles.map(r => `<th scope="col">${esc(r.name)}</th>`).join("")}<th scope="col">Výsledný přístup</th>${managed ? `<th scope="col" aria-label="Akce"></th>` : ""}</tr></thead>
                    <tbody>
                    ${sorted.map(u => {
                        const mine = rolesOfUser(u.user_id).map(r => r.id);
                        return `<tr${u.blocked_at ? ` class="is-blocked"` : ""}><th scope="row" class="user-cell" title="${esc(u.email)}">${esc(u.email)}${u.user_id === store.user.id ? ` <span class="muted">(vy)</span>` : ""}</th>
                        <td><input type="text" class="user-name" value="${esc(u.display_name || "")}" maxlength="100" placeholder="doplnit jméno" data-user-name="${esc(u.user_id)}" aria-label="Zobrazované jméno: ${esc(u.email)}"></td>
                        ${managed ? `<td class="user-status">${status(u)}</td>` : ""}
                        ${d.roles.map(r => `<td class="center"><input type="checkbox" class="big-check" data-user-role="${esc(u.user_id)}" value="${esc(r.id)}"${mine.includes(r.id) ? " checked" : ""} aria-label="${esc(u.email)}: ${esc(r.name)}"></td>`).join("")}
                        <td class="eff">${u.blocked_at ? `<span class="muted">nic (zablokován)</span>` : effText(u)}</td>
                        ${managed ? `<td><button type="button" class="icon-btn" data-action="user-menu" data-id="${esc(u.user_id)}" aria-label="Akce uživatele ${esc(u.email)}" title="Dočasné heslo, e-mail, zablokování, smazání">⋯</button></td>` : ""}</tr>`;
                    }).join("")}
                    </tbody>
                </table>
                </div>
            </div>`;
    }

    /** Záložka Oprávnění: práva rolí k rozpočtům a podrobná práva v kapitolách. */
    function drawAdminPermissions() {
        const d = adminData;
        const codes = d.budgetCodes;
        const liveCodes = codes.filter(b => b.name).map(b => b.code); // jen existující rozpočty
        const personalIds = new Set((d.userAccess || []).map(x => x.user_id));
        const personal = d.users.filter(u => personalIds.has(u.user_id));
        return `
            <div class="card admin-card">
                <h3>Práva rolí k rozpočtům</h3>
                <p class="muted small"><b>nic</b> = rozpočet nevidí · <b>čtení</b> = vidí, nic nemění · <b>úpravy</b> = mění výdajové kapitoly podle podrobných práv níže (bez nastavení: položky, podkapitoly, naplánováno, poznámky a hodnoty sloupců) · <b>správce rozpočtu</b> = smí v rozpočtu vše, i rozpočet přejmenovat, přesunout, duplikovat a smazat (i založit nový rozpočet nebo rok).
                Kapitoly zdrojů, čerpáno, hlavní kapitoly a pořadí částek mění jen správce rozpočtu a administrátor (čerpání po zdrojích i role s tímto podrobným právem).
                Práva platí pro rozpočet ve všech letech (i po založení dalšího roku kopií).
                <b>Nový rozpočet</b> (i kopie pod novým názvem) vidí jen ten, kdo ho založil, a administrátor; ostatním rolím přístup přidejte tady. Sloupec <b>Všechny</b> nastaví roli všechny dnešní rozpočty najednou, rozpočty založené později se tím nepřidávají.</p>
                <div class="table-scroll">
                <table class="matrix">
                    <thead><tr><th scope="col">Role</th><th scope="col" title="Všechny rozpočty">Všechny</th>${codes.map(b => `<th scope="col" class="budget-head">${b.name ? esc(b.name) : `<span class="muted" title="Rozpočet už v žádném roce neexistuje, zůstala jen práva">smazaný</span>`}</th>`).join("")}</tr></thead>
                    <tbody>
                    ${d.roles.map(r => `<tr><th scope="row">${esc(r.name)}</th>${r.is_admin
                        ? `<td colspan="${codes.length + 1}" class="muted">plný přístup ke všemu</td>`
                        : `<td>${accessAllSelect(r.id, liveCodes, r.name + ": všechny dnešní rozpočty")}</td>` + codes.map(b => accessCell(r, b.code, b.name || "smazaný rozpočet")).join("")}</tr>`).join("")}
                    ${personal.length ? `<tr class="matrix-group"><th scope="rowgroup" colspan="${codes.length + 2}">Osobní přístupy <span class="muted small">(kdo rozpočet založil; nastavením „nic“ přístup odeberete)</span></th></tr>`
                        + personal.map(u => `<tr><th scope="row" class="user-cell" title="${esc(u.email)}">${esc(userLabel(u))}</th><td></td>${codes.map(b =>
                            `<td>${userAccessSelect(u.user_id, b.code, userLabel(u) + ": " + (b.name || "smazaný rozpočet"))}</td>`).join("")}</tr>`).join("") : ""}
                    </tbody>
                </table>
                </div>
                ${codes.length ? "" : `<p class="muted small">Zatím nejsou založené žádné rozpočty.</p>`}
            </div>

            ${drawChapterRights()}`;

        function accessCell(r, code, label) {
            return `<td>${accessSelect(r.id, code, r.name + ": " + label)}</td>`;
        }
    }

    /** Záložka Role: názvy rolí, přidání a smazání. */
    function drawAdminRoles() {
        const d = adminData;
        const userCount = id => d.userRoles.filter(x => x.role_id === id).length;
        return `
            <div class="card admin-card">
                <h3>Role</h3>
                <p class="muted small">Plný přístup má jen role administrátora, ostatním rolím se práva nastavují na záložce Oprávnění. Název změníte přepsáním.</p>
                <ul class="role-rows">
                ${d.roles.map(r => `
                    <li class="role-row">
                        <input type="text" class="role-name" value="${esc(r.name)}" maxlength="60" data-role-name="${esc(r.id)}" aria-label="Název role ${esc(r.name)}">
                        ${r.is_admin ? `<span class="chip chip-admin" title="Administrátor vidí a upravuje vše, včetně této záložky">plný přístup</span>` : ""}
                        <span class="muted small role-count">${plural(userCount(r.id))}</span>
                        ${r.is_admin ? "" : `<button type="button" class="icon-btn" data-action="delete-role" data-id="${esc(r.id)}" aria-label="Smazat roli ${esc(r.name)}" title="Smazat roli">✕</button>`}
                    </li>`).join("")}
                </ul>
                <form class="role-add" id="roleAddForm">
                    <input type="text" id="newRoleName" maxlength="60" placeholder="Nová role, např. Pokladník" aria-label="Název nové role" required>
                    <button type="submit" class="btn btn-primary">+ Přidat roli</button>
                </form>
            </div>`;
    }

    /** Náhodné dočasné heslo (12 znaků bez snadno zaměnitelných, vždy písmena i číslice). */
    function tempPassword() {
        const lower = "abcdefghijkmnpqrstuvwxyz", upper = "ABCDEFGHJKLMNPQRSTUVWXYZ", digits = "23456789";
        const all = lower + upper + digits;
        const rnd = new Uint32Array(12);
        (window.crypto || window.msCrypto).getRandomValues(rnd);
        const chars = [...rnd].map((n, i) => (i === 0 ? lower : i === 1 ? upper : i === 2 ? digits : all)[n % (i === 0 ? lower.length : i === 1 ? upper.length : i === 2 ? digits.length : all.length)]);
        for (let i = chars.length - 1; i > 0; i--) { const j = rnd[i] % (i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
        return chars.join("");
    }

    /** Ukáže přihlašovací údaje k předání uživateli (s tlačítky Kopírovat a Odeslat e-mailem).
     *  userId + kind ("new" = nový účet, "reset" = nové dočasné heslo) povolí odeslání údajů na e-mail uživatele. */
    function showCredentials(title, email, password, warning, userId, kind) {
        const canSend = !!(userId && typeof store.sendCredentials === "function");
        const text = `${M.appTitle(appSettings())}: ${location.origin}${location.pathname}\nE-mail: ${email}\nDočasné heslo: ${password}\nPo prvním přihlášení si zvolíte vlastní heslo.`;
        openDialog({
            title,
            body: (warning ? `<p class="form-error">${esc(warning)}</p>` : "")
                + `<p class="muted small">Předejte uživateli tyto údaje (heslo se už nikde dál nezobrazí):</p>
                <textarea class="cred-text" id="credText" rows="4" readonly>${esc(text)}</textarea>
                <p class="cred-actions"><button type="button" class="btn btn-ghost btn-sm" id="credCopy">Kopírovat</button>${canSend
                    ? ` <button type="button" class="btn btn-ghost btn-sm" id="credSend" title="Pošle tyto údaje na ${esc(email)}">Odeslat údaje e-mailem</button>` : ""}</p>
                <p class="muted small" id="credSent" hidden></p>`,
            actions: [{ label: "Hotovo", value: "cancel", cls: "btn-primary" }]
        });
        const ta = $("credText");
        ta.focus(); ta.select();
        $("credCopy").addEventListener("click", () => {
            const done = () => toast("Zkopírováno");
            if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, () => { ta.select(); document.execCommand("copy"); done(); });
            else { ta.select(); document.execCommand("copy"); done(); }
        });
        const sendBtn = $("credSend");
        if (sendBtn) sendBtn.addEventListener("click", async () => {
            sendBtn.disabled = true;
            sendBtn.textContent = "Odesílám…";
            try {
                const to = await store.sendCredentials(userId, password, kind || "new");
                sendBtn.textContent = "Odesláno ✓";
                const note = $("credSent");
                if (note) { note.hidden = false; note.textContent = `Údaje odeslány na ${to || email}.`; }
                toast("Údaje odeslány e-mailem");
            } catch (e) {
                sendBtn.disabled = false;
                sendBtn.textContent = "Odeslat údaje e-mailem";
                toast(/Neznámá akce/.test(e.message)
                    ? "Odesílání údajů potřebuje novou verzi serverové funkce admin-users (docs/NASAZENI.md, krok 5a)."
                    : e.message);
            }
        });
    }

    async function createUser(form) {
        const v = new FormData(form);
        const email = String(v.get("email") || "").trim();
        const password = String(v.get("password") || "");
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { toast("Zadejte platný e-mail."); return; }
        if (password.length < 8) { toast("Dočasné heslo musí mít alespoň 8 znaků."); return; }
        setBusy(true);
        try {
            const res = await store.manageUser("create", { email, password, displayName: String(v.get("name") || "").trim(), roles: v.getAll("role") });
            showCredentials("Účet založen", email, password, res.warning, res.userId, "new");
        } catch (e) {
            toast(e.message);
            return;
        } finally {
            setBusy(false);
        }
        render();
    }

    async function userMenu(userId) {
        const u = adminData && adminData.users.find(x => x.user_id === userId);
        if (!u) return;
        const self = u.user_id === store.user.id;
        const entries = [
            { label: "Nastavit dočasné heslo…", value: "password", disabled: !!u.blocked_at },
            { label: "Změnit e-mail…", value: "email" },
            { sep: true },
            u.blocked_at ? { label: "Odblokovat", value: "unblock" } : { label: "Zablokovat…", value: "block", danger: true, disabled: self },
            { label: "Smazat uživatele…", value: "delete", danger: true, disabled: self }
        ];
        const choice = await actionSheet(userLabel(u), entries);
        if (choice === "password") {
            openDialog({
                title: "Nové dočasné heslo",
                body: `<p class="muted small">Pro <b>${esc(userLabel(u))}</b>. Dosavadní heslo přestane platit a uživatel si po přihlášení zvolí vlastní.</p>`
                    + field("password", "Dočasné heslo (alespoň 8 znaků)", tempPassword(), { required: true, autocomplete: "off" }),
                actions: [{ label: "Zrušit", value: "cancel" }, { label: "Nastavit heslo", value: "ok", cls: "btn-primary" }],
                onSubmit: async (_, form) => {
                    const password = String(new FormData(form).get("password") || "");
                    if (password.length < 8) throw new Error("Heslo musí mít alespoň 8 znaků.");
                    await store.manageUser("set-password", { userId: u.user_id, password });
                    setTimeout(() => { showCredentials("Dočasné heslo nastaveno", u.email, password, "", u.user_id, "reset"); render(); }, 0);
                }
            });
        } else if (choice === "block") {
            if (await confirmDialog("Zablokovat uživatele?", `<b>${esc(userLabel(u))}</b> se už nepřihlásí a okamžitě ztratí přístup ke všem rozpočtům. Účet, role i historie změn zůstanou; odblokovat ho můžete kdykoli.`, "Zablokovat", true)) {
                adminChange("Uživatel zablokován", () => store.manageUser("block", { userId: u.user_id }));
            }
        } else if (choice === "unblock") {
            adminChange("Uživatel odblokován", () => store.manageUser("unblock", { userId: u.user_id }));
        } else if (choice === "email") {
            openDialog({
                title: "Změnit e-mail",
                body: `<p class="muted small">Pro <b>${esc(userLabel(u))}</b>. Nový e-mail platí hned i pro přihlášení (nic se nepotvrzuje), heslo zůstává stejné. Dosavadní e-mail přestane fungovat.</p>`
                    + field("email", "Nový e-mail", u.email, { required: true, autocomplete: "off", type: "email" }),
                actions: [{ label: "Zrušit", value: "cancel" }, { label: "Změnit e-mail", value: "ok", cls: "btn-primary" }],
                onSubmit: async (_, form) => {
                    const email = String(new FormData(form).get("email") || "").trim().toLowerCase();
                    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error("Zadejte platný e-mail.");
                    if (email === String(u.email || "").toLowerCase()) return;
                    await store.manageUser("set-email", { userId: u.user_id, email });
                    setTimeout(() => { toast("E-mail změněn, přihlašuje se teď " + email); render(); }, 0);
                }
            });
        } else if (choice === "delete") {
            const ok = await confirmDialog("Smazat uživatele?",
                `Účet <b>${esc(userLabel(u))}</b> (${esc(u.email)}) se trvale smaže i s jeho rolemi a nastavením. Akci nelze vrátit.<br><br>`
                + `Historie změn zůstane a autor v ní bude dál uveden jménem. Pokud chcete jen zamezit přístupu, použijte raději Zablokovat.`,
                "Smazat uživatele", true);
            if (ok) adminChange("Uživatel smazán", () => store.manageUser("delete", { userId: u.user_id }));
        }
    }

    /** Karta podrobných práv role v hlavních kapitolách jednoho rozpočtu (aktuálně zvolený rok). */
    function drawChapterRights() {
        const d = adminData;
        const roles = d.roles.filter(r => !r.is_admin);
        const y = currentYear();
        const budgets = y ? y.budgets : [];
        if (!roles.length || !budgets.length) {
            return `<div class="card admin-card"><h3>Podrobná práva v kapitolách</h3><p class="muted small">Nejdřív založte roli a rozpočet.</p></div>`;
        }
        if (!roles.some(r => r.id === rightsSel.role)) rightsSel.role = roles[0].id;
        if (!budgets.some(b => b.code === rightsSel.budget)) rightsSel.budget = (currentBudget() || budgets[0]).code;
        const b = budgets.find(x => x.code === rightsSel.budget);
        const access = roleAccessTo(rightsSel.role, b.code);
        const defs = rightDefaults(access);
        const manager = access === "manage"; // správce smí i zdroje, takže má zaškrtávátka i u nich
        const note = manager ? "Role je v tomto rozpočtu správcem: bez nastavení smí vše (i zdroje, hlavní kapitoly a správu sloupců), nastavení níže ho omezí stejně jako ostatní."
            : access === "read" ? "Role má v tomto rozpočtu jen čtení: uplatní se jen skryté sloupce."
            : access === "edit" ? "Role má v tomto rozpočtu právo úprav: smí jen to, co je zaškrtnuté."
            : "Role k tomuto rozpočtu nemá přístup (nastavte ho výše).";
        const rowOf = ch => d.chapterRights.find(x => x.role_id === rightsSel.role && x.chapter_id === ch.id) || null;
        const roots = b.expense.map(ch => ({ ch, kind: "expense" })).concat(b.income.map(ch => ({ ch, kind: "income" })));
        const hiddenOpts = (ch, kind) => [["allocated", AMOUNT_LABEL[kind].allocated], ["spent", AMOUNT_LABEL[kind].spent], ["remaining", "Zbývá"], ["note", "Poznámka"]]
            .concat((ch.columns || []).map(c => [c.id, c.name]));
        const rid = esc(rightsSel.role);
        const role = roles.find(r => r.id === rightsSel.role);
        return `
            <div class="card admin-card">
                <h3>Podrobná práva v kapitolách</h3>
                <p class="muted small">Co smí role s právem <b>úpravy</b> nebo <b>správce rozpočtu</b> v jednotlivých hlavních kapitolách (platí i pro jejich podkapitoly) a které sloupce nevidí.
                Bez nastavení platí výchozí stav: úpravy smí vše kromě správy sloupců, čerpání po zdrojích a uzamykání položek, správce rozpočtu smí vše; nic není skryté. Zdroje mění jen správce rozpočtu a administrátor.
                <b>Čerpání po zdrojích</b>: <i>nevidí</i> = role vidí jen součet ve sloupci Vyčerpáno, <i>vidí</i> = v okně položky vidí čerpání z jednotlivých zdrojů (položek ve zdrojích), <i>mění</i> = může ho i zadávat (jen s právem úpravy, u práva čtení platí jako <i>vidí</i>).
                <b>Uzamykat položky a kapitoly</b> = v nabídce ⋯ (na telefonu podržením řádku) je „Zamknout“ / „Odemknout“; zamčená položka je pro všechny jen pro čtení, jen alokaci lze vyrovnat s vyčerpáním (tlačítko na částce, smí ten, kdo mění alokaci). Zamčená kapitola zamyká vše pod sebou (položky i podkapitoly).
                Nastavení patří rozpočtu roku ${esc(ui.year)}; při založení dalšího roku kopií se přenese. Skryté sloupce se jen nezobrazují.
                <b>Správa roků</b> = role smí ve výběru roku rok přejmenovat, smazat, uzavřít a odemknout (uzavřený rok je pro všechny jen ke čtení); platí pro celou roli bez ohledu na vybraný rozpočet.
                <b>Barvy kapitol</b> = role smí v okně „Upravit název a údaje“ změnit barvu pozadí kapitol a podkapitol (ve stejném tónu, jen jiný barevný základ) v rozpočtech, které smí upravovat; administrátor vždy.</p>
                <div class="rights-pick">
                    <label>Role <select id="rightsRole">${roles.map(r => `<option value="${esc(r.id)}"${r.id === rightsSel.role ? " selected" : ""}>${esc(r.name)}</option>`).join("")}</select></label>
                    <label>Rozpočet ${esc(ui.year)} <select id="rightsBudget">${budgets.map(x => `<option value="${esc(x.code)}"${x.code === b.code ? " selected" : ""}>${esc(x.name)}</option>`).join("")}</select></label>
                    ${role && "can_manage_years" in role ? `<label class="check" title="Ve výběru roku smí rok přejmenovat, smazat, uzavřít a odemknout (platí pro všechny roky a rozpočty)"><input type="checkbox" data-role-years="${rid}"${role.can_manage_years ? " checked" : ""}> Správa roků</label>` : ""}
                    ${role && "can_color_chapters" in role ? `<label class="check" title="V okně „Upravit název a údaje“ smí měnit barvu pozadí kapitol a podkapitol (v rozpočtech, které smí upravovat)"><input type="checkbox" data-role-hue="${rid}"${role.can_color_chapters ? " checked" : ""}> Barvy kapitol</label>` : ""}
                </div>
                <p class="small rights-note">${esc(note)}</p>
                <div class="table-scroll">
                <table class="matrix rights">
                    <thead><tr><th scope="col">Kapitola</th>${RIGHT_COLUMNS.map(([, l, t]) => `<th scope="col" title="${esc(t)}">${esc(l)}</th>`).join("")}<th scope="col" title="Čerpání z jednotlivých zdrojů (položek ve zdrojích) v okně položky">Čerpání po zdrojích</th><th scope="col">Skryté sloupce</th><th scope="col"></th></tr></thead>
                    <tbody>
                    ${roots.map(({ ch, kind }, i) => {
                        const row = rowOf(ch);
                        const val = k => row && typeof row["can_" + k] === "boolean" ? row["can_" + k] : defs[k];
                        const hidden = new Set(row ? row.hidden : []);
                        const cid = esc(ch.id);
                        const label = (kind === "income" ? "Zdroje " : "") + (i - (kind === "income" ? b.expense.length : 0) + 1) + " " + (ch.name || "(bez názvu)");
                        return `<tr data-cr-row="${cid}">
                            <th scope="row" title="${esc(label)}">${esc(label)}${row ? "" : ` <span class="muted small">(výchozí)</span>`}</th>
                            ${RIGHT_COLUMNS.map(([k, l]) => kind === "income" && !manager
                                ? `<td class="center muted small" title="Zdroje mění jen správce rozpočtu">–</td>`
                                : `<td class="center"><input type="checkbox" class="big-check" data-cr-chapter="${cid}" data-cr-key="${k}"${val(k) ? " checked" : ""} aria-label="${esc(ch.name)}: ${esc(l)}"></td>`).join("")}
                            ${kind === "income" ? `<td class="center muted small" title="Čerpání po zdrojích se zadává u výdajů">–</td>`
                                : `<td class="center"><select data-cr-chapter="${cid}" data-cr-spending aria-label="${esc(ch.name)}: čerpání po zdrojích">${SPENDING_OPTIONS.map(([v, l]) =>
                                    `<option value="${v}"${(row ? row.spending || "none" : defs.spending) === v ? " selected" : ""}>${l}</option>`).join("")}</select></td>`}
                            <td class="rights-hidden">${hiddenOpts(ch, kind).map(([k, l]) => `<label class="chip-check"><input type="checkbox" data-cr-chapter="${cid}" data-cr-hidden="${esc(k)}"${hidden.has(k) ? " checked" : ""}> ${esc(l)}</label>`).join("")}</td>
                            <td>${row ? `<button type="button" class="btn btn-ghost btn-sm" data-action="rights-reset" data-id="${cid}" data-role="${rid}">Výchozí</button>` : ""}</td>
                        </tr>`;
                    }).join("")}
                    </tbody>
                </table>
                </div>
            </div>`;
    }

    /** Uloží řádek podrobných práv podle zaškrtnutí. */
    function saveChapterRights(chapterId) {
        const boxes = [...$("adminView").querySelectorAll("input[data-cr-chapter]")].filter(x => x.getAttribute("data-cr-chapter") === chapterId);
        const rights = { allocated: false, extra: false, note: false, structure: false, columns: false, finalize: false, hidden: [] };
        const row = adminData.chapterRights.find(x => x.role_id === rightsSel.role && x.chapter_id === chapterId);
        const b = currentYear() && currentYear().budgets.find(x => x.code === rightsSel.budget);
        const defs = rightDefaults(b ? roleAccessTo(rightsSel.role, b.code) : "");
        rights.spending = row ? row.spending || "none" : defs.spending;
        boxes.forEach(x => {
            if (x.hasAttribute("data-cr-spending")) rights.spending = x.value;
            else if (x.hasAttribute("data-cr-key")) rights[x.getAttribute("data-cr-key")] = x.checked;
            else if (x.checked) rights.hidden.push(x.getAttribute("data-cr-hidden"));
        });
        // příjmy nemají zaškrtávátka: ponechat uložené hodnoty (stejně se neuplatní)
        if (!boxes.some(x => x.hasAttribute("data-cr-key"))) {
            Object.keys(RIGHT_DEFAULTS).forEach(k => { rights[k] = row && typeof row["can_" + k] === "boolean" ? row["can_" + k] : defs[k]; });
        }
        adminChange("Podrobná práva uložena", () => store.setChapterRights(rightsSel.role, chapterId, rights));
    }

    /** Provede změnu v administraci; při chybě ukáže hlášku a vykreslí skutečný stav. */
    async function adminChange(label, fn) {
        setBusy(true);
        try {
            await fn();
            toast(label);
        } catch (e) {
            toast(e.message);
        } finally {
            setBusy(false);
        }
        ensureSelection();
        render();
    }

    function onAdminChange(e) {
        const t = e.target;
        if (t.id === "rightsRole" || t.id === "rightsBudget") {
            rightsSel[t.id === "rightsRole" ? "role" : "budget"] = t.value;
            drawAdmin();
        } else if (t.hasAttribute("data-cr-chapter")) {
            saveChapterRights(t.getAttribute("data-cr-chapter"));
        } else if (t.hasAttribute("data-perm-all")) {
            const codes = adminData.budgetCodes.filter(b => b.name).map(b => b.code);
            adminChange("Práva uložena pro všechny rozpočty", () => store.setRolePermission(t.getAttribute("data-perm-all"), codes, t.value));
        } else if (t.hasAttribute("data-uacc-user")) {
            t.className = "acc acc-" + (t.value || "none");
            adminChange(t.value ? "Osobní přístup uložen" : "Osobní přístup odebrán",
                () => store.setUserBudgetAccess(t.getAttribute("data-uacc-user"), t.getAttribute("data-uacc-code"), t.value));
        } else if (t.hasAttribute("data-perm-role")) {
            t.className = "acc acc-" + (t.value || "none");
            adminChange("Práva uložena", () => store.setRolePermission(t.getAttribute("data-perm-role"), t.getAttribute("data-perm-code"), t.value));
        } else if (t.hasAttribute("data-user-role")) {
            const userId = t.getAttribute("data-user-role");
            const ids = [...$("adminView").querySelectorAll("input[data-user-role]")]
                .filter(x => x.getAttribute("data-user-role") === userId && x.checked).map(x => x.value);
            adminChange("Role uživatele uloženy", () => store.setUserRoles(userId, ids));
        } else if (t.hasAttribute("data-user-name")) {
            const u = adminData && adminData.users.find(x => x.user_id === t.getAttribute("data-user-name"));
            if (u && t.value.trim() === (u.display_name || "")) return;
            adminChange("Jméno uloženo", () => store.setDisplayName(t.getAttribute("data-user-name"), t.value));
        } else if (t.hasAttribute("data-role-hue")) {
            adminChange(t.checked ? "Role smí měnit barvy kapitol" : "Role už nemění barvy kapitol", () => store.setRoleColorChapters(t.getAttribute("data-role-hue"), t.checked));
        } else if (t.hasAttribute("data-role-years")) {
            adminChange(t.checked ? "Role smí spravovat roky" : "Role už nespravuje roky", () => store.setRoleManageYears(t.getAttribute("data-role-years"), t.checked));
        } else if (t.hasAttribute("data-role-name")) {
            const role = adminData && adminData.roles.find(r => r.id === t.getAttribute("data-role-name"));
            if (role && t.value.trim() === role.name) return;
            adminChange("Role přejmenována", () => store.renameRole(t.getAttribute("data-role-name"), t.value));
        }
    }

    function onAdminSubmit(e) {
        if (e.target.id === "userAddForm") { e.preventDefault(); createUser(e.target); return; }
        if (e.target.id === "appSettingsForm") { e.preventDefault(); saveAppSettingsForm(e.target); return; }
        if (e.target.id !== "roleAddForm") return;
        e.preventDefault();
        const name = $("newRoleName").value;
        const pos = adminData ? Math.max(0, ...adminData.roles.map(r => r.position)) + 1 : 0;
        adminChange("Role přidána", () => store.addRole(name, pos));
    }

    async function deleteRole(id) {
        const role = adminData && adminData.roles.find(r => r.id === id);
        if (!role) return;
        const n = adminData.userRoles.filter(x => x.role_id === id).length;
        if (await confirmDialog("Smazat roli?", `Role <b>${esc(role.name)}</b> bude smazána i s nastavenými právy.${n ? ` ${n === 1 ? "Jeden uživatel" : n + " uživatelů"} o ni přijde.` : ""}`, "Smazat", true)) {
            adminChange("Role smazána", () => store.deleteRole(id));
        }
    }
    /** Motiv uživatele; kdo si žádný nezvolil, má výchozí motiv z Administrace → Nastavení. */
    function effectiveTheme() { return settings.theme || appSettings().defaultTheme || "system"; }

    /** Nastaví motiv uživatele (null = výchozí): projeví ho hned a uloží k účtu i jako kopii v prohlížeči. */
    function setTheme(theme) {
        const previous = settings.theme;
        settings.theme = theme;
        writeJson(SETTINGS_KEY, settings);
        applyTheme();
        if (store.mode === "remote" && store.user && store.user.themeReady) {
            store.setMyTheme(theme).catch(e => {
                settings.theme = previous;
                writeJson(SETTINGS_KEY, settings);
                applyTheme();
                if (ui.view === "settings") renderSettings();
                toast("Vzhled se nepodařilo uložit: " + e.message);
            });
        }
    }

    /**
     * Po přihlášení převezme motiv uložený u účtu. Volbu z doby, kdy se vzhled ukládal jen
     * v prohlížeči (kopie bez userId), jednou nahraje k účtu, pokud tam ještě žádná není.
     */
    function syncUserTheme() {
        const user = store.mode === "remote" ? store.user : null;
        if (!user || !user.themeReady) return;
        if (!user.theme && settings.theme && !settings.userId) {
            settings.userId = user.id;
            setTheme(settings.theme);
            return;
        }
        settings = { theme: user.theme || null, userId: user.id };
        writeJson(SETTINGS_KEY, settings);
        applyTheme();
    }

    function applyTheme() {
        const root = document.documentElement;
        const theme = effectiveTheme();
        if (theme === "light" || theme === "dark") root.setAttribute("data-theme", theme);
        else root.removeAttribute("data-theme");
    }

    // ------------------------------------------------------------ nastavení aplikace (platí pro všechny)

    /** Aktuální nastavení aplikace: z databáze (migrace 021), jinak uložená kopie / výchozí hodnoty. */
    function appSettings() { return store && store.settingsReady ? store.appSettings : cachedAppSettings; }

    /** Uloží kopii nastavení, které je potřeba hned při načtení stránky (název, kontakt, motiv, hranice). */
    function cacheAppSettings(partial) {
        const next = M.normalizeAppSettings(Object.assign({}, cachedAppSettings, partial));
        const keep = { orgName: next.orgName, adminContact: next.adminContact, defaultTheme: next.defaultTheme, warnPercent: next.warnPercent };
        cachedAppSettings = M.normalizeAppSettings(keep);
        if (JSON.stringify(readJsonSafe(APPSET_KEY)) !== JSON.stringify(keep)) writeJson(APPSET_KEY, keep);
    }

    /** Po načtení dat: projeví nastavení aplikace (název, motiv, oznámení). */
    function syncAppSettings() {
        if (store.settingsReady) cacheAppSettings(store.appSettings);
        applyBranding(appSettings());
        applyTheme();
        renderAnnouncement();
    }

    function applyBranding(s) {
        const title = M.appTitle(s);
        document.title = (config.environment === "test" ? "TEST · " : "") + title;
        const org = s && s.orgName ? s.orgName : "";
        $("brandTitle").innerHTML = "Rozpočet" + (org ? ` <span>${esc(org)}</span>` : "");
        $("authTitle").textContent = title;
    }

    /** Kontakt jako odkaz: e-mail → mailto, telefon → tel, jinak text. */
    function contactHtml(text) {
        const t = String(text || "").trim();
        if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(t)) return `<a href="mailto:${esc(t)}">${esc(t)}</a>`;
        if (/^\+?[\d\s]{9,}$/.test(t)) return `<a href="tel:${esc(t.replace(/\s/g, ""))}">${esc(t)}</a>`;
        return esc(t);
    }

    function renderLoginInfo(s) {
        applyBranding(s);
        $("authForgot").hidden = !(s && s.passwordReset);
        if (resetSent) return; // ponechat potvrzení o odeslaném odkazu
        $("authHelp").innerHTML = s && s.adminContact
            ? `V případě potíží se obraťte na administrátora: ${contactHtml(s.adminContact)}`
            : "V případě potíží se obraťte na administrátora.";
    }

    let resetSent = false;

    /** „Zapomenuté heslo?“ na přihlašovací stránce: pošle odkaz na zadaný e-mail (migrace 038, SMTP v Supabase). */
    async function forgotPassword() {
        const email = $("authEmail").value.trim();
        $("authError").hidden = true;
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            $("authError").textContent = "Napište nahoře svůj e-mail a klikněte na „Zapomenuté heslo?“ znovu.";
            $("authError").hidden = false;
            $("authEmail").focus();
            return;
        }
        try {
            await store.requestPasswordReset(email);
            resetSent = true;
            $("authHelp").textContent = "Pokud u nás existuje účet s e-mailem " + email + ", poslali jsme na něj odkaz pro nastavení nového hesla. Zkontrolujte i složku se spamem.";
        } catch (e) {
            $("authError").textContent = "Odkaz se nepodařilo odeslat: " + e.message;
            $("authError").hidden = false;
        }
    }

    /** Oznámení pro všechny (Administrace → Nastavení); každý si ho může skrýt, nové oznámení se ukáže znovu. */
    function renderAnnouncement() {
        const el = $("announcement");
        const s = appSettings();
        const show = store.mode === "remote" && !!store.user && !!s.announcement && readJsonSafe(ANNOUNCE_KEY) !== (s.announcementAt || "");
        el.hidden = !show;
        el.innerHTML = show
            ? `<div class="announce-text"><b>Oznámení:</b> ${esc(s.announcement)}</div>
               <button type="button" class="icon-btn" data-action="hide-announcement" aria-label="Skrýt oznámení" title="Skrýt oznámení">✕</button>`
            : "";
    }

    // odhlášení po nečinnosti (jen s databází; aktivita v kterémkoli okně aplikace se počítá)
    let idleArmed = false;
    let lastActivity = 0;
    let lastActivityWrite = 0;

    function noteActivity(arm) {
        const now = Date.now();
        lastActivity = now;
        if (arm) idleArmed = true;
        if (arm || now - lastActivityWrite > 10000) {
            lastActivityWrite = now;
            try { localStorage.setItem(ACTIVITY_KEY, String(now)); } catch (e) { /* bez úložiště jen v tomto okně */ }
        }
    }

    function stopIdleTimer() { idleArmed = false; }

    /** Telefon nebo tablet (i nainstalovaná aplikace) – tam se po nečinnosti neodhlašuje. */
    function isMobileDevice() {
        if (navigator.userAgentData && navigator.userAgentData.mobile) return true;
        if (/Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || "")) return true;
        return !!(window.matchMedia && window.matchMedia("(pointer: coarse) and (hover: none)").matches);
    }

    /** Minuty nečinnosti, po kterých se odhlásí, nebo 0 (vypnuto / bez databáze / na mobilu). */
    function idleLimit() {
        if (isMobileDevice()) return 0;
        return store && store.mode === "remote" && store.user ? appSettings().idleMinutes || 0 : 0;
    }

    function idleExpired() {
        const minutes = idleLimit();
        if (!minutes) return false;
        const stored = Number(readJsonSafe(ACTIVITY_KEY)) || 0;
        const last = Math.max(lastActivity, stored);
        return last > 0 && Date.now() - last >= minutes * 60000;
    }

    function checkIdle() {
        if (idleArmed && idleExpired()) idleLogout();
    }

    async function idleLogout() {
        idleArmed = false;
        if ($("dialog").open) closeDialog(null); // rozepsaný formulář zůstane jako koncept
        closeBell();
        adminData = null;
        try { await store.signOut(); } catch (e) { /* odhlášení i bez spojení */ }
        showLogin(""); // bez hlášky o odhlášení po nečinnosti (přání uživatele)
    }

    function setupIdleLogout() {
        ["pointerdown", "keydown", "wheel", "touchstart"].forEach(ev =>
            document.addEventListener(ev, () => { if (idleArmed) noteActivity(); }, { passive: true, capture: true }));
        document.addEventListener("visibilitychange", () => { if (!document.hidden) checkIdle(); });
        setInterval(checkIdle, 30000);
    }

    /** Záložka Nastavení: nastavení aplikace pro všechny uživatele (mění jen administrátor). */
    function drawAdminApp() {
        if (!store.settingsReady) {
            return `<div class="card admin-card"><h3>Nastavení aplikace</h3>
                <p class="form-error">Nastavení potřebuje v databázi migraci <code>021_nastaveni_aplikace.sql</code> (Supabase → SQL Editor).</p></div>`;
        }
        const s = store.appSettings;
        const idleOpts = [0, 15, 30, 60, 120, 240, 480];
        if (idleOpts.indexOf(s.idleMinutes) < 0) idleOpts.push(s.idleMinutes);
        const idleLabel = n => !n ? "Vypnuto" : n < 60 ? n + " minut" : n === 60 ? "1 hodina" : n % 60 ? n + " minut" : (n / 60) + (n / 60 <= 4 ? " hodiny" : " hodin");
        const who = s.updatedBy ? store.userName(s.updatedBy) : "";
        return `
            <form class="card admin-card app-settings" id="appSettingsForm">
                <h3>Nastavení aplikace</h3>
                <p class="muted small">Platí pro všechny uživatele. Změny se projeví hned po uložení.</p>

                <label class="field" for="as_org"><span>Název organizace</span>
                    <input type="text" id="as_org" name="orgName" maxlength="60" value="${esc(s.orgName)}" placeholder="např. ČSMP"></label>
                <p class="muted small field-hint">V hlavičce, na přihlašovací stránce a v názvu okna jako „Rozpočet …“. Prázdné = jen „Rozpočet“.</p>

                <fieldset class="settings-group">
                    <legend>Barvy ukazatelů čerpání</legend>
                    <label class="field field-inline" for="as_warn"><span>Oranžová od</span>
                        <span class="input-suffix"><input type="number" id="as_warn" name="warnPercent" min="1" max="100" step="1" required value="${esc(s.warnPercent)}"> %</span></label>
                    <div class="bar-legend" aria-hidden="true">
                        <span><i class="bar warn"><span style="width:90%"></span></i> od <b id="as_warn_show">${esc(s.warnPercent)}</b> %</span>
                        <span><i class="bar full"><span style="width:100%"></span></i> 100 %</span>
                        <span><i class="bar over"><span style="width:100%"></span></i> nad 100 %</span>
                    </div>
                    <p class="muted small field-hint">Hodnota 100 oranžovou vypne.</p>
                </fieldset>

                <label class="field" for="as_contact"><span>Kontakt na správce</span>
                    <input type="text" id="as_contact" name="adminContact" maxlength="200" value="${esc(s.adminContact)}" placeholder="e-mail nebo telefon"></label>
                <p class="muted small field-hint">Na přihlašovací stránce: „Zapomenuté heslo vám nastaví administrátor: …“.</p>

                <label class="field" for="as_announce"><span>Oznámení pro všechny</span>
                    <textarea id="as_announce" name="announcement" rows="3" maxlength="1000" placeholder="např. Čerpání za rok ${new Date().getFullYear()} zadejte do 15. 1.">${esc(s.announcement)}</textarea></label>
                <p class="muted small field-hint">Ukáže se všem přihlášeným nahoře; každý si ho může skrýt (změněné oznámení se ukáže znovu). Prázdné = žádné.${s.announcementAt ? " Naposledy změněno " + esc(fmtTime(s.announcementAt)) + "." : ""}</p>

                <div class="field-pair">
                    <label class="field" for="as_idle"><span>Odhlášení po nečinnosti</span>
                        <select id="as_idle" name="idleMinutes">${idleOpts.map(n => `<option value="${n}"${n === s.idleMinutes ? " selected" : ""}>${esc(idleLabel(n))}</option>`).join("")}</select></label>
                    <label class="field" for="as_theme"><span>Výchozí motiv</span>
                        <select id="as_theme" name="defaultTheme">${THEMES.map(t => `<option value="${t.value}"${t.value === s.defaultTheme ? " selected" : ""}>${esc(t.label)}</option>`).join("")}</select></label>
                </div>
                <p class="muted small field-hint">Odhlášení po nečinnosti platí jen na počítači, na telefonu a tabletu se neodhlašuje. Výchozí motiv platí pro uživatele, kteří si v Nastavení vzhled sami nezvolili.</p>
                ${store.passwordResetReady ? `
                <label class="check" for="as_reset"><input type="checkbox" id="as_reset" name="passwordReset"${s.passwordReset ? " checked" : ""}> Obnova zapomenutého hesla e-mailem</label>
                <p class="muted small field-hint">Na přihlašovací stránce se objeví „Zapomenuté heslo?“. Zapněte až po nastavení odesílání e-mailů v Supabase (SMTP, návod docs/NASAZENI.md, krok 5c).</p>` : ""}
                ${store.notifyBatchReady ? `
                <label class="field field-inline" for="as_batch"><span>E-maily „ihned“ nejvýš jednou za</span>
                    <span class="input-suffix"><input type="number" id="as_batch" name="notifyBatchMinutes" min="1" max="1440" step="1" required value="${esc(s.notifyBatchMinutes)}"> minut</span></label>
                <p class="muted small field-hint">Změny za tuto dobu přijdou jednomu člověku v jednom e-mailu. Delší interval šetří denní limit e-mailové služby (Brevo zdarma 300 e-mailů denně).</p>` : ""}

                <div class="settings-actions">
                    <button type="submit" class="btn btn-primary">Uložit nastavení</button>
                    ${s.updatedAt ? `<span class="muted small">Naposledy uloženo ${esc(fmtTime(s.updatedAt))}${who ? " · " + esc(who) : ""}</span>` : ""}
                </div>
            </form>${store.limitsStatus ? `
            <div class="card admin-card limits-card">
                <h3>Limity bezplatných plánů</h3>
                <div id="limitsArea">${limitsHtml()}</div>
            </div>` : ""}`;
    }

    // ------------------------------------------------------------ limity bezplatných plánů (migrace 056)

    let limitsState = null;   // { data, error, at }
    let limitsLoading = false;
    let limitsPurging = false;
    const LIMITS_PURGE_DAYS = 7;

    async function loadLimits() {
        if (limitsLoading) return;
        limitsLoading = true;
        let st;
        try {
            st = { data: await store.limitsStatus() };
        } catch (e) {
            st = { error: e.message };
        } finally {
            limitsLoading = false;
        }
        limitsState = Object.assign(st, { at: Date.now() });
        const el = $("limitsArea");
        if (el) el.innerHTML = limitsHtml();
    }

    /** Velikost v bajtech česky: „12,3 MB“, „840 kB“. */
    function fmtBytes(n) {
        n = Number(n) || 0;
        const f = (v, d) => v.toLocaleString("cs-CZ", { maximumFractionDigits: d, minimumFractionDigits: 0 });
        if (n >= 1048576) return f(n / 1048576, n >= 100 * 1048576 ? 0 : 1) + "\u00a0MB";
        if (n >= 1024) return f(n / 1024, 0) + "\u00a0kB";
        return f(n, 0) + "\u00a0B";
    }

    /** Řádek s ukazatelem: popis, pruh (oranžová od 80 %, červená od 100 %) a „x z y (z %)“. */
    function limitsMeter(label, used, limit, text, warnPct) {
        const pct = limit > 0 ? Math.round(100 * used / limit) : 0;
        const cls = pct >= 100 ? "over" : pct >= warnPct ? "warn" : "";
        return `<div class="limits-row${cls ? " is-" + cls : ""}">
            <span class="limits-label">${label}</span>
            <i class="bar ${cls}" role="img" aria-label="${pct} %"><span style="width:${Math.min(100, Math.max(pct, used > 0 ? 1 : 0))}%"></span></i>
            <span class="limits-value">${text} <b>(${pct}&nbsp;%)</b></span>
        </div>`;
    }

    function limitsHtml() {
        if (!limitsState || Date.now() - limitsState.at > 60000) {
            setTimeout(loadLimits, 0);
            if (!limitsState) return `<p class="muted small">Zjišťuji stav…</p>`;
        }
        const st = limitsState;
        if (st.error) return `<p class="form-error">Stav se nepodařilo zjistit: ${esc(st.error)}</p>`;
        const d = st.data;
        if (!d) return `<p class="muted small">Přehled bude k dispozici po aktualizaci databáze (migrace 056).</p>`;
        const L = d.limits || { db_bytes: 500 * 1048576, emails: 300, pct: 80 };
        const live = d.live || {};
        const own = live.env === "test" ? "test" : "prod";
        const names = { prod: "Ostrá databáze", test: "Testovací databáze" };
        const today = new Date().toISOString().slice(0, 10);
        const fresh = m => m && m.at && Date.now() - new Date(m.at).getTime() < 3 * 3600000;
        const last = d.last || {};
        // vlastní databáze živě, druhá z posledního hodinového měření
        const envData = env => env === own ? { ok: true, data: live, at: live.at, status: last[env] && last[env].status } : last[env];
        let mail = 0, mailParts = [], brevo = null, mailKnown = false;
        const blocks = ["prod", "test"].map(env => {
            const m = envData(env);
            const label = `<b>${names[env]}</b>${env === own ? ` <span class="muted small">(tato aplikace)</span>` : ""}`;
            if (!m) return `<div class="limits-env"><p class="settings-line">${label}</p><p class="muted small">Zatím nezměřeno – měření běží každou hodinu na GitHubu (workflow Hlídání limitů).</p></div>`;
            const x = m.data || {};
            const notes = [];
            if (env === "test") {
                const asleep = !m.ok || (m.status && m.status !== "ACTIVE_HEALTHY");
                notes.push(asleep
                    ? `<span class="form-error"><b>Neodpovídá${m.status ? " (stav " + esc(m.status) + ")" : ""}</b> – pravděpodobně uspaná. Obnovte ji v Supabase tlačítkem Resume project.</span>`
                    : `<span class="limits-ok">Běží</span>${m.status ? "" : ` <span class="muted small">(stav projektu nezjištěn)</span>`}`);
            }
            if (m.error && m.ok) notes.push(`<span class="muted small">${esc(m.error)}</span>`);
            else if (m.error && env !== "test") notes.push(`<span class="form-error">Měření se nepodařilo: ${esc(String(m.error).slice(0, 200))}</span>`);
            if (env !== own) notes.push(`<span class="muted small">změřeno ${esc(fmtTime(m.at))}${fresh(m) ? "" : " – <b>měření je staré</b>, zkontrolujte workflow Hlídání limitů na GitHubu"}</span>`);
            if (x.day === today && fresh(m)) {
                mail += Number(x.emails_today) || 0; mailKnown = true;
                mailParts.push(`${env === "prod" ? "ostrá" : "testovací"} ${Number(x.emails_today) || 0}`);
                if (x.brevo_today !== undefined && x.brevo_today !== null) brevo = Math.max(brevo || 0, Number(x.brevo_today) || 0);
            }
            const size = x.db_bytes !== undefined
                ? limitsMeter("Velikost", x.db_bytes, L.db_bytes, `${fmtBytes(x.db_bytes)} z ${fmtBytes(L.db_bytes)}`, L.pct)
                : "";
            const detail = x.db_bytes !== undefined ? `<p class="muted small limits-detail">Historie změn ${fmtBytes(x.history_bytes)} (${Number(x.history_rows || 0).toLocaleString("cs-CZ")} záznamů${x.history_oldest ? ", od " + esc(new Date(x.history_oldest).toLocaleDateString("cs-CZ")) : ""})`
                + ` · fronta zpráv ${fmtBytes(x.outbox_bytes)} (${Number(x.outbox_rows || 0).toLocaleString("cs-CZ")} zpráv)</p>` : "";
            return `<div class="limits-env"><p class="settings-line">${label}${notes.length ? " · " + notes.join(" · ") : ""}</p>${size}${detail}</div>`;
        }).join("");
        let mails;
        if (brevo !== null) {
            mails = limitsMeter("E-maily dnes", brevo, L.emails, `${brevo} z ${L.emails}`, L.pct)
                + `<p class="muted small limits-detail">Podle Brevo – celý účet, obě aplikace i obnova hesla. Z fronty aplikací: ${mailParts.join(", ")}.</p>`;
        } else if (mailKnown) {
            mails = limitsMeter("E-maily dnes", mail, L.emails, `${mail} z ${L.emails}`, L.pct)
                + `<p class="muted small limits-detail">Součet obou aplikací (${mailParts.join(", ")}), bez e-mailů s obnovou hesla. Den v Brevo začíná v 1:00 našeho času, v létě ve 2:00.</p>`;
        } else {
            mails = `<p class="muted small">Počet e-mailů dnes zatím není změřený.</p>`;
        }
        const purgeable = Number(live.outbox_purgeable) || 0;
        const purge = `<p class="settings-line limits-purge">Ve frontě zpráv ${own === "test" ? "testovací" : "ostré"} databáze ${purgeable
            ? `je <b>${purgeable}</b> odeslan${purgeable === 1 ? "á zpráva starší" : purgeable <= 4 ? "é zprávy starší" : "ých zpráv starších"} než ${LIMITS_PURGE_DAYS} dní.`
            : `nejsou žádné odeslané zprávy starší než ${LIMITS_PURGE_DAYS} dní.`}
            <span class="muted small">Odeslané zprávy se jinak mažou samy po 30 dnech. Neodeslané zprávy se nemažou nikdy.${own === "prod" ? " Frontu testovací databáze pročistíte v testovací aplikaci." : " Frontu ostré databáze pročistíte v ostré aplikaci."}</span></p>`;
        const alerts = (d.alerts || []).length
            ? `<p class="settings-line"><b>Upozornění za posledních 7 dní</b></p><ul class="notify-status">${d.alerts.map(a =>
                `<li><span class="muted small">${esc(fmtTime(a.at))}</span><br>${esc(a.text)}</li>`).join("")}</ul>` : "";
        return `<p class="muted small">Supabase zdarma: 500 MB na databázi, projekt se po týdnu bez provozu uspí. Brevo zdarma: 300 e-mailů denně, sdílí je ostrá i testovací aplikace.
                Měří se každou hodinu; při ${L.pct}&nbsp;% přijde administrátorům upozornění (Nastavení → Notifikace).</p>
            ${blocks}
            <div class="limits-env"><p class="settings-line"><b>E-maily z Brevo</b></p>${mails}</div>
            ${purge}${alerts}
            <div class="settings-actions">
                <button type="button" class="btn btn-ghost" data-action="limits-purge"${purgeable && !limitsPurging ? "" : " disabled"}>${limitsPurging ? "Pročišťuji…" : `Pročistit zprávy starší než ${LIMITS_PURGE_DAYS} dní`}</button>
                <button type="button" class="btn btn-ghost" data-action="limits-refresh">Obnovit stav</button>
            </div>`;
    }

    async function saveAppSettingsForm(form) {
        const v = formValues(form);
        const warn = Number(v.warnPercent);
        if (!Number.isInteger(warn) || warn < 1 || warn > 100) { toast("Hranice oranžové musí být celé číslo 1–100 %."); return; }
        setBusy(true);
        try {
            await store.saveAppSettings({
                orgName: v.orgName || "", warnPercent: warn, adminContact: v.adminContact || "",
                announcement: v.announcement || "", idleMinutes: Number(v.idleMinutes) || 0, defaultTheme: v.defaultTheme,
                notifyBatchMinutes: v.notifyBatchMinutes !== undefined ? Number(v.notifyBatchMinutes) : undefined,
                passwordReset: !!form.querySelector("#as_reset:checked")
            });
            noteActivity(); // nově zapnuté odhlášení nepočítá s dobou před uložením
            render();
            toast("Nastavení uloženo");
        } catch (e) {
            toast(e.message);
        } finally {
            setBusy(false);
        }
    }

    /** Čas poslední změny v rozpočtu (nejnovější změna kapitoly nebo položky), nebo null. */
    function lastChange(b) {
        let last = null;
        if (b) M.walkChapters(b, ch => [ch].concat(ch.items).forEach(x => {
            if (x.updatedAt && (!last || new Date(x.updatedAt) > new Date(last))) last = x.updatedAt;
        }));
        return last;
    }

    /** Odkaz „Aktuální verze X“ v zápatí (otevře přehled verzí a změn). */
    function versionLink() {
        const v = window.BudgetChangelog && window.BudgetChangelog.current();
        return v ? `<button type="button" class="link-btn foot-version" data-action="app-versions">Aktuální verze ${esc(v.version)}</button>` : "";
    }

    /** Okno uprostřed obrazovky: vydané verze a jejich změny, nejnovější nahoře. */
    function versionsDialog() {
        const C = window.BudgetChangelog;
        if (!C) return;
        const body = `<div class="versions">` + C.VERSIONS.map((v, i) => {
            const date = C.fmtDate(v.date);
            return `<section class="version-entry">
                <h4>Verze ${esc(v.version)}${i === 0 ? ` <span class="version-current">aktuální</span>` : ""}${date ? ` <span class="muted">· ${esc(date)}</span>` : ""}</h4>
                <ul>${v.changes.map(c => `<li>${esc(c)}</li>`).join("")}</ul>
            </section>`;
        }).join("") + `</div>`;
        openDialog({ title: "Verze aplikace a změny", body });
    }

    function renderFooter() {
        const el = $("lastBackup");
        if (store.mode === "remote") {
            const last = lastChange(currentBudget());
            $("footNote").innerHTML = `Přihlášen: <b>${esc(store.user.displayName || store.user.email)}</b> · data jsou sdílená v databázi, změny ostatních se zobrazují automaticky.`
                + (last ? ` · Poslední změna rozpočtu: ${esc(fmtTime(last))}` : "")
                + " · " + versionLink();
            el.textContent = "";
            return;
        }
        $("footNote").innerHTML = `Data jsou uložena jen v tomto prohlížeči. Pravidelně si je zálohujte přes <strong>☰ → Exportovat zálohu</strong>.`
            + " · " + versionLink();
        if (meta.lastExport) {
            const d = new Date(meta.lastExport);
            el.textContent = "Poslední záloha: " + d.toLocaleString("cs-CZ") + (meta.changesSinceExport ? " · od té doby " + meta.changesSinceExport + " změn" : "");
        } else {
            el.textContent = meta.changesSinceExport ? "Záloha zatím nebyla exportována (" + meta.changesSinceExport + " změn)." : "";
        }
    }

    // ------------------------------------------------------------ přihlášení

    function showLogin(message) {
        stopIdleTimer();
        if (urlReady) { // odhlášení: další přihlášený nemá otevírat místo předchozího uživatele
            urlReady = false;
            linkFocus = null;
            try { history.replaceState(null, "", location.pathname + location.search); } catch (e) { /* nevadí */ }
        }
        $("app").hidden = true;
        $("authView").hidden = false;
        hideSplash();
        renderLoginInfo(cachedAppSettings);
        if (store && store.loadLoginSettings) store.loadLoginSettings().then(s => {
            if (!s) return;
            cacheAppSettings(s);
            renderLoginInfo(s);
        });
        $("authError").hidden = !message;
        $("authError").textContent = message || "";
        setTimeout(() => $("authEmail").focus(), 0);
    }

    async function onLogin(e) {
        e.preventDefault();
        const email = $("authEmail").value.trim();
        const password = $("authPassword").value;
        const btn = $("authSubmit");
        btn.disabled = true;
        $("authError").hidden = true;
        try {
            // úvodní obrazovka až po ověření hesla (špatné heslo ji neukáže), data se načítají pod ní
            await store.signIn(email, password, showSplash);
            sessionSet(EDIT_SESSION_KEY, null); // nové přihlášení začíná v režimu zobrazení
            $("authPassword").value = "";
            noteActivity(true);
            await afterSignedIn();
        } catch (err) {
            hideSplash();
            $("authError").textContent = err.message;
            $("authError").hidden = false;
        } finally {
            btn.disabled = false;
        }
    }

    async function afterSignedIn() {
        if (idleExpired()) { await idleLogout(); return; } // okno bylo zavřené déle, než dovoluje odhlášení po nečinnosti
        if (store.user && store.user.blocked) {
            await store.signOut();
            showLogin("Účet je zablokovaný. Obraťte se na administrátora.");
            return;
        }
        starting = true;
        sessionCollapsed = {};
        syncUserTheme();
        syncUserPrefs();
        // po přihlášení a každém otevření aplikace vždy režim zobrazení (uživatel 2026-12-18); režim úprav vydrží
        // jen obnovení stránky ve stejné kartě (např. automatické načtení nové verze)
        prefs.editMode = sessionGet(EDIT_SESSION_KEY) === "1";
        // co otevřít (Nastavení → Zobrazení): Přehled aktuálního roku (výchozí), poslední, nebo pevně zvolený rok
        // a rozpočet; odkaz v adrese má přednost (níže openLink)
        const start = M.startTarget(prefs, new Date().getFullYear(), state().years.map(x => x.year));
        if (start.year !== null && M.getYear(state(), start.year)) ui.year = start.year;
        if (start.view) ui.view = start.view;
        const wantBudget = start.budget || ui.budget;
        ensureSelection();
        if (ui.year !== null) await store.loadYear(ui.year);
        if (wantBudget && currentYear() && currentYear().budgets.some(b => b.code === wantBudget)) ui.budget = wantBudget;
        ensureSelection();
        starting = false;
        saveUi();
        render();
        hideSplash(true);
        // stránka otevřená odkazem (e-mail, push oznámení, odkaz od kolegy): přejít na jeho cíl
        const link = recoveryLink ? null : M.parseLink(location.hash);
        urlReady = true;
        if (link) await openLink(link);
        else { urlReplace = true; syncUrl(); }
        Object.assign(bell, { open: false, tab: "new", budgetCode: null, lists: {}, unread: 0, seen: false });
        if (hasHistory()) loadBellTab("new", true); // počet novinek na zvonečku
        pushOnSignIn();
        if (recoveryLink) { recoveryLink = false; changePasswordDialog("recovery"); }
        else if (store.user && store.user.mustChangePassword) {
            // nový uživatel s dočasným heslem: nejdřív vlastní heslo, potom krátký úvodní průvodce
            changePasswordDialog(true).then(v => { if (v === "ok") maybeStartTour(); });
        } else if (!link) maybeStartTour();
        noteActivity(true);
    }

    // ------------------------------------------------------------ dialogy

    let dialogResolve = null;

    /**
     * Otevře dialog. opts: { title, body (HTML), actions: [{label, value, cls}], onSubmit(value, form) → (async) false = nezavírat }.
     * Vrací Promise s hodnotou tlačítka (nebo null při zrušení).
     */
    function openDialog(opts) {
        const dlg = $("dialog");
        if (dlg.open) closeDialog(null);
        $("dialogTitle").textContent = opts.title || "";
        $("dialogBody").innerHTML = opts.body || "";
        $("dialogError").hidden = true;
        $("dialogNotice").hidden = true;
        delete $("dialogNotice").dataset.offline;
        const actions = opts.actions || [{ label: "Zavřít", value: "cancel" }];
        $("dialogActions").innerHTML = actions.map(a =>
            `<button type="submit" value="${esc(a.value)}" class="btn ${a.cls || "btn-ghost"}"${a.value === "cancel" ? " formnovalidate" : ""}>${esc(a.label)}</button>`).join("");
        dlg.className = opts.sheet ? "sheet" : opts.wide ? "wide" : "";
        return new Promise(resolve => {
            dialogResolve = { resolve, onSubmit: opts.onSubmit, locked: !!opts.locked };
            if (typeof dlg.showModal === "function") dlg.showModal(); else dlg.setAttribute("open", "");
            const first = dlg.querySelector("#dialogBody input, #dialogBody select, #dialogBody textarea");
            if (first && !opts.sheet && window.matchMedia("(pointer: fine)").matches) { first.focus(); if (first.select) first.select(); }
        });
    }

    function closeDialog(value) {
        const dlg = $("dialog");
        if (dlg.open) { if (typeof dlg.close === "function") dlg.close(); else dlg.removeAttribute("open"); }
        editing = null;
        formGuard = null; // koncept zůstává (zavření Esc / gestem zpět); maže ho jen uložení nebo Zrušit
        if (dialogResolve) { const r = dialogResolve.resolve; dialogResolve = null; r(value); }
    }

    function setupDialog() {
        const form = $("dialogForm");
        form.addEventListener("submit", async e => {
            e.preventDefault();
            const value = e.submitter ? e.submitter.value : "ok";
            if (value === "cancel") discardDraft();
            if (value === "cancel" || !dialogResolve || !dialogResolve.onSubmit) { closeDialog(value === "cancel" ? null : value); return; }
            const buttons = form.querySelectorAll("#dialogActions button");
            buttons.forEach(b => { b.disabled = true; });
            try {
                const ok = await dialogResolve.onSubmit(value, form);
                if (ok !== false) { discardDraft(); closeDialog(value); }
            } catch (err) {
                if (err && err.handled) { discardDraft(); closeDialog(null); return; }
                const el = $("dialogError");
                el.textContent = offlineMessage(err) || err.message;
                el.hidden = false;
            } finally {
                buttons.forEach(b => { b.disabled = false; });
            }
        });
        // Enter potvrdí formulář hlavním tlačítkem (Uložit / Přidat …). Bez toho by prohlížeč použil
        // první tlačítko formuláře, tedy Zrušit. V poznámce (textarea) Enter dělá nový řádek, Ctrl+Enter uloží.
        form.addEventListener("keydown", e => {
            if (e.key !== "Enter" || e.isComposing || e.shiftKey || e.altKey) return;
            const t = e.target;
            // jen z polí formuláře; potvrzovací dialogy (smazání, konflikt) Enterem nic neprovedou
            if (!/^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName) || t.type === "checkbox" || t.type === "radio") return;
            if (t.tagName === "TEXTAREA" && !(e.ctrlKey || e.metaKey)) return;
            const main = [...form.querySelectorAll("#dialogActions button")].filter(b => b.value !== "cancel").pop();
            e.preventDefault();
            if (main && !main.disabled) form.requestSubmit(main);
        });
        form.addEventListener("input", saveDraft);
        form.addEventListener("change", saveDraft);
        $("dialogNotice").addEventListener("click", e => { if (e.target.closest("[data-discard-draft]")) restoreInitial(); });
        // obnovení nebo zavření stránky s rozepsaným formulářem: prohlížeč se zeptá (koncept je uložený i tak)
        window.addEventListener("beforeunload", e => {
            if (formGuard && formGuard.dirty && $("dialog").open) { e.preventDefault(); e.returnValue = ""; }
        });
        // Telefon s otevřenou klávesnicí: okno se posune a zmenší do viditelné části nad klávesnicí, takže tlačítka
        // Uložit / Zrušit (připnutá dole v okně) jsou vidět i u částek, kde číselná klávesnice iPhonu nemá Enter.
        const vv = window.visualViewport;
        if (vv && window.matchMedia("(pointer: coarse)").matches) {
            const fit = () => {
                const dlg = $("dialog");
                const kbd = dlg.open && window.innerHeight - vv.height > 120;
                dlg.classList.toggle("kbd", kbd);
                if (kbd) {
                    dlg.style.setProperty("--vvh", vv.height + "px");
                    dlg.style.setProperty("--vvt", vv.offsetTop + "px");
                }
            };
            vv.addEventListener("resize", fit);
            vv.addEventListener("scroll", fit);
            $("dialog").addEventListener("focusin", () => setTimeout(fit, 350));
        }
        window.addEventListener("offline", () => showOfflineNotice(true));
        window.addEventListener("online", () => showOfflineNotice(false));
        $("dialog").addEventListener("cancel", e => { e.preventDefault(); if (!(dialogResolve && dialogResolve.locked)) closeDialog(null); });
        $("dialog").addEventListener("click", e => {
            // klik na pozadí zavře jen nabídku akcí (formulář se nezavře omylem)
            if (e.target === $("dialog") && $("dialog").classList.contains("sheet")) closeDialog(null);
        });
        $("dialogBody").addEventListener("click", e => {
            const btn = e.target.closest("[data-sheet-action]");
            if (btn) closeDialog(btn.getAttribute("data-sheet-action"));
        });
    }

    function actionSheet(title, entries) {
        const body = `<div class="sheet-list">${entries.map(en => en.sep ? `<hr>` :
            `<button type="button" class="sheet-btn${en.danger ? " danger" : ""}" data-sheet-action="${esc(en.value)}"${en.disabled ? " disabled" : ""}>${esc(en.label)}</button>`).join("")}</div>`;
        return openDialog({ title, body, actions: [{ label: "Zrušit", value: "cancel" }], sheet: true });
    }

    // ------------------------------------------------------------ koncepty rozepsaných formulářů

    /**
     * Ochrana rozepsaného formuláře (volá se hned po openDialog): hodnoty se při každé změně ukládají
     * jako koncept do tohoto zařízení; při dalším otevření stejného formuláře se koncept obnoví.
     * target = "item:<id>" / "new-item:<idKapitoly>" … ; version/original = verze záznamu pro kontrolu
     * souběžných úprav. Vrací stav ochrany: jeho version/original platí pro uložení (u konceptu ze starší
     * verze záznamu se tak při uložení ukáže dialog s rozdíly místo tichého přepsání).
     */
    function guardForm(target, version, original) {
        const b = currentBudget();
        const form = $("dialogForm");
        const key = D.draftKey(store.user && store.user.id, b && b.id, target);
        const initial = formValues(form);
        const g = { key, initial, version, original, dirty: false };
        const draft = drafts.load(key);
        if (draft && D.changed(initial, draft.values)) {
            Object.keys(draft.values).forEach(name => {
                const el = form.elements[name];
                if (el && !el.disabled && el.value !== undefined) el.value = draft.values[name];
            });
            if (draft.version !== undefined) { g.version = draft.version; g.original = draft.original; }
            g.dirty = true;
            const any = form.querySelector("#dialogBody input[name^='src_']");
            if (any) any.dispatchEvent(new Event("input", { bubbles: true })); // přepočítat součet zdrojů
            const when = new Date(draft.savedAt || Date.now());
            const time = when.toLocaleString("cs-CZ", { day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" });
            const stale = version !== undefined && draft.version !== undefined && draft.version !== version
                ? " Záznam mezitím upravil někdo jiný – při uložení uvidíte rozdíly." : "";
            const el = $("dialogNotice");
            el.innerHTML = esc("Obnoveny neuložené změny z " + time + "." + stale) + ` <button type="button" class="link-btn" data-discard-draft>Zahodit změny</button>`;
            el.hidden = false;
        } else if (draft) {
            drafts.remove(key);
        }
        formGuard = g;
        if (store.mode !== "local" && navigator.onLine === false) showOfflineNotice(true);
        return g;
    }

    /** Uloží rozepsané hodnoty otevřeného formuláře jako koncept (nebo koncept smaže, když se nic nezměnilo). */
    function saveDraft() {
        const g = formGuard;
        if (!g || !$("dialog").open) return;
        const values = formValues($("dialogForm"));
        g.dirty = D.changed(g.initial, values);
        if (g.dirty) drafts.save(g.key, { values, version: g.version, original: g.original });
        else drafts.remove(g.key);
    }

    function discardDraft() {
        if (formGuard) drafts.remove(formGuard.key);
    }

    /** Tlačítko „Zahodit změny“ u obnoveného konceptu: vrátí formulář do původního stavu. */
    function restoreInitial() {
        const g = formGuard;
        if (!g) return;
        const form = $("dialogForm");
        Object.keys(g.initial).forEach(name => { const el = form.elements[name]; if (el && !el.disabled) el.value = g.initial[name]; });
        g.version = editing ? editing.version : g.version;
        if (editing) g.original = editing.original;
        drafts.remove(g.key);
        g.dirty = false;
        const any = form.querySelector("#dialogBody input[name^='src_']");
        if (any) any.dispatchEvent(new Event("input", { bubbles: true }));
        $("dialogNotice").hidden = true;
    }

    /** Hláška pro uložení, které selhalo kvůli výpadku spojení (jinak null). */
    function offlineMessage(err) {
        if (store.mode === "local" || !D.isNetworkError(err)) return null;
        return "Jste offline, změna se neuložila." + (formGuard
            ? " Rozepsané hodnoty zůstávají uložené v tomto zařízení – až bude připojení zpět, klikněte znovu na Uložit."
            : " Zkuste to znovu, až bude připojení zpět.");
    }

    /** Při ztrátě / obnovení připojení upozorní v otevřeném formuláři. */
    function showOfflineNotice(offline) {
        if (store.mode === "local" || !formGuard || !$("dialog").open) return;
        const el = $("dialogNotice");
        if (offline) {
            el.textContent = "Jste offline. Rozepsané změny se ukládají v tomto zařízení; uložit je půjde po obnovení připojení.";
            el.dataset.offline = "1";
            el.hidden = false;
        } else if (el.dataset.offline) {
            el.textContent = "Připojení je zpět, změny můžete uložit.";
            delete el.dataset.offline;
        }
    }

    // ------------------------------------------------------------ plovoucí nabídka (pravé tlačítko, ☰)

    const MENU_ICONS = {
        open: '<path d="M7 17 17 7M8 7h9v9"/>',
        edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
        copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/>',
        link: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
        left: '<path d="m15 18-6-6 6-6"/>',
        right: '<path d="m9 18 6-6-6-6"/>',
        sheet: '<rect x="3" y="3" width="18" height="18" rx="2"/><path d="M3 9h18M3 15h18M9 3v18"/>',
        print: '<path d="M6 9V3h12v6"/><rect x="3" y="9" width="18" height="8" rx="2"/><path d="M6 14h12v7H6z"/>',
        download: '<path d="M12 3v12m-5-5 5 5 5-5"/><path d="M4 21h16"/>',
        upload: '<path d="M12 21V9m-5 5 5-5 5 5"/><path d="M4 3h16"/>',
        refresh: '<path d="M21 12a9 9 0 1 1-2.6-6.4L21 8"/><path d="M21 3v5h-5"/>',
        trash: '<path d="M3 6h18M8 6V4h8v2m-9 0 1 14h8l1-14"/>',
        plus: '<path d="M12 5v14M5 12h14"/>',
        settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1Z"/>',
        logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>',
        history: '<path d="M3 12a9 9 0 1 0 2.6-6.4L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>',
        calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/><path d="M12 14v3h3"/>',
        user: '<circle cx="12" cy="8" r="4"/><path d="M4.5 21c.7-4.2 3.7-6.5 7.5-6.5s6.8 2.3 7.5 6.5"/>',
        eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
        bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z"/><path d="M10 21h4"/>',
        lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
        more: '<path d="m14 7-5 5 5 5"/>',
        unlock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.7-1.5"/>',
        help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.2a2.6 2.6 0 0 1 5 .9c0 1.8-2.5 2.3-2.5 3.9"/><path d="M12 17h.01"/>'
    };
    let closeMenu = null; // zavře právě otevřenou plovoucí nabídku
    // tlačítko, jehož stisknutí právě zavřelo jeho nabídku – následné kliknutí ji pak znovu neotevře (přepínač)
    let menuClosedBy = null;
    function menuToggleClosed(btn) {
        const hit = menuClosedBy === btn;
        menuClosedBy = null;
        return hit;
    }

    /**
     * Plovoucí nabídka u kurzoru (styl kontextových menu desktopových aplikací). opts: { x, y, alignRight, minWidth,
     * label, returnFocus }. Vrací Promise s hodnotou vybrané položky, nebo null. Ovládá se i klávesnicí.
     */
    function popupMenu(entries, opts) {
        if (closeMenu) closeMenu(null);
        opts = opts || {};
        const menu = document.createElement("div");
        menu.className = "ctx-menu" + (opts.className ? " " + opts.className : "");
        menu.setAttribute("role", "menu");
        if (opts.label) menu.setAttribute("aria-label", opts.label);
        const itemHtml = en => `<button type="button" role="menuitem" class="ctx-item${en.danger ? " danger" : ""}${en.current ? " current" : ""}${en.muted ? " muted" : ""}" data-menu-value="${esc(en.value)}"${en.disabled ? " disabled" : ""}${en.current ? ` aria-current="true"` : ""}>`
            + (en.icon !== false ? `<svg class="ctx-icon" viewBox="0 0 24 24" aria-hidden="true">${MENU_ICONS[en.icon] || ""}</svg>` : "") + `<span>${esc(en.label)}</span></button>`;
        // en.actions = ikonová tlačítka řádku: [{ value, icon, label, disabled }]; disabled = jen značka (např. zámek).
        // Tlačítka jsou schovaná v liště, kterou šipka na konci řádku vysune doleva (myší najetím, dotykem klepnutím).
        const svg = name => `<svg class="ctx-icon" viewBox="0 0 24 24" aria-hidden="true">${MENU_ICONS[name] || ""}</svg>`;
        const markHtml = a => `<span class="ctx-act ctx-mark" title="${esc(a.label)}" role="img" aria-label="${esc(a.label)}">${svg(a.icon)}</span>`;
        const actHtml = a => `<button type="button" role="menuitem" class="ctx-item ctx-act" data-menu-value="${esc(a.value)}" title="${esc(a.label)}" aria-label="${esc(a.label)}" tabindex="-1">${svg(a.icon)}</button>`;
        const rowHtml = en => {
            const acts = en.actions.filter(a => !a.disabled);
            if (!acts.length) return `<div class="ctx-row">${itemHtml(en)}${en.actions.map(markHtml).join("")}</div>`;
            return `<div class="ctx-row ctx-slide">${itemHtml(en)}`
                + `<button type="button" role="menuitem" class="ctx-item ctx-more" aria-haspopup="true" aria-expanded="false" title="Akce: ${esc(en.label)}" aria-label="Akce: ${esc(en.label)}">${svg("more")}</button>`
                + `<div class="ctx-tray" role="group" aria-label="Akce: ${esc(en.label)}">${acts.map(actHtml).join("")}</div></div>`;
        };
        // opts.header = { title, subtitle }: záhlaví nabídky (např. přihlášený uživatel a jeho role), nedá se vybrat
        const headHtml = opts.header ? `<div class="ctx-head" role="presentation"><div class="ctx-head-title">${esc(opts.header.title)}</div>`
            + (opts.header.subtitle ? `<div class="ctx-head-sub">${esc(opts.header.subtitle)}</div>` : "") + `</div>` : "";
        menu.innerHTML = headHtml + entries.map(en => en.sep ? `<div class="ctx-sep" role="separator"></div>`
            : en.actions && en.actions.length ? rowHtml(en)
            : itemHtml(en)).join("");
        document.body.appendChild(menu);
        // rozbalovací seznam aspoň tak široký jako tlačítko, které ho otevřelo
        if (opts.minWidth && menu.offsetWidth < opts.minWidth) menu.style.minWidth = Math.ceil(opts.minWidth) + "px";

        // umístění: u kurzoru, ale vždy celé na obrazovce (případně překlopit nahoru/doleva)
        const vw = document.documentElement.clientWidth, vh = window.innerHeight, m = 8;
        const w = menu.offsetWidth, h = menu.offsetHeight;
        let x = opts.alignRight ? opts.x - w : opts.x, y = opts.y;
        if (x + w > vw - m) x = Math.max(m, (opts.alignRight ? vw - m : opts.x) - w);
        if (y + h > vh - m) y = Math.max(m, opts.y - h);
        menu.style.left = Math.max(m, x) + "px";
        menu.style.top = Math.max(m, y) + "px";
        menu.style.transformOrigin = (x < opts.x ? "right " : "left ") + (y < opts.y ? "bottom" : "top");

        // tlačítka v zasunuté liště se při ovládání šipkami přeskakují
        const items = () => Array.from(menu.querySelectorAll(".ctx-item:not(:disabled)"))
            .filter(b => !b.closest(".ctx-tray") || b.closest(".ctx-row.open"));
        const setOpen = (row, open, focus) => {
            menu.querySelectorAll(".ctx-row.open").forEach(r => { if (r !== row || !open) {
                r.classList.remove("open");
                r.querySelector(".ctx-more").setAttribute("aria-expanded", "false");
                r.querySelectorAll(".ctx-tray .ctx-item").forEach(b => b.setAttribute("tabindex", "-1"));
            } });
            if (!row || !open) return;
            row.classList.add("open");
            row.querySelector(".ctx-more").setAttribute("aria-expanded", "true");
            row.querySelectorAll(".ctx-tray .ctx-item").forEach(b => b.removeAttribute("tabindex"));
            if (focus) row.querySelector(".ctx-tray .ctx-item").focus({ preventScroll: true });
        };
        // myš: najetí na šipku lištu vysune, odjetí z řádku ji zase zasune
        menu.querySelectorAll(".ctx-slide").forEach(row => {
            row.querySelector(".ctx-more").addEventListener("pointerenter", e => { if (e.pointerType === "mouse") setOpen(row, true); });
            row.addEventListener("pointerleave", e => { if (e.pointerType === "mouse") setOpen(row, false); });
        });
        // jedno zvýraznění pro myš i klávesnici: položka pod kurzorem dostane i fokus
        const activate = btn => {
            menu.querySelectorAll(".ctx-item.active").forEach(x => { if (x !== btn) x.classList.remove("active"); });
            if (btn) { btn.classList.add("active"); if (document.activeElement !== btn) btn.focus({ preventScroll: true }); }
        };
        menu.addEventListener("pointermove", e => {
            const btn = e.target.closest(".ctx-item");
            if (btn && !btn.disabled) activate(btn);
        });
        menu.addEventListener("pointerleave", () => activate(null));
        menu.addEventListener("focusin", e => { if (e.target.classList.contains("ctx-item")) activate(e.target); });
        return new Promise(resolve => {
            const onDown = e => {
                if (menu.contains(e.target)) return;
                menuClosedBy = opts.returnFocus && opts.returnFocus.contains(e.target) ? opts.returnFocus : null;
                if (menuClosedBy) { const by = menuClosedBy; setTimeout(() => { if (menuClosedBy === by) menuClosedBy = null; }, 1000); }
                done(null);
            };
            const onKey = e => {
                const list = items(), i = list.indexOf(document.activeElement);
                const row = document.activeElement && document.activeElement.closest(".ctx-slide");
                if (e.key === "Escape" && row && row.classList.contains("open")) { e.preventDefault(); setOpen(row, false); row.querySelector(".ctx-more").focus(); }
                else if (e.key === "ArrowLeft" && row && !row.classList.contains("open")) { e.preventDefault(); setOpen(row, true, true); }
                else if (e.key === "ArrowRight" && row && row.classList.contains("open")) { e.preventDefault(); setOpen(row, false); row.querySelector(".ctx-more").focus(); }
                else if (e.key === "Escape") { e.preventDefault(); done(null, true); }
                else if (e.key === "ArrowDown") { e.preventDefault(); (list[i + 1] || list[0]).focus(); }
                else if (e.key === "ArrowUp") { e.preventDefault(); (list[i - 1] || list[list.length - 1]).focus(); }
                else if (e.key === "Home") { e.preventDefault(); list[0].focus(); }
                else if (e.key === "End") { e.preventDefault(); list[list.length - 1].focus(); }
                else if (e.key === "Tab") done(null);
            };
            const onAway = () => done(null);
            const onScroll = e => { if (!menu.contains(e.target)) done(null); };
            function done(value, refocus) {
                if (closeMenu !== done) return;
                closeMenu = null;
                document.removeEventListener("pointerdown", onDown, true);
                document.removeEventListener("keydown", onKey, true);
                window.removeEventListener("resize", onAway);
                window.removeEventListener("blur", onAway);
                window.removeEventListener("scroll", onScroll, true);
                menu.remove();
                if (refocus && opts.returnFocus) opts.returnFocus.focus();
                resolve(value);
            }
            closeMenu = done;
            menu.addEventListener("click", e => {
                const btn = e.target.closest(".ctx-item");
                if (btn && btn.classList.contains("ctx-more")) { // šipka: vysunout lištu (dotyk, klávesnice)
                    const row = btn.closest(".ctx-row");
                    setOpen(row, e.detail === 0 || !row.classList.contains("open"), e.detail === 0);
                    return;
                }
                if (btn && !btn.disabled) done(btn.getAttribute("data-menu-value"));
            });
            menu.addEventListener("contextmenu", e => e.preventDefault());
            // posluchače až po doběhnutí události, která nabídku otevřela
            setTimeout(() => {
                if (closeMenu !== done) return;
                document.addEventListener("pointerdown", onDown, true);
                document.addEventListener("keydown", onKey, true);
                window.addEventListener("resize", onAway);
                window.addEventListener("blur", onAway);
                window.addEventListener("scroll", onScroll, true);
            }, 0);
            const first = items()[0];
            if (first) { first.focus({ preventScroll: true }); if (!opts.keyboard) first.classList.remove("active"); }
        });
    }

    function confirmDialog(title, text, okLabel, danger) {
        return openDialog({
            title, body: `<p>${text}</p>`,
            actions: [{ label: "Zrušit", value: "cancel" }, { label: okLabel || "OK", value: "ok", cls: danger ? "btn-danger" : "btn-primary" }]
        }).then(v => v === "ok");
    }

    function field(name, label, value, opts) {
        opts = opts || {};
        const id = "f_" + name;
        const attrs = [
            `id="${id}"`, `name="${name}"`, `value="${esc(value)}"`,
            opts.number ? `inputmode="decimal" autocomplete="off"` : "",
            `enterkeyhint="done"`, // klávesnice telefonu: tlačítko Hotovo potvrdí formulář (číselná klávesnice iPhonu ho nemá)
            opts.type ? "" : "",
            opts.required ? "required" : "",
            opts.maxlength ? `maxlength="${opts.maxlength}"` : "",
            opts.placeholder ? `placeholder="${esc(opts.placeholder)}"` : "",
            opts.autocomplete ? `autocomplete="${opts.autocomplete}"` : "",
            opts.disabled ? `disabled title="${esc(opts.title || "Nemáte oprávnění toto pole měnit")}"` : ""
        ].join(" ");
        if (opts.textarea) return `<label class="field" for="${id}"><span>${esc(label)}</span><textarea id="${id}" name="${name}" rows="2"${opts.disabled ? " disabled" : ""}>${esc(value)}</textarea></label>`;
        return `<label class="field" for="${id}"><span>${esc(label)}</span><input type="${opts.type || "text"}" ${attrs}></label>`;
    }

    function formValues(form) {
        const out = {};
        new FormData(form).forEach((v, k) => { out[k] = typeof v === "string" ? v.trim() : v; });
        return out;
    }

    /** Po načtení změn od jiného uživatele upozorní v otevřeném formuláři, že se záznam změnil. */
    function checkEditingStale() {
        if (!editing || !$("dialog").open) return;
        const b = currentBudget();
        const f = b && (editing.kind === "item" ? M.findItem(b, editing.id) : M.findChapter(b, editing.id));
        const current = f && (editing.kind === "item" ? f.item : f.chapter);
        let text = "";
        if (!current) text = "Pozor: tento záznam mezitím smazal jiný uživatel.";
        else if (current.version !== editing.version) text = "Pozor: tento záznam mezitím upravil jiný uživatel. Při uložení uvidíte rozdíly.";
        if (text) {
            $("dialogNotice").textContent = text;
            $("dialogNotice").hidden = false;
        }
    }

    // ------------------------------------------------------------ konflikty souběžných úprav

    function fmtTime(iso) {
        if (!iso) return "";
        try { return new Date(iso).toLocaleString("cs-CZ"); } catch (e) { return ""; }
    }

    /**
     * Ukáže rozdíl mezi hodnotami uživatele a aktuálním stavem v databázi.
     * rows: [[popisek, aktuální, vaše]]. Vrací "overwrite" nebo null.
     */
    function conflictDialog(what, current, rows) {
        if (!current) {
            return openDialog({
                title: what + " byla mezitím smazána",
                body: `<p>${what} mezitím smazal jiný uživatel, vaše změny se neuložily.</p>`,
                actions: [{ label: "Rozumím", value: "cancel", cls: "btn-primary" }]
            });
        }
        const table = `<table class="diff"><thead><tr><th></th><th>Aktuálně v databázi</th><th>Vaše změna</th></tr></thead><tbody>
            ${rows.map(r => `<tr><th>${esc(r[0])}</th><td>${esc(r[1])}</td><td>${esc(r[2])}</td></tr>`).join("")}</tbody></table>`;
        return openDialog({
            title: "Souběžná úprava",
            body: `<p>${what} mezitím upravil jiný uživatel${current.updatedAt ? " (" + esc(fmtTime(current.updatedAt)) + ")" : ""} a změnil stejná pole jako vy. Vaše změny zatím <b>nebyly uloženy</b>.</p>${table}
                   <p class="muted small">Ostatní pole, která jste neměnili, zůstanou podle aktuálního stavu.</p>`,
            actions: [{ label: "Ponechat aktuální", value: "cancel" }, { label: "Přepsat mými hodnotami", value: "overwrite", cls: "btn-danger" }]
        });
    }

    const ITEM_FIELDS = [["name", "Název"], ["allocated", "Alokováno"], ["spent", "Vyčerpáno"], ["note", "Poznámka"], ["sources", "Vyčerpáno podle zdrojů"]];
    const CHAPTER_FIELDS = [["name", "Název"]];

    /** Pole položky včetně vlastních sloupců její hlavní kapitoly (hodnota sloupce = pole „x_<id>“). */
    function itemFields(cols) {
        return ITEM_FIELDS.concat(cols.map(c => ["x_" + c.id, c.name]));
    }

    function flatItem(it) {
        const o = { name: it.name, allocated: it.allocated, spent: it.spent, note: it.note, version: it.version, updatedAt: it.updatedAt };
        if (it.sources !== undefined) o.sources = Object.assign({}, it.sources);
        Object.keys(it.extra || {}).forEach(k => { o["x_" + k] = it.extra[k]; });
        return o;
    }

    /** Z hodnot formuláře (nebo sloučených polí) udělá data položky s extra = { idSloupce: text }. */
    function toItemData(flat, cols) {
        const extra = {};
        cols.forEach(c => {
            const v = flat["x_" + c.id];
            if (v !== undefined && v !== null && String(v).trim() !== "") extra[c.id] = String(v).trim();
        });
        const data = { name: flat.name, allocated: flat.allocated, spent: flat.spent, note: flat.note, extra };
        if (flat.sources !== undefined) data.sources = flat.sources; // bez rozpadu se čerpání po zdrojích nemění
        return data;
    }
    const isAmount = k => k === "allocated" || k === "spent";
    /** Čerpání po zdrojích jako porovnatelný text a jako čitelný seznam. */
    const sourcesKey = v => v ? JSON.stringify(Object.keys(v).filter(k => M.toNumber(v[k])).sort().map(k => [k, M.toNumber(v[k])])) : "";
    function sourcesText(v) {
        const b = currentBudget();
        const names = new Map((b ? M.sourceList(b) : []).map(x => [x.id, x.number + " " + x.name]));
        const parts = Object.keys(v || {}).filter(k => M.toNumber(v[k])).map(k => (names.get(k) || "zdroj") + ": " + money(M.toNumber(v[k])));
        return parts.join(", ") || "žádné";
    }
    const norm = (k, v) => k === "sources" ? sourcesKey(v) : isAmount(k) ? M.toNumber(v) : String(v === null || v === undefined ? "" : v);
    const show = (k, v) => k === "sources" ? sourcesText(v) : isAmount(k) ? money(M.toNumber(v)) : String(v || "");

    /**
     * Sloučení souběžných úprav: vezme aktuální stav z databáze a přepíše jen pole, která uživatel
     * skutečně změnil. Když jiný uživatel měnil jiná pole, uloží se bez ptaní; kolize stejného pole
     * se ukáže a uživatel rozhodne.
     */
    async function resolveConflict(what, fields, err, original, values, save) {
        const c = err.current;
        render();
        if (!c) { await conflictDialog(what, null, []); return; }
        // pole, která formulář neobsahoval (např. údaj bez názvu v kapitole), se berou jako nezměněná
        const mine = fields.filter(([k]) => values[k] !== undefined && norm(k, values[k]) !== norm(k, original[k]));
        const merged = {};
        fields.forEach(([k]) => { merged[k] = c[k]; });
        mine.forEach(([k]) => { merged[k] = values[k]; });
        const clashes = mine.filter(([k]) => norm(k, c[k]) !== norm(k, original[k]) && norm(k, c[k]) !== norm(k, values[k]));
        if (!clashes.length) {
            await runSafe("Uloženo a sloučeno se souběžnou změnou jiného uživatele", () => save(merged, c.version));
            return;
        }
        const rows = clashes.map(([k, label]) => [label, show(k, c[k]), show(k, values[k])]);
        const choice = await conflictDialog(what, c, rows);
        if (choice === "overwrite") {
            await runSafe((what === "Položku" ? "Položka" : "Kapitola") + " uložena (vaše hodnoty mají přednost)", () => save(merged, c.version));
        }
    }

    function handleItemConflict(err, itemId, values, original) {
        const f = M.findItem(currentBudget(), itemId);
        const cols = f ? f.chapterInfo.root.columns || [] : [];
        const flatErr = { current: err.current ? flatItem(err.current) : null };
        return resolveConflict("Položku", itemFields(cols), flatErr, original, values,
            (data, version) => {
                // rozpad čerpání se posílá jen tehdy, když ho uživatel v okně měnil (jinak se nemění)
                if (values.sources === undefined) delete data.sources;
                return store.updateItem(currentBudget(), itemId, toItemData(data, cols), version);
            });
    }

    function handleChapterConflict(err, chapterId, values, original) {
        return resolveConflict("Kapitolu", CHAPTER_FIELDS, err, original, values,
            (data, version) => store.updateChapter(currentBudget(), chapterId, data, version));
    }

    /** Zavře formulář a nechá konflikt vyřešit v samostatném dialogu. */
    function deferConflict(err, handler) {
        const e = new Error(err.message);
        e.handled = true;
        setTimeout(handler, 0);
        return e;
    }

    // ------------------------------------------------------------ akce: položky

    /**
     * Ukázat v okně položky čerpání po zdrojích? Jen u výdajů, s právem k zobrazení a když jsou data načtená
     * (u nové položky jen s právem čerpání měnit).
     */
    function showsSources(item, kind, rights) {
        if (kind !== "expense" || rights.hidden.has("spent") || !M.canViewSpending(rights)) return false;
        return item ? item.sources !== undefined : rights.spending === "edit";
    }

    /** Částka do pole formuláře: "1 234,50" (s haléři; mezery při ukládání toNumber ignoruje); nula = prázdné pole. */
    const amt = n => n ? fmtMoney.format(Number(n)) : "";
    const round2 = n => Math.round(n * 100) / 100;

    /** Pole čerpáno: { pair: pole vedle naplánováno, block: blok pod ním }. */
    function spentFields(item, kind, r, label) {
        if (r.hidden.has("spent")) return { pair: "", block: "" };
        const b = currentBudget();
        if (showsSources(item, kind, r)) {
            // kdo čerpání nesmí zadávat, pole v okně položky vůbec nevidí (ani zamčená)
            if (r.spending !== "edit") return { pair: "", block: "" };
            const list = M.sourceList(b);
            const srcs = (item && item.sources) || {};
            const other = item ? round2(item.spent - M.sourcesSum(item)) : 0;
            const rows = list.map(x => field("src_" + x.id, x.number + " " + (x.name || "(bez názvu)"), amt(srcs[x.id]), { number: true, placeholder: "0" }));
            if (other || !list.length) rows.push(field("src_other", "Bez určení zdroje", amt(other), { number: true, placeholder: "0" }));
            return {
                pair: "",
                block: `<fieldset class="sources"><legend>Vyčerpáno podle zdrojů (Kč)</legend>
                    <div class="field-grid">${rows.join("")}</div>
                    <p class="sources-total">Vyčerpáno celkem: <b data-sources-total>${money(item ? item.spent : 0)}</b></p>
                    ${list.length ? "" : `<p class="hint">Rozpočet zatím nemá žádný zdroj financování (položku ve zdrojích).</p>`}
                </fieldset>`
            };
        }
        // čerpáno zdroje se ručně nezadává (součet čerpání výdajů z tohoto zdroje), v okně se nezobrazuje
        if (kind === "income") return { pair: "", block: "" };
        if (!r.spent) return { pair: "", block: "" };
        return { pair: field("spent", label, item ? amt(item.spent) : "", { number: true, placeholder: "0" }), block: "" };
    }

    /** Hodnoty polí čerpání z formuláře převede na spent (+ sources u čerpání po zdrojích). */
    function applySpentFields(v, item, kind, rights) {
        const bad = x => x !== undefined && x !== "" && (!M.isValidNumber(x) || M.toNumber(x) < 0);
        if (showsSources(item, kind, rights)) {
            const list = M.sourceList(currentBudget());
            if (rights.spending === "edit") {
                if (list.some(x => bad(v["src_" + x.id])) || bad(v.src_other)) throw new Error("Čerpání ze zdroje musí být nezáporné číslo (např. 12 500 nebo 1250,50).");
                const sources = {};
                list.forEach(x => { const n = M.toNumber(v["src_" + x.id]); if (n) sources[x.id] = n; });
                const other = v.src_other !== undefined ? M.toNumber(v.src_other) : (item ? item.spent - M.sourcesSum(item) : 0);
                v.sources = M.cleanSources(sources);
                v.spent = round2(other + M.sourcesSum({ sources: v.sources }));
            } else {
                delete v.spent;
            }
            list.forEach(x => { delete v["src_" + x.id]; });
            delete v.src_other;
        } else if (kind === "income") {
            delete v.spent; // čerpáno zdroje dopočítá aplikace i databáze
        }
        return v;
    }

    /** V otevřeném okně položky průběžně sčítá čerpání po zdrojích. */
    function wireSourcesTotal() {
        const total = document.querySelector("#dialogBody [data-sources-total]");
        if (!total) return;
        const body = $("dialogBody");
        const update = () => {
            let sum = 0, ok = true;
            body.querySelectorAll("input[name^='src_']").forEach(x => {
                if (!M.isValidNumber(x.value)) ok = false; else sum += M.toNumber(x.value);
            });
            total.textContent = ok ? money(round2(sum)) : "–";
        };
        body.addEventListener("input", e => { if (e.target.name && e.target.name.startsWith("src_")) update(); });
    }

    /**
     * Formulář položky podle práv: pole, která uživatel nesmí měnit, jsou zamčená; skryté sloupce
     * ve formuláři nejsou (jejich hodnoty doplní lockedValues z původní položky).
     */
    function itemForm(item, cols, kind, rights) {
        const r = rights || M.FULL_RIGHTS;
        const a = ["Alokováno (Kč)", "Vyčerpáno (Kč)"];
        const visible = cols.filter(c => !r.hidden.has(c.id));
        const spent = spentFields(item, kind, r, a[1]);
        const amounts = [
            r.hidden.has("allocated") ? "" : field("allocated", a[0], item ? amt(item.allocated) : "", { number: true, placeholder: "0", disabled: !r.allocated }),
            spent.pair
        ].filter(Boolean);
        const locked = !r.allocated || !r.note || !r.extra || !r.structure;
        return field("name", "Název položky", item ? item.name : "", { required: true, maxlength: 300, disabled: !r.structure })
            + (amounts.length ? `<div class="field-pair">${amounts.join("")}</div>` : "")
            + spent.block
            + (visible.length ? `<div class="field-grid">${visible.map(c => columnField(c, item ? item.extra[c.id] || "" : "", !r.extra)).join("")}</div>` : "")
            // Poznámka je vždy poslední, i za vlastními sloupci
            + (r.hidden.has("note") ? "" : field("note", "Poznámka", item ? item.note : "", { textarea: true, disabled: !r.note }))
            + (locked && M.canEditAnyField(r) ? `<p class="hint">Zamčená pole smí v této kapitole měnit jen správce rozpočtu nebo administrátor.</p>` : "");
    }

    const CALENDAR_ICON = '<svg class="line-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15.5" rx="2"/><path d="M3.5 10h17M8 3v4M16 3v4"/></svg>';

    /** Textové pole data s tlačítkem vysouvacího kalendáře (datum jde napsat ručně i vybrat). */
    function dateInput(name, value, label, disabled, placeholder, year) {
        const id = "f_" + name;
        // termín bez roku: kalendář nabídne jen rok rozpočtu
        const span = year ? ` min="${year}-01-01" max="${year}-12-31" data-year="${year}"` : "";
        return `<span class="date-field"><input type="text" id="${id}" name="${name}" value="${esc(value)}" inputmode="numeric" autocomplete="off"
                placeholder="${esc(placeholder || "d. m. rrrr")}" maxlength="20" aria-label="${esc(label)}"${disabled ? ` disabled title="Nemáte oprávnění toto pole měnit"` : ""}>
            <span class="date-pick${disabled ? " disabled" : ""}" data-tip="Vybrat z kalendáře">${CALENDAR_ICON}<input type="date" tabindex="-1" data-date-for="${id}"${span}
                aria-label="${esc(label)} – vybrat z kalendáře"${disabled ? " disabled" : ""}></span></span>`;
    }

    /** Pole vlastního sloupce v okně položky podle typu (text, číslo, měna, datum, termín od–do). */
    function columnField(c, value, disabled) {
        const name = "x_" + c.id;
        const kind = M.columnKind(c);
        if (kind === "date") {
            return `<label class="field" for="f_${name}"><span>${esc(c.name)}</span>${dateInput(name, M.formatDate(value), c.name, disabled)}</label>`;
        }
        if (kind === "range") {
            const r = M.splitRange(value);
            const year = M.isNoYearRange(c) && ui.year ? ui.year : null;
            // termín bez roku z jiného roku (např. po přejmenování roku) nabídnout ve stejný den a měsíc roku rozpočtu
            const show = iso => year ? M.formatDate(M.parseDate(+iso.slice(8) + ". " + +iso.slice(5, 7) + ".", year) || iso) : M.formatDate(iso);
            const from = r ? show(r.from) : value, to = r ? show(r.to) : "";
            const ph = year ? " d. m. " + year : " d. m. rrrr";
            return `<div class="field field-range"><span>${esc(c.name)}</span><div class="range-pair">
                ${dateInput(name, from, c.name + " od", disabled, "od" + ph, year)}<span class="range-sep" aria-hidden="true">–</span>${dateInput(name + "__to", to, c.name + " do", disabled, "do" + ph, year)}</div>`
                + (year ? `<p class="hint">V tabulce se ukazuje bez roku, proto jen data z roku ${year}.</p>` : "") + `</div>`;
        }
        if (kind === "currency") {
            const cur = M.columnCurrency(c);
            const label = c.name.toUpperCase().indexOf(cur) >= 0 ? c.name : c.name + " (" + cur + ")";
            return field(name, label, value, { maxlength: 200, number: true, disabled });
        }
        return field(name, c.name + (kind === "number" ? " (číslo)" : ""), value, { maxlength: 200, number: kind === "number", disabled });
    }

    /**
     * Hodnoty vlastních sloupců z formuláře převede do uložené podoby: datum „1. 3. 2026“ → „2026-03-01“,
     * termín z polí od/do → „2026-03-01/2026-03-05“. Zamčená pole (ve formuláři chybí) nechá být.
     */
    function columnInputs(v, cols) {
        cols.forEach(c => {
            const k = "x_" + c.id, kind = M.columnKind(c);
            if (kind === "range") {
                const to = v[k + "__to"];
                delete v[k + "__to"];
                if (v[k] === undefined) return;
                try { v[k] = M.parseRange(v[k], to || "", ui.year); } catch (e) { throw new Error("Sloupec „" + c.name + "“: " + e.message); }
                M.checkRangeYear(c, v[k], ui.year);
            } else if (v[k] !== undefined && v[k] !== "") {
                v[k] = M.normalizeColumnValue(c, v[k], ui.year);
            }
        });
        return v;
    }

    /** Tlačítka kalendáře u polí data: otevřou nabídku data a vybrané datum zapíšou do textového pole. */
    function wireDatePickers() {
        const body = $("dialogBody");
        body.querySelectorAll("input[data-date-for]").forEach(picker => {
            const text = $(picker.getAttribute("data-date-for"));
            if (!text) return;
            const sync = () => {
                const d = M.parseDate(text.value, ui.year);
                const yr = picker.getAttribute("data-year"); // termín bez roku: jen rok rozpočtu
                const lo = yr ? yr + "-01-01" : "";
                picker.value = d || "";
                // u konce termínu nabídnout kalendář od začátku termínu
                if (text.name.endsWith("__to")) {
                    const from = body.querySelector(`[name="${text.name.slice(0, -4)}"]`);
                    const f = from ? M.parseDate(from.value, ui.year) : "";
                    const min = f && f > lo ? f : lo;
                    if (min) picker.min = min; else picker.removeAttribute("min");
                    if (!d && f) picker.value = f;
                }
                // prázdné pole nechat prázdné: Safari na Macu kalendář s hodnotou nastavenou až při kliknutí neotevře;
                // rok rozpočtu ohlídá min/max. Datum z jiného roku kalendář přesune na začátek roku rozpočtu.
                if (yr && picker.value && picker.value.slice(0, 4) !== yr) picker.value = picker.min || lo;
            };
            picker.addEventListener("focus", sync);
            picker.addEventListener("pointerdown", sync);
            picker.addEventListener("click", e => {
                if (typeof picker.showPicker === "function") {
                    try { e.preventDefault(); picker.showPicker(); } catch (err) { /* prohlížeč otevře vlastní nabídku */ }
                }
            });
            picker.addEventListener("change", () => {
                if (!picker.value) return;
                text.value = M.formatDate(picker.value);
                text.dispatchEvent(new Event("input", { bubbles: true }));
                // u začátku termínu bez konce rovnou nabídnout konec
                const toEl = body.querySelector(`[name="${text.name}__to"]`);
                if (toEl && !toEl.value) toEl.value = text.value, toEl.dispatchEvent(new Event("input", { bubbles: true }));
            });
            text.addEventListener("blur", () => {
                const d = M.parseDate(text.value, ui.year);
                if (d) text.value = M.formatDate(d); // „1.3.“ → „1. 3. 2026“
            });
        });
    }

    /** Doplní hodnoty zamčených a skrytých polí z původní položky (u nové položky výchozí hodnoty). */
    function lockedValues(v, item, cols, rights) {
        const orig = item ? flatItem(item) : { name: "", allocated: 0, spent: 0, note: "" };
        const keep = (k, allowed, hidden) => { if (!allowed || hidden || v[k] === undefined) v[k] = orig[k] === undefined ? "" : orig[k]; };
        keep("name", rights.structure, false);
        keep("allocated", rights.allocated, rights.hidden.has("allocated"));
        keep("spent", rights.spent, rights.hidden.has("spent"));
        keep("note", rights.note, rights.hidden.has("note"));
        cols.forEach(c => keep("x_" + c.id, rights.extra, rights.hidden.has(c.id)));
        if (!(rights.spending === "edit" && !rights.hidden.has("spent"))) delete v.sources;
        return v;
    }

    function validateItemValues(v, cols) {
        if (!v.name) throw new Error("Vyplňte název položky.");
        if (!M.isValidNumber(v.allocated) || !M.isValidNumber(v.spent)) throw new Error("Částka musí být číslo (např. 12 500 nebo 1250,50).");
        cols.forEach(c => {
            const x = v["x_" + c.id];
            if (M.isSumColumn(c) && x && !M.isValidNumber(x)) throw new Error("Sloupec „" + c.name + "“ musí obsahovat číslo.");
        });
    }

    function addItemDialog(chapterId, position) {
        const b = currentBudget();
        const f = M.findChapter(b, chapterId);
        if (!f) return;
        const cols = f.root.columns || [];
        const rights = store.chapterRights(b, f.root.id);
        if (!rights.structure) return;
        const r = Object.assign({}, rights, { structure: true });
        openDialog({
            title: "Nová položka v kapitole " + f.number,
            body: itemForm(null, cols, f.kind, r),
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Přidat", value: "ok", cls: "btn-primary" }],
            onSubmit: async (_, form) => {
                const v = lockedValues(applySpentFields(columnInputs(formValues(form), cols), null, f.kind, r), null, cols, r);
                validateItemValues(v, cols);
                await run("Přidána položka „" + v.name + "“", () => store.addItem(currentBudget(), chapterId, toItemData(v, cols), position));
            }
        });
        wireSourcesTotal();
        wireDatePickers();
        guardForm("new-item:" + chapterId);
    }

    function editItemDialog(itemId) {
        const b = currentBudget();
        const f = M.findItem(b, itemId);
        if (!f) return;
        const original = flatItem(f.item);
        const kind = f.chapterInfo.kind;
        const cols = f.chapterInfo.root.columns || [];
        const rights = store.chapterRights(b, f.chapterInfo.root.id);
        if (!M.canEditAnyField(rights)) return; // bez práva úprav (i v uzavřeném roce) se okno neotevírá
        if (M.isItemLocked(b, itemId)) { toast("Položka je zamčená – je jen pro čtení."); return; }
        openDialog({
            title: "Položka " + M.itemNumber(f.chapterInfo, f.chapter, f.index),
            body: itemForm(f.item, cols, kind, rights),
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Uložit", value: "ok", cls: "btn-primary" }],
            onSubmit: async (_, form) => {
                const v = lockedValues(applySpentFields(columnInputs(formValues(form), cols), f.item, kind, rights), f.item, cols, rights);
                validateItemValues(v, cols);
                try {
                    await run("Upravena položka „" + v.name + "“", () => store.updateItem(currentBudget(), itemId, toItemData(v, cols), g.version));
                } catch (e) {
                    if (isConflict(e)) throw deferConflict(e, () => handleItemConflict(e, itemId, v, g.original));
                    throw e;
                }
            }
        });
        wireSourcesTotal();
        wireDatePickers();
        const g = guardForm("item:" + itemId, f.item.version, original);
        editing = { kind: "item", id: itemId, version: f.item.version, original };
    }

    // ------------------------------------------------------------ historie změn: panel historie (databázový režim)

    const hasHistory = () => !!store.hasHistory;
    const BELL_TABS = [
        { id: "new", label: "Novinky", icon: "new" },
        { id: "budget", label: "Rozpočet", icon: "budget" },
        { id: "all", label: "Vše", icon: "history" },
        { id: "users", label: "Uživatelé", icon: "users", admin: true }
    ];
    // jednoduché obrysové ikony (barva podle textu)
    const LINE_ICONS = {
        chart: '<path d="M4 4v16h16"/><path d="M8 16v-4M12 16V8M16 16v-6"/>',
        calendar: '<rect x="3" y="5" width="18" height="16" rx="2"/><path d="M3 10h18M8 3v4M16 3v4"/><path d="M12 14v3h3"/>',
        history: '<path d="M3 12a9 9 0 1 0 2.6-6.4L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>',
        new: '<circle cx="12" cy="12" r="9"/><path d="M12 8v4"/><path d="M12 16h.01"/>',
        budget: '<path d="M6 3h9l3 3v15H6z"/><path d="M9 10h6M9 14h6M9 18h4"/>',
        users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.6-3.6 3.2-5.5 6.5-5.5s5.9 1.9 6.5 5.5"/><path d="M16 4.6a3.5 3.5 0 0 1 0 6.8M18 14.8c1.9.8 3.1 2.5 3.5 5.2"/>',
        shield: '<path d="M12 3 4.5 6v5.5c0 4.6 3.2 8.4 7.5 9.5 4.3-1.1 7.5-4.9 7.5-9.5V6z"/><path d="m9 12 2 2 4-4"/>',
        tag: '<path d="M3 12V4a1 1 0 0 1 1-1h8l9 9-9 9z"/><circle cx="7.5" cy="7.5" r="1.5"/>',
        sliders: '<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>',
        user: '<circle cx="12" cy="8" r="4"/><path d="M4.5 21c.7-4.2 3.7-6.5 7.5-6.5s6.8 2.3 7.5 6.5"/>',
        eye: '<path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
        bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l2 2H4z"/><path d="M10 21h4"/>',
        lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
        pencil: '<path d="M4 20h4L19 9a2.8 2.8 0 0 0-4-4L4 16z"/><path d="m13.5 6.5 4 4"/>',
        layers: '<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/>',
        unfold: '<path d="m7 15 5 5 5-5"/><path d="m7 9 5-5 5 5"/>',
        fold: '<path d="m7 20 5-5 5 5"/><path d="m7 4 5 5 5-5"/>',
        help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9.2a2.6 2.6 0 0 1 5 .9c0 1.8-2.5 2.3-2.5 3.9"/><path d="M12 17h.01"/>',
        play: '<circle cx="12" cy="12" r="9"/><path d="m10 8.5 5 3.5-5 3.5z"/>'
    };
    const lineIcon = (name, cls) => `<svg class="${cls || "line-icon"}" viewBox="0 0 24 24" aria-hidden="true">${LINE_ICONS[name]}</svg>`;
    // stav panelu; Novinky jsou připravené i pro pozdější upozornění (jiný zdroj záznamů, stejný seznam)
    const bell = { open: false, tab: "new", budgetCode: null, lists: {}, unread: 0, seen: false };

    const HISTORY_AMOUNTS = new Set(["allocated", "spent"]);
    const isHistoryAmount = e => HISTORY_AMOUNTS.has(e.field) || (e.field || "").startsWith("source:");

    /** Hodnota záznamu historie jako text pro člověka. */
    function historyValue(e, v, b) {
        if (isHistoryAmount(e)) return money(Number(v) || 0);
        let t = v === null || v === undefined ? "" : String(v);
        const fc = t && b && (e.field || "").startsWith("extra:") ? M.findColumn(b, e.field.slice(6)) : null;
        if (fc) t = M.formatColumnValue(fc.column, t, true);
        if (!t) return "(prázdné)";
        return "„" + (t.length > 80 ? t.slice(0, 79) + "…" : t) + "“";
    }
    /** Porovnatelná hodnota (částky jako čísla, texty bez mezer na okrajích). */

    /** Rozpočet záznamu v načteném roce (jen tam jde položku najít a vrátit), jinak null. */
    function historyBudget(e) {
        const info = e.budgets;
        if (!info || info.year !== ui.year) return null;
        return M.getBudget(state(), info.year, info.code);
    }

    /** Popisek změněného pole (aktuální název sloupce nebo zdroje, jinak název v okamžiku změny). */
    function historyFieldLabel(e, b) {
        const f = e.field || "";
        if (f === "name") return "Název";
        if (f === "allocated") return "Alokováno";
        if (f === "spent") return "Vyčerpáno";
        if (f === "note") return "Poznámka";
        if (f === "final") return "Zamčeno";
        if (f.startsWith("extra:")) {
            const fc = b ? M.findColumn(b, f.slice(6)) : null;
            return "Sloupec „" + ((fc && fc.column.name) || e.detail || "smazaný sloupec") + "“";
        }
        if (f.startsWith("source:")) {
            const src = b ? M.sourceList(b).find(x => x.id === f.slice(7)) : null;
            return "Čerpání ze zdroje " + (src ? src.number + " " + (src.name || "") : "„" + (e.detail || "smazaný zdroj") + "“");
        }
        return f;
    }

    /** Text záznamu: u které položky / kapitoly a co se stalo. */
    /** Text záznamu: „Upravena položka 1.2 Název · Naplánováno: 100 Kč → 200 Kč“ apod. */
    function historyText(e, b) {
        const strong = t => `<b>${esc(t)}</b>`;
        const label = (num, name) => (num ? num + " " : "") + (name || "(bez názvu)");
        const changeOf = () => esc(historyValue(e, e.old_value, b)) + " → " + esc(historyValue(e, e.new_value, b));
        const place = v => v && v.name ? "„" + label(v.number, v.name) + "“" : v && v.kind === "income" ? "zdroje" : "výdaje (hlavní kapitola)";
        if (e.entity === "column") {
            const fc = b ? M.findChapter(b, e.chapter_id) : null;
            const ch = strong(label(fc ? fc.number : e.entity_number, fc ? fc.chapter.name : e.detail));
            const colName = "„" + (e.entity_name || "") + "“";
            if (e.action === "insert") return esc("Přidán sloupec " + colName + " v kapitole ") + ch;
            if (e.action === "delete") return esc("Smazán sloupec " + colName + " v kapitole ") + ch;
            if (e.field === "type") {
                const t = v => columnTypeLabel(v);
                return esc("Změněn typ sloupce " + colName + " v kapitole ") + ch + esc(": " + t(e.old_value) + " → " + t(e.new_value));
            }
            return esc("Přejmenován sloupec v kapitole ") + ch + ": " + changeOf();
        }
        if (e.action === "export") {
            const how = e.field === "export:xlsx" ? "Export do Excelu" : "Tisk / PDF";
            if (e.detail === "year") {
                const yr = e.budgets && e.budgets.year ? " " + e.budgets.year : "";
                const n = e.count || 1;
                return esc(how + " – celý rok" + yr + " (" + n + " " + (n === 1 ? "rozpočet" : n < 5 ? "rozpočty" : "rozpočtů") + ")")
                    + (e.budgetNames && e.budgetNames.length > 1 ? ` <span class="muted">${esc(e.budgetNames.join(", "))}</span>` : "");
            }
            return esc(how + " – rozpočet ") + strong(e.entity_name || (b && b.name) || "");
        }
        const isItem = e.entity === "item";
        const f = b && e.action !== "delete" ? (isItem ? M.findItem(b, e.entity_id) : M.findChapter(b, e.entity_id)) : null;
        const num = f ? (isItem ? M.itemNumber(f.chapterInfo, f.chapter, f.index) : f.number) : e.entity_number;
        const name = f ? (isItem ? f.item.name : f.chapter.name) : e.entity_name;
        const subject = strong(label(num, name)) + (b && !f && e.action !== "delete" ? ` <span class="muted">(už neexistuje)</span>` : "");
        const what = isItem ? "položka" : "kapitola";
        if (e.action === "insert") return esc("Přidána " + what + " ") + subject;
        if (e.action === "delete") return esc("Smazána " + what + " ") + subject;
        if (e.action === "move") return esc("Přesunuta " + what + " ") + subject + esc(" z " + place(e.old_value) + " do " + place(e.new_value));
        if (e.field === "final") return esc((e.new_value === true ? "Zamčena " : "Odemčena ") + what + " ") + subject + (e.new_value === true ? esc(isItem ? " (jen pro čtení)" : " (vše v ní jen pro čtení)") : "");
        if (!isItem) return esc("Přejmenována kapitola ") + subject + ": " + changeOf();
        return esc("Upravena položka ") + subject + " · " + esc(historyFieldLabel(e, b)) + ": " + changeOf();
    }

    function historyMeta(e, withBudget) {
        const who = (store.userName && store.userName(e.user_id)) || e.user_label || (e.user_id ? "neznámý uživatel" : "správa databáze");
        const where = withBudget && e.budgets && !e.budgetNames ? " · " + (e.budgets.name || "rozpočet") + " " + e.budgets.year : "";
        return `<span class="history-meta">${esc(fmtTime(e.at))} · ${esc(who)}${esc(where)}</span>`;
    }

    /** Odfiltruje záznamy, které uživatel podle podrobných práv nevidí (skryté sloupce, čerpání po zdrojích). */
    function visibleHistory(entries) {
        const vis = entries.filter(e => M.historyVisible(e, e.root_id ? store.chapterRights({ id: e.budget_id }, e.root_id) : null));
        // změna čerpání ze zdroje mění i celkové čerpáno – kdo vidí zdroje, uvidí jen změnu zdroje (stejná úprava = stejný čas)
        const bySource = new Set(vis.filter(e => (e.field || "").startsWith("source:")).map(e => e.entity_id + "|" + e.at));
        return vis.filter(e => !(e.field === "spent" && bySource.has(e.entity_id + "|" + e.at)));
    }

    // filtry historie (Novinky / Rozpočet / Vše zvlášť), zaškrtnutí se pamatuje u účtu (prefs.historyFilters)
    const HISTORY_FILTER_LABELS = { amounts: "Alokováno / Vyčerpáno", structure: "Kapitoly a položky", other: "Ostatní" };
    const HISTORY_FILTER_SHORT = { amounts: "Částky" }; // úzký displej (aby se tři filtry vešly vedle sebe)
    const HISTORY_FILTER_TITLES = {
        amounts: "Změny částek Alokováno a Vyčerpáno (i čerpání ze zdrojů)",
        structure: "Kapitoly, podkapitoly a položky: přidání, smazání, přesun, přejmenování",
        other: "Ostatní: poznámky, hodnoty a správa sloupců, uzamčení položek…"
    };
    const historyFilters = tab => prefs.historyFilters[tab] || M.HISTORY_FILTERS.slice();
    const historyFiltered = tab => historyFilters(tab).length < M.HISTORY_FILTERS.length;
    /** Záznamy záložky, které uživatel smí vidět a které projdou zaškrtnutými filtry. */
    const shownHistory = (tab, entries) => visibleHistory(entries).filter(e => M.historyMatches(e, historyFilters(tab)));

    function bellFiltersHtml(tab) {
        if (tab === "users") return "";
        const on = historyFilters(tab);
        return M.HISTORY_FILTERS.map(f => `<label class="check" title="${esc(HISTORY_FILTER_TITLES[f] + (f === "other" && store.isAdmin() ? " Tisk / PDF a export do Excelu (vidí jen administrátor)." : ""))}"><input type="checkbox" data-bell-filter="${f}"${on.indexOf(f) >= 0 ? " checked" : ""}> ${HISTORY_FILTER_SHORT[f] ? `<span class="hf-long">${esc(HISTORY_FILTER_LABELS[f])}</span><span class="hf-short">${esc(HISTORY_FILTER_SHORT[f])}</span>` : esc(HISTORY_FILTER_LABELS[f])}</label>`).join("");
    }

    function setHistoryFilter(tab, filter, checked) {
        const next = new Set(historyFilters(tab));
        if (checked) next.add(filter); else next.delete(filter);
        const list = M.HISTORY_FILTERS.filter(f => next.has(f));
        if (list.length === M.HISTORY_FILTERS.length) delete prefs.historyFilters[tab]; // vše zaškrtnuté = výchozí
        else prefs.historyFilters[tab] = list;
        savePrefs();
        if (tab === "new") updateUnread();
        renderBell();
        fillFiltered(tab);
    }

    function updateUnread() {
        const list = bell.lists.new;
        if (!list || !list.loaded || list.first) return;
        bell.unread = M.groupHistoryExports(shownHistory("new", list.entries)).length + (list.more ? 1 : 0);
    }

    /** Při zúženém filtru dočte starší záznamy, dokud jich není aspoň pár vidět (nejvýš několik stránek). */
    async function fillFiltered(tab) {
        const list = bell.lists[tab];
        if (!list || !list.loaded || list.error || list.first || list.filling || tab === "users") return;
        if (!historyFiltered(tab)) return;
        list.filling = true;
        try {
            for (let i = 0; i < 6 && list.more && shownHistory(tab, list.entries).length < 20 && bell.lists[tab] === list; i++) {
                await loadBellTab(tab, false, true);
            }
        } finally {
            list.filling = false;
        }
    }

    function bellButton() {
        if (!hasHistory()) return "";
        const n = bell.seen ? 0 : bell.unread;
        return `<button type="button" class="tab tab-bell${bell.open ? " active" : ""}" data-action="open-bell" aria-label="Historie a novinky${n ? " (" + n + " nových)" : ""}" title="Historie změn a novinky" aria-expanded="${bell.open}">
            <span class="tab-code">${lineIcon("history")}${n ? `<span class="bell-badge">${n > 99 ? "99+" : n}</span>` : ""}</span><span class="tab-name">historie</span></button>`;
    }

    /** Načte (nebo doplní starší) záznamy záložky panelu. */
    async function loadBellTab(tab, reset, inner) {
        const list = reset || !bell.lists[tab] ? (bell.lists[tab] = { entries: [], before: null, more: false, error: "", loaded: false }) : bell.lists[tab];
        try {
            if (tab === "users") {
                list.users = await store.userActivity();
            } else {
                const opts = { before: list.before, limit: tab === "new" ? 100 : 50 };
                if (tab === "budget") {
                    const b = (bell.budgetCode && M.getBudget(state(), ui.year, bell.budgetCode)) || currentBudget();
                    if (!b) { list.error = "Není otevřený žádný rozpočet."; list.loaded = true; return; }
                    opts.budgetId = b.id;
                    list.budget = b.name + " " + ui.year;
                }
                if (tab === "new") {
                    if (!store.lastOpened) { list.loaded = true; list.first = true; return; }
                    opts.since = store.lastOpened;
                    opts.notMine = true;
                }
                const res = await store.loadHistory(opts);
                list.entries = list.entries.concat(res.entries);
                if (res.entries.length) list.before = res.entries[res.entries.length - 1].id;
                list.more = res.more;
            }
            list.error = "";
        } catch (err) {
            list.error = err.message;
        }
        list.loaded = true;
        if (tab === "new") updateUnread();
        renderBell();
        if (!inner) await fillFiltered(tab);
    }

    function bellListHtml(tab) {
        const list = bell.lists[tab];
        if (!list || !list.loaded) return `<p class="hint">Načítám…</p>`;
        if (list.error) return `<p class="hint">${esc(list.error)}</p>`;
        if (tab === "users") {
            const rows = (list.users || []).map(u => `<li><span class="history-text"><b>${esc(u.display_name || u.email)}</b></span>
                <span class="history-meta">přihlášení: ${esc(u.last_sign_in_at ? fmtTime(u.last_sign_in_at) : "nikdy")} · spuštění aplikace: ${esc(u.last_opened_at ? fmtTime(u.last_opened_at) : "zatím ne")}</span></li>`);
            return `<p class="hint">Vidí jen administrátor.</p><ol class="history-items">${rows.join("")}</ol>`;
        }
        if (list.first) return `<p class="hint">Toto je vaše první spuštění se záznamem historie. Příště tu uvidíte změny ostatních od vaší poslední návštěvy.</p>`;
        const vis = M.groupHistoryExports(shownHistory(tab, list.entries));
        list.visible = vis;
        if (!historyFilters(tab).length) return `<p class="hint">Zaškrtněte aspoň jeden filtr nahoře.</p>`;
        const rows = vis.map((e, i) => {
            const b = historyBudget(e);
            return `<li>${historyMeta(e, tab !== "budget")}<span class="history-text">${historyText(e, b)}</span></li>`;
        });
        const intro = tab === "new" ? `<p class="hint">Změny ostatních od vašeho posledního spuštění aplikace (${esc(fmtTime(store.lastOpened))}).</p>`
            : tab === "budget" ? `<p class="hint">Rozpočet ${esc(list.budget || "")}.</p>` : `<p class="hint">Všechny rozpočty, ke kterým máte přístup.</p>`;
        const none = historyFiltered(tab) && list.entries.length ? "Žádné změny odpovídající filtru." + (list.more ? " Starší záznamy načtete tlačítkem níže." : "")
            : tab === "new" ? "Žádné nové změny." : "Zatím žádné zaznamenané změny.";
        return intro + (rows.length ? `<ol class="history-items">${rows.join("")}</ol>` : `<p class="hint">${none}</p>`)
            + (list.more ? `<button type="button" class="btn btn-ghost btn-sm" data-bell-more>Načíst starší</button>` : "");
    }

    function renderBell() {
        const panel = $("bellPanel");
        if (!panel) return;
        const tabs = BELL_TABS.filter(t => !t.admin || store.isAdmin());
        if (!tabs.some(t => t.id === bell.tab)) bell.tab = "new";
        panel.hidden = !bell.open;
        $("bellBackdrop").hidden = !bell.open;
        document.body.classList.toggle("bell-open", bell.open);
        const btn = document.querySelector(".tab-bell");
        if (btn) btn.outerHTML = bellButton();
        if (!bell.open) return;
        $("bellTitle").textContent = tabs.find(t => t.id === bell.tab).label;
        const filters = $("bellFilters");
        filters.innerHTML = bellFiltersHtml(bell.tab);
        filters.hidden = bell.tab === "users";
        $("bellList").innerHTML = bellListHtml(bell.tab);
        $("bellTabs").innerHTML = tabs.map(t => `<button type="button" role="tab" class="bell-tab${t.id === bell.tab ? " active" : ""}" aria-selected="${t.id === bell.tab}" data-bell-tab="${t.id}">
            ${lineIcon(t.icon)}<span>${esc(t.label)}</span>${t.id === "new" && bell.unread && !bell.seen ? `<span class="bell-badge">${bell.unread > 99 ? "99+" : bell.unread}</span>` : ""}</button>`).join("");
    }

    function openBell(tab, budgetCode) {
        if (!hasHistory()) return;
        bell.open = true;
        if (tab) bell.tab = tab;
        if (tab === "budget") {
            const changed = (budgetCode || null) !== bell.budgetCode;
            bell.budgetCode = budgetCode || null;
            if (changed) delete bell.lists.budget;
        }
        if (bell.tab === "new") bell.seen = true;
        renderBell();
        if (!bell.lists[bell.tab] || bell.tab !== "new") loadBellTab(bell.tab, true);
        $("bellClose").focus();
    }

    function closeBell() {
        if (!bell.open) return;
        bell.open = false;
        renderBell();
        const btn = document.querySelector(".tab-bell");
        if (btn) btn.focus();
    }

    function setupBell() {
        $("bellClose").addEventListener("click", closeBell);
        $("bellBackdrop").addEventListener("click", closeBell);
        $("bellRefresh").addEventListener("click", () => loadBellTab(bell.tab, true));
        document.addEventListener("keydown", e => { if (e.key === "Escape" && bell.open && !$("dialog").open) closeBell(); });
        $("bellTabs").addEventListener("click", e => {
            const t = e.target.closest("[data-bell-tab]");
            if (!t) return;
            bell.tab = t.getAttribute("data-bell-tab");
            if (bell.tab === "new") bell.seen = true;
            if (bell.tab === "budget") { bell.budgetCode = null; }
            renderBell();
            if (bell.tab !== "new" || !bell.lists.new) loadBellTab(bell.tab, true);
        });
        $("bellFilters").addEventListener("change", e => {
            const f = e.target.closest("[data-bell-filter]");
            if (f) setHistoryFilter(bell.tab, f.getAttribute("data-bell-filter"), f.checked);
        });
        $("bellList").addEventListener("click", e => {
            if (e.target.closest("[data-bell-more]")) loadBellTab(bell.tab, false);
        });
    }

    async function itemMenu(itemId) {
        const b = currentBudget();
        const f = M.findItem(b, itemId);
        if (!f) return;
        const num = M.itemNumber(f.chapterInfo, f.chapter, f.index);
        const version = f.item.version;
        const rights = store.chapterRights(b, f.chapterInfo.root.id);
        const lock = M.chapterLock(b, f.chapter.id); // zamčená kapitola nad položkou: jen posun v jejím rámci
        const final = M.isFinal(f.item); // zamčená položka: jen přesuny a vložení nové pod ni (ne úpravy a smazání)
        const at = M.entryPos(b, itemId); // posun o jedno místo mezi položkami a podkapitolami
        const edit = M.canEditAnyField(rights); // stejně jako ⋯ v řádku (renderItem)
        const structure = edit && rights.structure;
        const shift = [
            { label: "Posunout nahoru", value: "up", disabled: at.index === 0 },
            { label: "Posunout dolů", value: "down", disabled: at.index === at.count - 1 }
        ];
        const own = lock ? (structure ? shift : []) : (edit && !final ? [{ label: "Upravit", value: "edit" }] : []).concat(structure ? shift.concat([
            { label: "Přesunout do jiné kapitoly…", value: "move" },
            { label: "Vložit novou položku pod", value: "insert" }
        ]) : []);
        // zamykání: jen s právem uzamykat a ne pod zamčenou kapitolou (tam rozhoduje zámek kapitoly)
        const lockEntries = lock
            ? [{ label: "Zamčeno kapitolou " + M.findChapter(b, lock.id).number + " " + (lock.name || ""), value: "locked", disabled: true }]
            : canEdit() && rights.finalize ? [final ? { label: "Odemknout položku", value: "unlock" } : { label: "Zamknout položku", value: "lock" }] : [];
        const del = !lock && !final && structure ? [{ label: "Smazat položku", value: "delete", danger: true }] : [];
        const rest = [own, lockEntries, del].filter(g => g.length).reduce((acc, g) => acc.concat(acc.length ? [{ sep: true }] : [], g), []);
        const choice = await actionSheet(num + " " + (f.item.name || "Položka"),
            [{ label: "Kopírovat odkaz", value: "link" }].concat(rest.length ? [{ sep: true }] : [], rest));
        if (choice === "lock" || choice === "unlock") setItemLock(itemId, choice === "lock");
        else if (choice === "link") copyLink({ view: "budget", year: ui.year, budget: budgetRef(b), item: itemId }, "položku");
        else if (choice === "edit") editItemDialog(itemId);
        else if (choice === "up") runSafe("Položka posunuta nahoru", () => store.shiftItem(currentBudget(), itemId, -1));
        else if (choice === "down") runSafe("Položka posunuta dolů", () => store.shiftItem(currentBudget(), itemId, 1));
        else if (choice === "move") moveItemDialog(itemId);
        else if (choice === "insert") addItemDialog(f.chapter.id, f.index + 1);
        else if (choice === "delete") {
            if (await confirmDialog("Smazat položku?", `Položka <b>${esc(num + " " + (f.item.name || ""))}</b> bude odstraněna.${store.mode === "local" ? " Akci lze vrátit tlačítkem Zpět." : ""}`, "Smazat", true)) {
                try {
                    await run("Smazána položka „" + (f.item.name || num) + "“", () => store.deleteItem(currentBudget(), itemId, version));
                } catch (e) {
                    if (isConflict(e) && e.current) {
                        if (await confirmDialog("Položka byla mezitím změněna", `Položku mezitím upravil jiný uživatel (nyní: ${esc(e.current.name)}, naplánováno ${esc(money(e.current.allocated))}, čerpáno ${esc(money(e.current.spent))}). Přesto ji smazat?`, "Přesto smazat", true)) {
                            await runSafe("Smazána položka", () => store.deleteItem(currentBudget(), itemId, e.current.version));
                        }
                    } else {
                        render();
                        toast(e.message);
                    }
                }
            }
        }
    }

    /** Zamknutí položky (jen pro čtení) nebo odemknutí – z nabídky ⋯ / podržením řádku. */
    async function setItemLock(itemId, final) {
        const b = currentBudget();
        const f = b && M.findItem(b, itemId);
        if (!f) return;
        await runSafe(final ? "Položka zamčena (jen pro čtení)" : "Položka odemčena",
            () => store.setItemFinal(currentBudget(), itemId, final, f.item.version));
        render();
    }

    /** Zamknutí kapitoly (vše pod ní jen pro čtení) nebo odemknutí. */
    async function setChapterLock(chapterId, final) {
        const b = currentBudget();
        const f = b && M.findChapter(b, chapterId);
        if (!f) return;
        await runSafe(final ? "Kapitola zamčena – vše v ní je jen pro čtení" : "Kapitola odemčena",
            () => store.setChapterFinal(currentBudget(), chapterId, final, f.chapter.version));
        render();
    }

    /**
     * Vyrovnání alokace konečné nebo přečerpané položky: přebytek (alokováno > vyčerpáno) převést do jiné
     * položky stejné kapitoly, nebo chybějící částku (vyčerpáno > alokováno) vzít z jiné položky.
     * Alokace položky se tím srovná s vyčerpáním. Jde i u konečné položky (jediná povolená změna).
     */
    async function settleDialog(itemId) {
        const b = currentBudget();
        const f = b && M.findItem(b, itemId);
        if (!f) return;
        const kind = f.chapterInfo.kind;
        const diff = M.settleDiff(kind, f.item);
        if (!diff) { render(); return; }
        const L = AMOUNT_LABEL[kind];
        const num = M.itemNumber(f.chapterInfo, f.chapter, f.index);
        const label = (n, name) => n + " " + (name || "(bez názvu)");
        // výdaje: z kterékoli výdajové položky rozpočtu, ale jen z kapitol, kde smí uživatel měnit alokaci
        const targets = M.settleTargets(b, itemId).filter(t => t.same || store.chapterRights(b, t.root.id).allocated);
        const usable = targets.filter(t => t.ok);
        const where = kind === "expense" ? "jiné výdajové položky rozpočtu" : "jiné položky kapitoly";
        const head = `<p>Položka <b>${esc(label(num, f.item.name))}</b>: ${esc(L.allocated.toLowerCase())} ${esc(money(f.item.allocated))}, ${esc(L.spent.toLowerCase())} ${esc(money(f.item.spent))}.</p>`;
        const plus = diff > 0;
        const intro = plus
            ? `<p>Nevyčerpaných <b>${esc(money(diff))}</b> převést do ${esc(where)}. Alokace této položky se sníží na ${esc(money(f.item.spent))}.</p>`
            : `<p>Položka je přečerpaná o <b>${esc(money(-diff))}</b>. Alokace se navýší o částku vzatou z vybrané položky ${kind === "expense" ? "rozpočtu" : "téže kapitoly"} – nejvýš o její nevyčerpanou část, aby se nepřečerpala. Když nestačí, zbytek vezmete z další položky.</p>`;
        const optOf = t => `<option value="${esc(t.item.id)}"${t.ok ? "" : " disabled"}>${esc(label(t.number, t.item.name))} (${plus
            ? esc(money(t.item.allocated) + " → " + money(t.item.allocated + diff))
            : esc(t.ok ? "převede se " + money(t.take) + (t.take < -diff - 1e-9 ? ", zbude doplnit " + money(-diff - t.take) : "") : "nic volného")})</option>`;
        // po kapitolách (vlastní kapitola první); z ostatních kapitol jen položky, ze kterých jde něco vzít
        const groups = [];
        targets.filter(t => t.same || t.ok).forEach(t => {
            let g = groups.find(x => x.chapter === t.chapter);
            if (!g) groups.push(g = { chapter: t.chapter, same: t.same, list: [] });
            g.list.push(t);
        });
        groups.sort((x, y) => (y.same ? 1 : 0) - (x.same ? 1 : 0));
        const chNum = t => t.number.slice(0, t.number.lastIndexOf("."));
        const opts = groups.length > 1
            ? groups.map(g => `<optgroup label="${esc(chNum(g.list[0]) + " " + (g.chapter.name || "(bez názvu)"))}">${g.list.map(optOf).join("")}</optgroup>`).join("")
            : groups.map(g => g.list.map(optOf).join("")).join("");
        const none = !usable.length
            ? `<p class="form-error">${targets.length
                ? (kind === "expense" ? "Žádná jiná výdajová položka rozpočtu, kterou smíte upravit," : "Žádná jiná položka této kapitoly") + " nemá nevyčerpanou alokaci. Nejdřív ji navyšte nebo uvolněte jinde."
                : (kind === "expense" ? "V rozpočtu" : "V kapitole") + " není jiná upravitelná položka, se kterou by šlo alokaci vyrovnat. Přidejte položku, nebo odemkněte jinou položku."}</p>`
            : "";
        await openDialog({
            title: "Vyrovnat alokaci",
            body: head + intro + (usable.length ? `<label class="field"><span>${plus ? "Převést do položky" : "Vzít z položky"}</span><select name="target">${opts}</select></label>` : none),
            actions: usable.length
                ? [{ label: "Zrušit", value: "cancel" }, { label: plus ? "Převést a vyrovnat" : "Navýšit a vyrovnat", value: "ok", cls: "btn-primary" }]
                : [{ label: "Zavřít", value: "cancel" }],
            onSubmit: async (_, form) => {
                const v = formValues(form);
                await run("Alokace vyrovnána", () => store.settleItem(currentBudget(), itemId, v.target));
            }
        });
    }

    async function moveItemDialog(itemId) {
        const b = currentBudget();
        const f = M.findItem(b, itemId);
        const opts = [];
        M.walkChapters(b, (ch, info) => {
            if (ch.id !== f.chapter.id && !store.chapterRights(b, info.root.id).structure) return; // jen kam smí
            opts.push(`<option value="${esc(ch.id)}"${ch.id === f.chapter.id ? " selected" : ""}>${"  ".repeat(info.depth - 1)}${esc(info.number)} ${esc(ch.name || "(bez názvu)")}${info.kind === "income" ? " (zdroje)" : ""}</option>`);
        });
        let pending = null; // přesun, který čeká na potvrzení ztráty hodnot sloupců
        await openDialog({
            title: "Přesunout položku „" + (f.item.name || "") + "“",
            body: `<label class="field"><span>Cílová kapitola</span><select name="target">${opts.join("")}</select></label>
                   <label class="field"><span>Umístění</span><select name="pos"><option value="end">Na konec kapitoly</option><option value="start">Na začátek kapitoly</option></select></label>`,
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Přesunout", value: "ok", cls: "btn-primary" }],
            onSubmit: async (_, form) => {
                const v = formValues(form);
                const pos = v.pos === "start" ? 0 : undefined;
                if (M.moveItemLostColumns(currentBudget(), itemId, v.target).length) { pending = { target: v.target, pos }; return; }
                await run("Položka přesunuta", () => store.moveItem(currentBudget(), itemId, v.target, pos));
            }
        });
        if (pending) moveItemTo(itemId, pending.target, pending.pos);
    }

    /**
     * Přesune položku do kapitoly (index = pořadí mezi položkami cílové kapitoly, undefined = za poslední položku;
     * mixed = pořadí mezi položkami i podkapitolami, má přednost). Má-li cílová
     * hlavní kapitola jiné volitelné sloupce a položka v nich vyplněné hodnoty, nejdřív se zeptá.
     */
    async function moveItemTo(itemId, chapterId, index, mixed) {
        const b = currentBudget();
        if (!b || !M.findItem(b, itemId) || !M.findChapter(b, chapterId)) return;
        const lost = M.moveItemLostColumns(b, itemId, chapterId);
        if (lost.length && !(await confirmColumnLoss(b, itemId, chapterId, lost))) return;
        await runSafe("Položka přesunuta", () => store.moveItem(currentBudget(), itemId, chapterId, index, mixed));
    }

    function confirmColumnLoss(b, itemId, chapterId, lost) {
        const f = M.findItem(b, itemId);
        return confirmLoss(b, f.chapterInfo.root.id, chapterId, lost,
            `položku <b>${esc(f.item.name || "")}</b>`, "Položka dostane");
    }

    /**
     * Upozornění před přesunem do hlavní kapitoly s jinými sloupci: hodnoty ve sloupcích lost se ztratí.
     * fromRootId = hlavní kapitola, odkud se přesouvá; what = co se přesouvá (HTML); who = kdo dostane prázdné sloupce.
     */
    function confirmLoss(b, fromRootId, chapterId, lost, what, who) {
        const t = M.findChapter(b, chapterId);
        const hidden = store.chapterRights(b, fromRootId).hidden;
        const shown = lost.filter(c => !hidden.has(c.id)).map(c => "<b>" + esc(c.name) + "</b>");
        const fields = shown.length
            ? shown.join(", ") + (shown.length < lost.length ? " a ve skrytých polích" : "")
            : "skrytých sloupců";
        const target = "<b>" + esc(t.number + " " + (t.chapter.name || "(bez názvu)")) + "</b>";
        const intro = (t.root.columns || []).length
            ? `Cílová kapitola ${target} má jiné volitelné sloupce než kapitola, ze které ${what} přesouváte.`
            : `Cílová kapitola ${target} nemá žádné volitelné sloupce.`;
        return openDialog({
            title: "Přesunout do kapitoly s jinými sloupci?",
            body: `<p>${intro}</p>
                   <p>Data v polích ${fields} <b>nebudou zachována</b>. ${who} sloupce cílové kapitoly s prázdnými hodnotami.</p>`,
            actions: [{ label: "Nepřesouvat", value: "cancel" }, { label: "Přesto přesunout", value: "ok", cls: "btn-danger" }]
        }).then(v => v === "ok");
    }

    // přesun položek a podkapitol tažením za úchyt ⠿ (myš, dotyk i pero přes Pointer Events)
    let itemDrag = null; // { type: "item" | "chapter", id, … }
    const DROP_CLASSES = ["drop-before", "drop-after", "drop-into", "drop-denied", "drop-below"];
    const DROP_SELECTOR = DROP_CLASSES.map(c => ".tree ." + c).join(", ");

    /**
     * Kam by položka (nebo podkapitola) spadla v bodě x, y: { chapterId, mixed, el, cls } nebo null (nelze).
     * mixed = pořadí mezi položkami i podkapitolami cílové kapitoly (před vyjmutím přetahované položky).
     * Řádek položky: horní půlka = před ni, dolní = za ni. Záhlaví podkapitoly: horní část = před podkapitolu,
     * dolní část = za celou podkapitolu, prostředek (a záhlaví hlavní kapitoly) = na začátek kapitoly.
     * Řádek „+ Položka“ = na konec kapitoly.
     */
    function itemDropAt(x, y) {
        if (itemDrag && itemDrag.type === "chapter") return chapterDropAt(x, y);
        const b = currentBudget();
        const hit = document.elementFromPoint(x, y);
        if (!b || !hit || !itemDrag) return null;
        const row = hit.closest(".item-row[data-item], .chapter-row, .add-row");
        if (!row || !row.closest(".tree")) return null;
        let chapterId, mixed, el = row, cls;
        const r = row.getBoundingClientRect();
        const rel = (y - r.top) / (r.height || 1);
        if (row.classList.contains("item-row")) {
            const f = M.findItem(b, row.getAttribute("data-item"));
            if (!f) return null;
            const after = rel > 0.5;
            chapterId = f.chapter.id;
            mixed = M.itemEntryIndex(f.chapter, f.index) + (after ? 1 : 0);
            cls = after ? "drop-after" : "drop-before";
        } else {
            const art = row.closest("[data-chapter]");
            const t = art && M.findChapter(b, art.getAttribute("data-chapter"));
            if (!t) return null;
            if (row.classList.contains("add-row")) {
                chapterId = t.chapter.id; mixed = M.entries(t.chapter).length; cls = "drop-before";
            } else if (t.depth > 1 && rel < 0.3) {
                chapterId = t.parent.id; mixed = M.childEntryIndex(t.parent, t.index); cls = "drop-before";
            } else if (t.depth > 1 && rel > 0.7) {
                chapterId = t.parent.id; mixed = M.childEntryIndex(t.parent, t.index) + 1; el = art; cls = "drop-below";
            } else {
                chapterId = t.chapter.id; mixed = 0; cls = "drop-into";
            }
        }
        if (!canEdit() || !rightsFor(chapterId).structure) return { el: row, cls: "drop-denied", denied: true };
        return { chapterId, mixed, el, cls };
    }

    /**
     * Kam by podkapitola spadla: na řádek položky = před ni / za ni (horní / dolní půlka), horní část záhlaví
     * podkapitoly = před ni, dolní část = za ni (za celý její obsah), prostředek záhlaví (a záhlaví hlavní
     * kapitoly) = vnořit do ní na konec (o úroveň níž), řádek „+ Položka / + Podkapitola“ = na konec té kapitoly.
     * Vrací { parentId, mixed, el, cls } (mixed = pořadí mezi položkami i podkapitolami cíle před vyjmutím)
     * nebo null (na sebe ani do vlastního podstromu nelze).
     */
    function chapterDropAt(x, y) {
        const b = currentBudget();
        const hit = document.elementFromPoint(x, y);
        if (!b || !hit || !itemDrag) return null;
        const row = hit.closest(".item-row[data-item], .chapter-row, .add-row");
        if (!row || !row.closest(".tree")) return null;
        const src = M.findChapter(b, itemDrag.id);
        if (!src) return null;
        let parentId, mixed, el = row, cls;
        const r = row.getBoundingClientRect();
        const rel = (y - r.top) / (r.height || 1);
        if (row.classList.contains("item-row")) {
            const f = M.findItem(b, row.getAttribute("data-item"));
            if (!f || M.isInSubtree(src.chapter, f.chapter.id)) return null;
            const after = rel > 0.5;
            parentId = f.chapter.id;
            mixed = M.itemEntryIndex(f.chapter, f.index) + (after ? 1 : 0);
            cls = after ? "drop-after" : "drop-before";
        } else {
            const art = row.closest("[data-chapter]");
            const t = art && M.findChapter(b, art.getAttribute("data-chapter"));
            if (!t || M.isInSubtree(src.chapter, t.chapter.id)) return null;
            if (row.classList.contains("add-row")) {
                parentId = t.chapter.id; mixed = M.entries(t.chapter).length; cls = "drop-before";
            } else if (t.depth > 1 && rel < 0.3) {
                parentId = t.parent.id; mixed = M.childEntryIndex(t.parent, t.index); cls = "drop-before";
            } else if (t.depth > 1 && rel > 0.7) {
                parentId = t.parent.id; mixed = M.childEntryIndex(t.parent, t.index) + 1; el = art; cls = "drop-below";
            } else {
                parentId = t.chapter.id; mixed = M.entries(t.chapter).length; cls = "drop-into";
            }
        }
        if (!canEdit() || !rightsFor(parentId).structure) return { el: row, cls: "drop-denied", denied: true };
        return { parentId, mixed, el, cls };
    }

    function markItemDrop(t) {
        document.querySelectorAll(DROP_SELECTOR).forEach(el => {
            if (!t || el !== t.el) el.classList.remove(...DROP_CLASSES);
        });
        if (t) DROP_CLASSES.forEach(c => t.el.classList.toggle(c, c === t.cls));
        markNoDropChapters();
        // přetahovaný řádek (po překreslení při změně od jiného uživatele se značka obnoví)
        const src = itemDrag.type === "chapter"
            ? document.querySelector(`.tree .chapter[data-chapter="${CSS.escape(itemDrag.id)}"]`)
            : document.querySelector(`.item-row[data-item="${CSS.escape(itemDrag.id)}"]`);
        if (src && !src.classList.contains("dragging")) src.classList.add("dragging");
    }

    /** Během tažení ztlumí hlavní kapitoly, do kterých uživatel nesmí přesouvat (vidí je, ale nemůže je měnit). */
    function markNoDropChapters() {
        document.querySelectorAll(".tree > .chapter[data-chapter]").forEach(el => {
            el.classList.toggle("no-drop", !canEdit() || !rightsFor(el.getAttribute("data-chapter")).structure);
        });
    }

    function moveItemGhost(x, y) {
        const g = itemDrag.ghost;
        const above = itemDrag.touch ? 56 : 18; // prst by štítek zakryl
        g.style.transform = `translate(${Math.round(x + 14)}px, ${Math.round(y - above)}px)`;
    }

    function endItemDrag(drop) {
        const d = itemDrag;
        if (!d) return;
        const t = drop && d.started ? itemDropAt(d.x, d.y) : null;
        itemDrag = null;
        cancelAnimationFrame(d.raf);
        if (d.ghost) d.ghost.remove();
        document.body.classList.remove("item-dragging");
        document.querySelectorAll(DROP_SELECTOR + ", .tree .dragging, .tree .no-drop")
            .forEach(el => el.classList.remove(...DROP_CLASSES, "dragging", "no-drop"));
        if (!t) return;
        if (d.type === "chapter") {
            if (t.denied) { toast("Do této kapitoly nemáte oprávnění přesouvat podkapitoly."); return; }
            const fc = M.findChapter(currentBudget(), d.id);
            if (!fc) return;
            let mixed = t.mixed;
            if (fc.parent && fc.parent.id === t.parentId) {
                const from = M.childEntryIndex(fc.parent, fc.index);
                if (from < mixed) mixed--; // kapitola se nejdřív vyjme
                if (mixed === from) return;
            }
            moveChapterTo(d.id, { parentId: t.parentId, mixed });
            return;
        }
        if (t.denied) { toast("Do této kapitoly nemáte oprávnění přesouvat položky."); return; }
        const f = M.findItem(currentBudget(), d.id);
        if (!f) return;
        let to = t.mixed;
        if (t.chapterId === f.chapter.id) {
            const from = M.itemEntryIndex(f.chapter, f.index);
            if (from < to) to--; // položka se nejdřív vyjme
            if (to === from) return;
        }
        moveItemTo(d.id, t.chapterId, undefined, to);
    }

    /** Při tažení u horního/dolního okraje okna stránka sama posouvá. */
    function autoScrollItemDrag() {
        const d = itemDrag;
        if (!d) return;
        const edge = 72;
        let dy = 0;
        if (d.y < edge) dy = -Math.ceil((edge - d.y) / 4);
        else if (d.y > window.innerHeight - edge) dy = Math.ceil((d.y - (window.innerHeight - edge)) / 4);
        if (dy) {
            window.scrollBy(0, dy);
            markItemDrop(itemDropAt(d.x, d.y));
        }
        d.raf = requestAnimationFrame(autoScrollItemDrag);
    }

    function setupItemDrag() {
        document.addEventListener("pointerdown", e => {
            const grip = e.target.closest && e.target.closest("[data-grip], [data-grip-chapter]");
            if (!grip || itemDrag || (e.pointerType === "mouse" && e.button !== 0)) return;
            e.preventDefault(); // bez výběru textu a bez posouvání stránky
            const chapter = grip.hasAttribute("data-grip-chapter");
            itemDrag = {
                type: chapter ? "chapter" : "item",
                id: grip.getAttribute(chapter ? "data-grip-chapter" : "data-grip"), pointerId: e.pointerId, touch: e.pointerType !== "mouse",
                x0: e.clientX, y0: e.clientY, x: e.clientX, y: e.clientY, started: false, ghost: null, raf: 0
            };
            try { grip.setPointerCapture(e.pointerId); } catch (_) { /* bez zachycení to funguje také */ }
        });
        document.addEventListener("pointermove", e => {
            const d = itemDrag;
            if (!d || e.pointerId !== d.pointerId) return;
            d.x = e.clientX;
            d.y = e.clientY;
            if (!d.started) {
                if (Math.hypot(d.x - d.x0, d.y - d.y0) < 6) return;
                const b = currentBudget();
                const f = d.type === "chapter" ? M.findChapter(b, d.id) : M.findItem(b, d.id);
                if (!f) { endItemDrag(false); return; }
                d.started = true;
                const g = document.createElement("div");
                g.className = "drag-ghost";
                g.textContent = d.type === "chapter"
                    ? f.number + "  " + (f.chapter.name || "(bez názvu)")
                    : M.itemNumber(f.chapterInfo, f.chapter, f.index) + "  " + (f.item.name || "(bez názvu)");
                document.body.appendChild(g);
                d.ghost = g;
                document.body.classList.add("item-dragging");
                d.raf = requestAnimationFrame(autoScrollItemDrag);
            }
            e.preventDefault();
            moveItemGhost(d.x, d.y);
            markItemDrop(itemDropAt(d.x, d.y));
        });
        document.addEventListener("pointerup", e => { if (itemDrag && e.pointerId === itemDrag.pointerId) endItemDrag(true); });
        document.addEventListener("pointercancel", e => { if (itemDrag && e.pointerId === itemDrag.pointerId) endItemDrag(false); });
        document.addEventListener("keydown", e => { if (e.key === "Escape" && itemDrag) { e.preventDefault(); endItemDrag(false); } });
        // úchyt nesmí spustit nativní tažení ani kontextovou nabídku při podržení prstu
        const onGrip = e => e.target.closest && e.target.closest("[data-grip], [data-grip-chapter]");
        document.addEventListener("dragstart", e => { if (onGrip(e)) e.preventDefault(); });
        document.addEventListener("contextmenu", e => { if (itemDrag || onGrip(e)) e.preventDefault(); });
    }

    // ------------------------------------------------------------ akce: kapitoly

    function chapterForm(ch) {
        return field("name", "Název kapitoly", ch ? ch.name : "", { required: true, maxlength: 300 })
            + `<p class="hint">Další sloupce (např. „Termín“, „Místo“) přidáte pro celý rozpočet tlačítkem <b>Sloupce</b> nad tabulkou.</p>`;
    }

    function addChapterDialog(kind, parentId) {
        const b = currentBudget();
        const parent = parentId ? M.findChapter(b, parentId) : null;
        openDialog({
            title: parent ? "Nová podkapitola v " + parent.number : (kind === "income" ? "Nová kapitola zdrojů" : "Nová výdajová kapitola"),
            body: chapterForm(null),
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Přidat", value: "ok", cls: "btn-primary" }],
            onSubmit: async (_, form) => {
                const v = formValues(form);
                if (!v.name) throw new Error("Vyplňte název kapitoly.");
                if (parentId) setCollapsed(currentBudget(), parentId, false);
                await run("Přidána kapitola „" + v.name + "“", () => store.addChapter(currentBudget(), parent ? null : kind, parentId || null, v));
            }
        });
        guardForm("new-chapter:" + (parentId || kind));
    }

    /** Smí uživatel měnit barvu kapitoly? (právo Barvy kapitol, úpravy rozpočtu, kapitola není zamčená) */
    function canColorChapter(chapterId) {
        const b = currentBudget();
        return !!(b && store.canColorChapters && store.canColorChapters() && canEdit() && !M.chapterLock(b, chapterId));
    }

    /** Proměnné CSS s barvami kapitoly (světlý i tmavý vzhled) pro odstín hue. */
    function hueVars(hue) {
        const p = M.chapterPalette(hue);
        const l = p.light, d = p.dark;
        return `--hl1:${l.head1};--hl2:${l.head2};--hl3:${l.head3};--hl4:${l.head4};--hlc:${l.chap};--hls:${l.sub};--hlsh:${l.shadow}59;`
            + `--hd1:${d.head1};--hd2:${d.head2};--hd3:${d.head3};--hd4:${d.head4};--hdc:${d.chap};--hds:${d.sub};`;
    }

    /**
     * Volba barvy v okně kapitoly: vzorky řádku kapitoly v jednotlivých odstínech (stejná světlost a kontrast
     * jako výchozí modrá). Hlavní kapitola: „Výchozí“ = modrá; podkapitola: „Podle nadřazené“ = barva nadřazené kapitoly.
     */
    function huePicker(f) {
        const b = currentBudget();
        const sub = f.depth > 1;
        const parentHue = sub ? M.chapterHue(b, f.parent.id) : null;
        const own = M.normalizeHue(f.chapter.hue);
        const opts = [{ value: "", hue: parentHue, name: sub ? "Podle nadřazené" : "Výchozí" }]
            .concat(M.HUE_PRESETS.filter(p => sub ? p.hue !== (parentHue === null ? M.DEFAULT_HUE : parentHue) : p.hue !== M.DEFAULT_HUE)
                .map(p => ({ value: String(p.hue), hue: p.hue, name: p.name })));
        if (own !== null && !opts.some(o => o.value === String(own))) opts.push({ value: String(own), hue: own, name: M.hueName(own) });
        const cur = own === null ? "" : String(own);
        return `<fieldset class="hue-pick${sub ? " is-sub" : ""}"><legend>Barva ${sub ? "podkapitoly" : "kapitoly"}</legend>
            <div class="hue-list">${opts.map(o => `<label class="hue-opt" title="${esc(o.name)}"><input type="radio" name="hue" value="${esc(o.value)}"${o.value === cur ? " checked" : ""}>
                <span class="hue-sw" style="${hueVars(o.hue)}"><span>${esc(f.number)}</span></span><span class="hue-name">${esc(o.name)}</span></label>`).join("")}</div>
            <p class="hint">Mění se jen barevný základ, světlost a kontrast zůstávají stejné.${sub ? "" : " Podkapitoly bez vlastní barvy ji přebírají."}</p></fieldset>`;
    }

    function editChapterDialog(chapterId) {
        const b = currentBudget();
        const f = M.findChapter(b, chapterId);
        if (!f) return;
        const original = { name: f.chapter.name };
        const rights = store.chapterRights(b, f.root.id);
        const canName = canEdit() && rights.structure && !M.chapterLock(b, chapterId);
        const canHue = canColorChapter(chapterId);
        const oldHue = M.normalizeHue(f.chapter.hue);
        openDialog({
            title: "Kapitola " + f.number,
            body: (canName ? chapterForm(f.chapter) : field("name", "Název kapitoly", f.chapter.name, { disabled: true }))
                + (canHue ? huePicker(f) : ""),
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Uložit", value: "ok", cls: "btn-primary" }],
            onSubmit: async (_, form) => {
                const v = formValues(form);
                if (canName && !v.name) throw new Error("Vyplňte název kapitoly.");
                const hue = canHue ? M.normalizeHue(v.hue) : oldHue;
                const hueChanged = hue !== oldHue;
                const nameChanged = canName && v.name !== f.chapter.name;
                if (!nameChanged && !hueChanged) return;
                const data = {};
                if (nameChanged) data.name = v.name;
                const label = nameChanged ? "Upravena kapitola „" + v.name + "“" : "Změněna barva kapitoly „" + (f.chapter.name || f.number) + "“";
                try {
                    if (nameChanged) await run(label, () => store.updateChapter(currentBudget(), chapterId, data, g.version));
                    if (hueChanged) await run(label, () => store.updateChapter(currentBudget(), chapterId, { hue }, null));
                } catch (e) {
                    if (isConflict(e)) {
                        // barva nemá verzi: uloží se hned, o názvu rozhodne dialog konfliktu
                        if (hueChanged) await runSafe(label, () => store.updateChapter(currentBudget(), chapterId, { hue }, null));
                        throw deferConflict(e, () => handleChapterConflict(e, chapterId, { name: v.name }, g.original));
                    }
                    throw e;
                }
            }
        });
        const g = guardForm("chapter:" + chapterId, f.chapter.version, original);
        editing = { kind: "chapter", id: chapterId, version: f.chapter.version, original };
    }

    // ------------------------------------------------------------ akce: vlastní sloupce hlavních kapitol

    const COLUMN_TYPE_LABEL = { text: "text", number: "číslo" };

    /** Přehled sloupců hlavní kapitoly (hlavně pro mobil, kde záhlaví není vidět). */
    async function columnsDialog(chapterId) {
        const b = currentBudget();
        const f = b && M.findChapter(b, chapterId);
        if (!f || !(canManageColumns(chapterId) || canManageBudget())) return;
        const root = f.root;
        const manage = canManageColumns(chapterId);
        const cols = visibleColumns(root);
        const entries = manage ? cols.map((c, i) => ({ label: (i + 1) + ". " + c.name + " (" + COLUMN_TYPE_LABEL[c.type] + ")", value: "col:" + c.id })) : [];
        if (entries.length) entries.push({ sep: true });
        if (manage) entries.push({ label: "+ Přidat sloupec…", value: "add" });
        if (canManageBudget()) entries.push({ label: "Pořadí částek…", value: "amounts" });
        const choice = await actionSheet("Sloupce kapitoly „" + (root.name || "") + "“", entries);
        if (choice === "add") columnFormDialog(null, root.id);
        else if (choice === "amounts") amountOrderDialog(root.id);
        else if (choice && choice.indexOf("col:") === 0) columnMenu(choice.slice(4), true);
    }

    async function columnMenu(columnId, fromList) {
        const b = currentBudget();
        const fc = M.findColumn(b, columnId);
        if (!fc || !canManageColumns(fc.root.id)) return;
        const c = fc.column, i = fc.index, n = fc.root.columns.length;
        const choice = await actionSheet("Sloupec „" + c.name + "“", [
            { label: "Upravit název, typ a šířku", value: "edit" },
            { label: "Posunout doleva", value: "left", disabled: i === 0 },
            { label: "Posunout doprava", value: "right", disabled: i === n - 1 },
            { label: "Vložit nový sloupec za", value: "insert" },
            { sep: true },
            { label: "Smazat sloupec", value: "delete", danger: true }
        ]);
        if (choice === "edit") columnFormDialog(c, fc.root.id);
        else if (choice === "insert") columnFormDialog(null, fc.root.id, i + 1);
        else if (choice === "left" || choice === "right") {
            await runSafe("Sloupec posunut", () => store.shiftColumn(currentBudget(), columnId, choice === "left" ? -1 : 1));
            if (fromList) columnsDialog(fc.root.id);
        } else if (choice === "delete") {
            let filled = 0;
            M.walkChapters(b, (ch, info) => { if (info.root === fc.root) ch.items.forEach(it => { if (it.extra[columnId]) filled++; }); });
            if (await confirmDialog("Smazat sloupec?", `Sloupec <b>${esc(c.name)}</b> bude odstraněn z kapitoly <b>${esc(fc.root.name)}</b>${filled ? ` i s hodnotami u ${filled} položek` : ""}.`, "Smazat", true)) {
                await runSafe("Smazán sloupec „" + c.name + "“", () => store.deleteColumn(currentBudget(), columnId));
            }
        } else if (choice === "cancel" && fromList) columnsDialog(fc.root.id);
    }

    const COLUMN_TYPE_OPTIONS = [
        ["text", "Text"], ["number", "Číslo (sčítá se)"], ["currency", "Měna (sčítá se)"],
        ["date", "Datum"], ["range", "Termín (od – do)"], ["range-noyear", "Termín (od – do) bez roku"]
    ];
    const COLUMN_TYPE_HINT = {
        text: "Libovolný text, např. místo nebo číslo smlouvy.",
        number: "Číslo; v řádku kapitoly se zobrazí součet za kapitolu i podkapitoly.",
        currency: "Částka ve zvolené měně; celý sloupec má jednu měnu, a proto se v kapitole sčítá. Pro jinou měnu přidejte další sloupec.",
        date: "Datum se v okně položky napíše (např. 1. 3. 2026) nebo vybere z kalendáře.",
        range: "Termín od – do; obě data se v okně položky napíšou nebo vyberou z kalendáře.",
        "range-noyear": "Termín od – do jako výše, ale v tabulce a v Excelu jen den a měsíc (např. 3. 5. – 10. 5.). Celé datum je v okně položky a v bublině po najetí myší."
    };
    const CURRENCY_NAMES = {
        CZK: "česká koruna", EUR: "euro", USD: "americký dolar", GBP: "britská libra", CHF: "švýcarský frank", PLN: "polský zlotý",
        HUF: "maďarský forint", SEK: "švédská koruna", NOK: "norská koruna", DKK: "dánská koruna", JPY: "japonský jen",
        CNY: "čínský jüan", CAD: "kanadský dolar", AUD: "australský dolar"
    };
    /** Typ sloupce jako text pro člověka (i pro historii změn). */
    function columnTypeLabel(type) {
        const kind = M.columnKind(type);
        if (kind === "currency") return "měna " + M.columnCurrency(type);
        if (M.isNoYearRange(type)) return "termín bez roku";
        return { text: "text", number: "číslo", date: "datum", range: "termín" }[kind] || "text";
    }

    /** V okně sloupce: měna jen u typu Měna, popis typu a upozornění na hodnoty, které novému typu neodpovídají. */
    function wireColumnType(col) {
        const body = $("dialogBody");
        const sel = body.querySelector("[data-column-type]");
        if (!sel) return;
        const update = () => {
            const kind = sel.value;
            body.querySelector("[data-currency-field]").hidden = kind !== "currency";
            body.querySelector("[data-type-hint]").textContent = COLUMN_TYPE_HINT[kind] || "";
            const warn = body.querySelector("[data-type-warn]");
            let bad = 0;
            if (col && M.columnKind(kind) !== M.columnKind(col) && kind !== "text") {
                const probe = { name: col.name, type: kind === "currency" ? "currency:CZK" : kind };
                M.walkChapters(currentBudget(), ch => ch.items.forEach(it => {
                    const x = it.extra[col.id];
                    if (!x) return;
                    try { if (M.normalizeColumnValue(probe, x) !== x) bad++; } catch (e) { bad++; }
                }));
            }
            warn.textContent = bad ? "U " + bad + " položek hodnota novému typu neodpovídá. Zůstane, jak je, a opraví se při další úpravě položky." : "";
            warn.hidden = !bad;
        };
        sel.addEventListener("change", update);
        update();
    }

    function columnFormDialog(col, rootId, index) {
        const root = M.findChapter(currentBudget(), rootId);
        const kind = col ? (M.isNoYearRange(col) ? "range-noyear" : M.columnKind(col)) : "text";
        const currency = (col && M.columnCurrency(col)) || M.CURRENCIES[0];
        openDialog({
            title: col ? "Upravit sloupec" : "Nový sloupec",
            body: field("name", "Název sloupce", col ? col.name : "", { required: true, maxlength: 40, placeholder: "např. Termín, Místo, Číslo smlouvy" })
                + `<div class="field-pair"><label class="field"><span>Typ hodnot</span><select name="type" data-column-type>
                    ${COLUMN_TYPE_OPTIONS.map(([k, l]) => `<option value="${k}"${kind === k ? " selected" : ""}>${esc(l)}</option>`).join("")}</select></label>
                    <label class="field" data-currency-field${kind === "currency" ? "" : " hidden"}><span>Měna</span><select name="currency">
                    ${M.CURRENCIES.map(c => `<option value="${c}"${currency === c ? " selected" : ""}>${c} – ${esc(CURRENCY_NAMES[c] || c)}</option>`).join("")}</select></label></div>`
                + `<p class="hint" data-type-hint>${esc(COLUMN_TYPE_HINT[kind] || "")}</p><p class="hint warn" data-type-warn hidden></p>`
                + field("width", "Šířka sloupce (px)", col && col.width ? col.width : "", { type: "number", placeholder: M.COLUMN_WIDTH + " (výchozí)" })
                + `<p class="hint">Šířka ${M.COLUMN_WIDTH_MIN}–${M.COLUMN_WIDTH_MAX} px; prázdné = výchozí ${M.COLUMN_WIDTH} px (u termínu 170 px, bez roku 130 px). Když se sloupce vedle názvu nevejdou, dají se vodorovně posouvat.</p>`
                + `<p class="hint">Sloupec platí pro kapitolu <b>${esc(root ? root.chapter.name : "")}</b> a všechny její podkapitoly. Jiné hlavní kapitoly mají vlastní sloupce. Pořadí změníte přetažením záhlaví.</p>`,
            actions: [{ label: "Zrušit", value: "cancel" }, { label: col ? "Uložit" : "Přidat", value: "ok", cls: "btn-primary" }],
            onSubmit: async (_, form) => {
                const v = formValues(form);
                if (!v.name) throw new Error("Zadejte název sloupce.");
                if (v.type === "currency") v.type = "currency:" + (v.currency || M.CURRENCIES[0]);
                delete v.currency;
                if (col) await run("Upraven sloupec „" + v.name + "“", () => store.updateColumn(currentBudget(), col.id, v));
                else await run("Přidán sloupec „" + v.name + "“", () => store.addColumn(currentBudget(), rootId, v, index));
            }
        });
        wireColumnType(col);
    }

    /** Pořadí tří pevných sloupců částek (náhrada přetahování na mobilu). */
    async function amountOrderDialog(rootId) {
        const f = M.findChapter(currentBudget(), rootId);
        if (!f || !canManageBudget()) return;
        const order = amountOrderOf(f.root).slice();
        const L = AMOUNT_LABEL[f.kind];
        const entries = [];
        order.forEach((k, i) => {
            if (i > 0) entries.push({ label: (i + 1) + ". " + L[k] + " – posunout doleva", value: "l:" + i });
            else entries.push({ label: "1. " + L[k], value: "noop", disabled: true });
        });
        entries.push({ sep: true }, { label: "Výchozí pořadí", value: "reset" });
        const choice = await actionSheet("Pořadí částek", entries);
        let next = null;
        if (choice === "reset") next = M.AMOUNT_COLUMNS.slice();
        else if (choice && choice.indexOf("l:") === 0) {
            const i = Number(choice.slice(2));
            next = order.slice();
            next.splice(i - 1, 2, order[i], order[i - 1]);
        }
        if (next) {
            await runSafe("Změněno pořadí sloupců", () => store.setAmountOrder(currentBudget(), rootId, next));
            amountOrderDialog(rootId);
        }
    }

    // přetahování záhlaví: vlastní sloupce mezi sebou, částky mezi sebou, vždy v rámci jedné hlavní kapitoly
    let dragCol = null;

    function dropTarget(e) {
        const el = e.target.closest && e.target.closest("[data-drag]");
        if (!el || !dragCol) return null;
        if (el.getAttribute("data-drag") !== dragCol.group || el.getAttribute("data-root") !== dragCol.root) return null;
        const r = el.getBoundingClientRect();
        return { el, index: Number(el.getAttribute("data-index")), after: e.clientX > r.left + r.width / 2 };
    }

    function clearDropMarks() {
        document.querySelectorAll(".drop-before, .drop-after, .dragging").forEach(el => el.classList.remove("drop-before", "drop-after", "dragging"));
    }

    function setupColumnDrag() {
        document.addEventListener("dragstart", e => {
            const el = e.target.closest && e.target.closest("[data-drag]");
            if (!el) return;
            dragCol = { group: el.getAttribute("data-drag"), key: el.getAttribute("data-key"), root: el.getAttribute("data-root"), index: Number(el.getAttribute("data-index")) };
            el.classList.add("dragging");
            e.dataTransfer.effectAllowed = "move";
            try { e.dataTransfer.setData("text/plain", dragCol.key); } catch (_) { /* starší prohlížeče */ }
        });
        document.addEventListener("dragover", e => {
            const t = dropTarget(e);
            if (!t) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = "move";
            document.querySelectorAll(".drop-before, .drop-after").forEach(x => { if (x !== t.el) x.classList.remove("drop-before", "drop-after"); });
            t.el.classList.toggle("drop-before", !t.after);
            t.el.classList.toggle("drop-after", t.after);
        });
        document.addEventListener("drop", e => {
            const t = dropTarget(e);
            if (!t) return;
            e.preventDefault();
            const d = dragCol;
            dragCol = null;
            clearDropMarks();
            let to = t.index + (t.after ? 1 : 0);
            if (d.index < to) to--; // prvek se nejdřív vyjme
            if (to === d.index) return;
            if (d.group === "budget") {
                runSafe("Změněno pořadí rozpočtů", () => store.moveBudget(ui.year, d.key, to));
            } else if (d.group === "x") {
                runSafe("Sloupec přesunut", () => store.moveColumn(currentBudget(), d.key, to));
            } else {
                const f = M.findChapter(currentBudget(), d.root);
                if (!f) return;
                const order = amountOrderOf(f.root).filter(k => k !== d.key);
                order.splice(to, 0, d.key);
                runSafe("Změněno pořadí sloupců", () => store.setAmountOrder(currentBudget(), d.root, order));
            }
        });
        document.addEventListener("dragend", () => { dragCol = null; clearDropMarks(); });
    }

    async function chapterMenu(chapterId) {
        const b = currentBudget();
        const f = M.findChapter(b, chapterId);
        if (!f) return;
        const version = f.chapter.version;
        const rights = store.chapterRights(b, f.root.id);
        // hlavní kapitolu přesouvá a maže jen správce rozpočtu (s právem ke struktuře); podkapitoly ten, kdo smí měnit strukturu
        const place = f.depth === 1 ? canManageBudget() && rights.structure : rights.structure;
        const at = M.entryPos(b, chapterId); // podkapitola: místo mezi položkami a podkapitolami (hlavní: null)
        // zamčená kapitola (ona sama nebo nadřazená): bez úprav, přidávání a mazání; posun ano,
        // přesun jinam jen u kapitoly zamčené sama (s celým obsahem), ne z kapitoly zamčené nadřazenou
        const lock = M.chapterLock(b, chapterId);
        const inherited = lock && lock !== f.chapter;
        const locked = lock || M.subtreeLock(f.chapter); // obsahuje zamčenou podkapitolu → nelze smazat
        const entries = [];
        const edit = canEdit() && (rights.structure || rights.columns || canManageBudget());
        if ((edit && rights.structure && !lock) || canColorChapter(chapterId)) entries.push({ label: "Upravit název a údaje", value: "edit" });
        if (edit && rights.structure && !lock) entries.push(
            { label: "Přidat položku", value: "add-item" },
            { label: "Přidat podkapitolu", value: "add-sub" });
        if (edit && place) entries.push(
            { label: "Posunout nahoru", value: "up", disabled: (at ? at.index : f.index) === 0 },
            { label: "Posunout dolů", value: "down", disabled: at ? at.index === at.count - 1 : f.index === f.siblings.length - 1 });
        if (edit && place && !inherited) entries.push({ label: "Přesunout jinam…", value: "move" });
        if (edit && (rights.columns || canManageBudget())) entries.push({ label: "Sloupce kapitoly…", value: "columns" });
        if (inherited) entries.push({ sep: true }, { label: "Zamčeno kapitolou " + M.findChapter(b, lock.id).number + " " + (lock.name || ""), value: "locked", disabled: true });
        else if (canEdit() && rights.finalize) entries.push({ sep: true }, M.isChapterFinal(f.chapter)
            ? { label: "Odemknout kapitolu", value: "unlock" }
            : { label: "Zamknout kapitolu", value: "lock" });
        if (edit && place && !locked) entries.push({ sep: true }, { label: "Smazat kapitolu", value: "delete", danger: true });
        if (entries.length && entries[0].sep) entries.shift();
        if (entries.length) entries.unshift({ sep: true });
        entries.unshift({ label: "Kopírovat odkaz", value: "link" });
        const choice = await actionSheet(f.number + " " + (f.chapter.name || "Kapitola"), entries);
        if (choice === "lock" || choice === "unlock") setChapterLock(chapterId, choice === "lock");
        else if (choice === "link") copyLink({ view: "budget", year: ui.year, budget: budgetRef(b), chapter: chapterId }, "kapitolu");
        else if (choice === "edit") editChapterDialog(chapterId);
        else if (choice === "add-item") addItemDialog(chapterId);
        else if (choice === "add-sub") addChapterDialog(f.kind, chapterId);
        else if (choice === "up") runSafe("Kapitola posunuta nahoru", () => store.shiftChapter(currentBudget(), chapterId, -1));
        else if (choice === "down") runSafe("Kapitola posunuta dolů", () => store.shiftChapter(currentBudget(), chapterId, 1));
        else if (choice === "move") moveChapterDialog(chapterId);
        else if (choice === "columns") columnsDialog(chapterId);
        else if (choice === "delete") {
            const c = M.countSubtree(f.chapter);
            const detail = c.chapters > 1
                ? `Smaže se celá kapitola <b>${esc(f.number)} ${esc(f.chapter.name)}</b> včetně ${c.chapters - 1} podkapitol a ${c.items} položek.`
                : `Smaže se kapitola <b>${esc(f.number)} ${esc(f.chapter.name)}</b> a ${c.items} položek.`;
            if (await confirmDialog("Smazat kapitolu?", detail + (store.mode === "local" ? " Akci lze vrátit tlačítkem Zpět." : ""), "Smazat", true)) {
                try {
                    await run("Smazána kapitola „" + (f.chapter.name || f.number) + "“", () => store.deleteChapter(currentBudget(), chapterId, version));
                } catch (e) {
                    if (isConflict(e) && e.current) {
                        if (await confirmDialog("Kapitola byla mezitím změněna", `Kapitolu mezitím upravil jiný uživatel (nyní: ${esc(e.current.name)}). Přesto ji smazat i s obsahem?`, "Přesto smazat", true)) {
                            await runSafe("Smazána kapitola", () => store.deleteChapter(currentBudget(), chapterId, e.current.version));
                        }
                    } else {
                        render();
                        toast(e.message);
                    }
                }
            }
        }
    }

    function moveChapterDialog(chapterId) {
        const b = currentBudget();
        const f = M.findChapter(b, chapterId);
        const targets = M.chapterMoveTargets(b, chapterId).filter(t => t.parentId
            ? store.chapterRights(b, M.findChapter(b, t.parentId).root.id).structure
            : canManageBudget());
        const opts = targets.map((t, i) => {
            const current = (t.parentId === null && f.depth === 1 && t.kind === f.kind) || (f.parent && t.parentId === f.parent.id);
            const indent = t.depth ? "  ".repeat(t.depth) : "";
            return `<option value="${i}"${current ? " selected" : ""}>${indent}${esc(t.parentId ? "do " + t.label : t.label)}</option>`;
        }).join("");
        let pending = null; // přesun, který čeká na potvrzení ztráty hodnot sloupců
        openDialog({
            title: "Přesunout kapitolu " + f.number,
            body: `<label class="field"><span>Kam (kapitola se přesune na konec cíle i s podkapitolami a položkami)</span><select name="target">${opts}</select></label>`,
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Přesunout", value: "ok", cls: "btn-primary" }],
            onSubmit: async (_, form) => {
                const t = targets[Number(formValues(form).target)];
                const target = { parentId: t.parentId, kind: t.kind };
                if (M.moveChapterLostColumns(currentBudget(), chapterId, target).length) { pending = target; return; }
                await run("Kapitola přesunuta", () => store.moveChapter(currentBudget(), chapterId, target));
            }
        }).then(() => { if (pending) moveChapterTo(chapterId, pending); });
    }

    /**
     * Přesune kapitolu i s obsahem. target = { parentId, kind?, index?, mixed? } (index = pořadí mezi podkapitolami cíle,
     * mixed = pořadí mezi položkami i podkapitolami cíle).
     * Má-li cílová hlavní kapitola jiné volitelné sloupce a položky kapitoly v nich vyplněné hodnoty, nejdřív se zeptá.
     */
    async function moveChapterTo(chapterId, target) {
        const b = currentBudget();
        const f = b && M.findChapter(b, chapterId);
        if (!f || (target.parentId && !M.findChapter(b, target.parentId))) return;
        const lost = M.moveChapterLostColumns(b, chapterId, target);
        if (lost.length && !(await confirmLoss(b, f.root.id, target.parentId, lost,
            `kapitolu <b>${esc(f.number + " " + (f.chapter.name || ""))}</b>`, "Položky kapitoly dostanou"))) return;
        await runSafe("Kapitola přesunuta", () => store.moveChapter(currentBudget(), chapterId, target));
    }

    // ------------------------------------------------------------ akce: roky a rozpočty

    /**
     * Nový rok. Při kopii z jiného roku se volí, které rozpočty zkopírovat, zda i se strukturou
     * (kapitoly, podkapitoly, položky, sloupce) a zda s naplánovanými/přidělenými částkami. Čerpání se nekopíruje.
     */
    function addYearDialog() {
        const years = state().years;
        const last = years.length ? years[years.length - 1].year : null;
        const suggestion = last ? last + 1 : new Date().getFullYear();
        const copyOpts = years.slice().sort((a, b) => b.year - a.year).map(y => `<option value="${y.year}"${y.year === last ? " selected" : ""}>Zkopírovat z roku ${y.year}</option>`).join("");
        const p = openDialog({
            title: "Nový rok",
            body: field("year", "Rok", String(suggestion), { number: true, required: true })
                + `<label class="field"><span>Obsah</span><select name="copy" id="nyCopy"><option value="">Prázdný rok (bez rozpočtů)</option>${copyOpts}</select></label>
                   <div id="nyCopyOpts">
                     <fieldset class="ny-budgets"><legend>Rozpočty ke zkopírování</legend><div id="nyBudgets" class="ny-list"><p class="muted small">Načítám…</p></div></fieldset>
                     <label class="check"><input type="checkbox" name="structure" id="nyStructure" checked> Kopírovat strukturu (kapitoly, podkapitoly, položky, sloupce)</label>
                     <label class="check"><input type="checkbox" name="amounts" id="nyAmounts" checked> Kopírovat alokované částky</label>
                     <p class="muted small">Čerpání se do nového roku nekopíruje. Bez struktury vzniknou prázdné rozpočty se stejným názvem.${store.mode === "remote" ? " Přístupy uživatelů k rozpočtům platí i v novém roce." : ""}</p>
                   </div>`,
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Založit", value: "ok", cls: "btn-primary" }],
            onSubmit: async (_, form) => {
                const v = formValues(form);
                const year = Number(v.year);
                if (!Number.isInteger(year) || year < 1900 || year > 2999) throw new Error("Neplatný rok.");
                const source = v.copy ? Number(v.copy) : null;
                const opts = {};
                if (source !== null) {
                    const boxes = [...form.querySelectorAll("input[data-ny-code]")];
                    if (!boxes.length) throw new Error("Seznam rozpočtů se ještě načítá.");
                    const codes = boxes.filter(b => b.checked).map(b => b.getAttribute("data-ny-code"));
                    if (!codes.length) throw new Error("Vyberte aspoň jeden rozpočet, nebo zvolte prázdný rok.");
                    if (codes.length < boxes.length) opts.codes = codes;
                    if (!form.querySelector("#nyStructure").checked) opts.structure = false;
                    opts.resetAllocated = !form.querySelector("#nyAmounts").checked;
                }
                await run("Založen rok " + year, async () => {
                    await store.addYear(year, source, opts);
                    ui.year = year;
                    ui.budget = null;
                    await store.loadYear(year);
                });
            }
        }).then(() => renderYears());

        let seq = 0;
        const loadBudgets = async () => {
            const year = $("nyCopy").value;
            $("nyCopyOpts").hidden = !year;
            if (!year) return;
            const my = ++seq;
            $("nyBudgets").innerHTML = `<p class="muted small">Načítám…</p>`;
            try {
                const list = await store.listYearBudgets(Number(year));
                if (my !== seq || !$("nyBudgets")) return;
                $("nyBudgets").innerHTML = list.length
                    ? list.map(b => `<label class="check"><input type="checkbox" data-ny-code="${esc(b.code)}" checked> ${esc(b.name)}</label>`).join("")
                    : `<p class="muted small">V roce ${esc(year)} není žádný rozpočet.</p>`;
            } catch (e) {
                if (my === seq && $("nyBudgets")) $("nyBudgets").innerHTML = `<p class="form-error">${esc(e.message)}</p>`;
            }
        };
        const syncAmounts = () => {
            const on = $("nyStructure").checked;
            $("nyAmounts").disabled = !on;
            $("nyAmounts").closest("label").classList.toggle("is-disabled", !on);
        };
        $("nyCopy").addEventListener("change", loadBudgets);
        $("nyStructure").addEventListener("change", syncAmounts);
        loadBudgets();
        syncAmounts();
        return p;
    }

    function renameYearDialog(year) {
        year = Number(year === undefined ? ui.year : year);
        if (!M.getYear(state(), year)) return;
        openDialog({
            title: "Přejmenovat rok " + year,
            body: field("year", "Nový rok", String(year), { number: true, required: true })
                + `<p class="muted small">Všechny rozpočty roku ${esc(year)} se i s kapitolami, položkami, čerpáním, právy a historií přesunou pod nový rok.</p>`,
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Přejmenovat", value: "ok", cls: "btn-primary" }],
            onSubmit: async (_, form) => {
                const v = formValues(form);
                const next = Number(v.year);
                if (!Number.isInteger(next) || next < 1900 || next > 2999) throw new Error("Neplatný rok.");
                if (next === year) return;
                if (M.getYear(state(), next)) throw new Error("Rok " + next + " už existuje.");
                await run("Rok " + year + " přejmenován na " + next, async () => {
                    await store.renameYear(year, next);
                    if (ui.year === year) ui.year = next;
                });
            }
        }).then(() => renderYears());
    }

    /** Uzavření (lock = true) nebo odemčení roku po potvrzení. */
    async function lockYearDialog(year, lock) {
        year = Number(year);
        const y = M.getYear(state(), year);
        if (!y || !!y.locked === lock) return;
        const ok = lock
            ? await confirmDialog("Uzavřít rok " + year + "?",
                "Všechny rozpočty roku " + year + " budou pro všechny jen ke čtení – nepůjde v nich nic přidat, změnit ani smazat. "
                + "Každý dál uvidí totéž co dosud. Rok půjde znovu odemknout.", "Uzavřít rok")
            : await confirmDialog("Odemknout rok " + year + "?",
                "Rozpočty roku " + year + " půjde znovu upravovat podle práv jednotlivých rolí.", "Odemknout");
        if (!ok) return;
        await runSafe((lock ? "Rok " + year + " uzavřen" : "Rok " + year + " odemčen"), () => store.setYearLocked(year, lock));
    }

    function deleteYearDialog(year) {
        year = Number(year === undefined ? ui.year : year);
        const y = M.getYear(state(), year);
        if (!y) return;
        const count = y.budgets.length;
        const what = count === 0 ? "Rok zatím nemá žádný rozpočet."
            : count === 1 ? "Smaže se i <b>1 rozpočet</b> se všemi kapitolami, položkami, čerpáním a historií."
            : `Smažou se i <b>všechny rozpočty roku (${count})</b> se všemi kapitolami, položkami, čerpáním a historií.`;
        openDialog({
            title: "Smazat rok " + year + "?",
            body: `<p>${what}`
                + (store.mode === "local" ? " Akci lze vrátit tlačítkem Zpět." : " Akci nelze vrátit (obnova jen ze zálohy).") + `</p>`
                + field("confirm", "Pro potvrzení napište rok " + year, "", { required: true, maxlength: 4, number: true }),
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Smazat rok", value: "ok", cls: "btn-danger" }],
            onSubmit: async (_, form) => {
                const v = formValues(form);
                if (String(v.confirm || "").trim() !== String(year)) throw new Error("Rok nesouhlasí – nic nebylo smazáno.");
                await run("Smazán rok " + year, async () => {
                    await store.deleteYear(year);
                    if (ui.year === year) {
                        ui.year = null;
                        ui.budget = null;
                        ensureSelection();
                        if (ui.year !== null) await store.loadYear(ui.year);
                    }
                });
            }
        }).then(() => renderYears());
    }

    function addBudgetDialog() {
        openDialog({
            title: "Nový rozpočet v roce " + ui.year,
            body: field("name", "Název", "", { required: true, maxlength: 100 })
                + `<label class="check"><input type="checkbox" name="starter" checked> Založit první výdajovou kapitolu a kapitolu zdrojů</label>`
                + (store.mode === "remote" ? `<p class="muted small">Nový rozpočet uvidíte jen vy${store.isAdmin() ? " (a další administrátoři)" : " a administrátor"}. Ostatním přístup přidá administrátor v Administraci → Oprávnění.</p>` : ""),
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Založit", value: "ok", cls: "btn-primary" }],
            onSubmit: async (_, form) => {
                const v = formValues(form);
                await run("Založen rozpočet " + String(v.name || "").trim(), async () => {
                    ui.budget = await store.addBudget(ui.year, "", v.name, !!v.starter);
                    ui.view = "budget";
                });
            }
        });
    }

    /** Nabídka ☰: záloha, export a tisk celého roku, načtení ze serveru, nastavení. */
    async function manageDialog() {
        const y = currentYear();
        const local = store.mode === "local";
        const yl = y ? " " + y.year : "";
        const entries = [];
        // Záloha JSON obsahuje data všech rozpočtů – nabízí se jen administrátorovi (v lokálním režimu je jím uživatel vždy).
        if (store.isAdmin()) entries.push({ label: "Exportovat zálohu (JSON)", value: "export", icon: "download" });
        entries.push(
            { label: "Exportovat rok" + yl, value: "xlsx", icon: "sheet", disabled: !y || !y.budgets.length },
            { label: "Tisk – celý rok" + yl, value: "print", icon: "print", disabled: !y || !y.budgets.length }
        );
        // stav otevřeného rozpočtu k datu (zpětný report z historie změn)
        const openBudget = ui.view === "budget" ? M.getBudget(state(), ui.year, ui.budget) : null;
        if (openBudget && canAsOf()) entries.push({ label: "Zobrazit k datu…", value: "asof", icon: "calendar" });
        // ruční načtení ze serveru je jen pomůcka pro administrátora (data se jinak obnovují sama)
        if (!local && store.isAdmin()) entries.push({ label: "Načíst znovu ze serveru", value: "refresh", icon: "refresh" });
        if (local) {
            entries.push({ sep: true },
                { label: "Importovat zálohu…", value: "import", icon: "upload" },
                { label: "Obnovit ukázková data…", value: "reset", icon: "trash", danger: true });
        }
        entries.push({ sep: true }, { label: "Nápověda", value: "help", icon: "help" }, { label: "Nastavení", value: "settings", icon: "settings" });
        if (!local) entries.push({ sep: true }, { label: "Odhlásit se", value: "signout", icon: "logout" });
        const r = $("menuBtn").getBoundingClientRect();
        // záhlaví: přihlášený uživatel (tučně) a jeho role (šedě)
        const u = !local && store.user;
        const header = u ? {
            title: u.displayName || u.email || "",
            subtitle: u.roleNames && u.roleNames.length ? u.roleNames.join(", ") : (u.isAdmin ? "Administrátor" : "bez role")
        } : null;
        const choice = await popupMenu(entries, { x: r.right, y: r.bottom + 4, alignRight: true, returnFocus: $("menuBtn"), header });
        if (choice === "export" && store.isAdmin()) exportJson();
        else if (choice === "xlsx") exportYearXlsx();
        else if (choice === "print") printYear();
        else if (choice === "asof" && openBudget) asOfDialog(openBudget.code);
        else if (choice === "refresh" && store.isAdmin()) runSafe("Načteno ze serveru", () => store.refresh());
        else if (choice === "import") $("importFile").click();
        else if (choice === "settings") { ui.view = "settings"; saveUi(); render(); window.scrollTo({ top: 0 }); }
        else if (choice === "help") openHelp();
        else if (choice === "signout") pushOnSignOut().then(() => store.signOut()).then(() => showLogin(""));
        else if (choice === "reset") {
            if (await confirmDialog("Obnovit ukázková data?", "Všechna data v tomto prohlížeči se nahradí ukázkovými. Doporučujeme nejdřív exportovat zálohu.", "Nahradit", true)) {
                runSafe("Obnovena ukázková data", async () => { await store.resetSample(); ui.year = null; });
            }
        }
    }

    // ------------------------------------------------------------ akce rozpočtu (kontextové menu záložky)

    function budgetByCode(code) { return M.getBudget(state(), ui.year, code); }

    /** Nabídka akcí rozpočtu: pravé tlačítko na záložce, na dotykovém displeji podržení prstu. */
    async function budgetMenu(code, pos) {
        const y = currentYear();
        const b = budgetByCode(code);
        if (!y || !b) return;
        const admin = store.canManageBudget(b); // administrátor a správce rozpočtu (ne v uzavřeném roce)
        const i = y.budgets.indexOf(b);
        const entries = [];
        if (b.code !== ui.budget || ui.view !== "budget") entries.push({ label: "Otevřít", value: "open", icon: "open" });
        if (admin) entries.push({ label: "Přejmenovat…", value: "rename", icon: "edit" });
        // kopie z uzavřeného roku do otevřeného jde (zdroj se nemění)
        if (store.managesBudget(b) && state().years.some(x => !x.locked)) entries.push({ label: "Duplikovat…", value: "duplicate", icon: "copy" });
        if (admin) {
            entries.push(
                { label: "Posunout doleva", value: "left", icon: "left", disabled: i === 0 },
                { label: "Posunout doprava", value: "right", icon: "right", disabled: i === y.budgets.length - 1 });
        }
        if (entries.length) entries.push({ sep: true });
        if (hasHistory()) entries.push({ label: "Historie změn", value: "history", icon: "history" });
        if (canSpendChart()) entries.push({ label: "Vývoj čerpání", value: "spend", icon: "chart" });
        if (canAsOf()) entries.push({ label: "Zobrazit k datu…", value: "asof", icon: "calendar" });
        entries.push(
            { label: "Kopírovat odkaz", value: "link", icon: "link" },
            { label: "Exportovat do Excelu", value: "xlsx", icon: "sheet" },
            { label: "Tisk / PDF", value: "print", icon: "print" });
        if (admin) entries.push({ sep: true }, { label: "Smazat rozpočet…", value: "delete", icon: "trash", danger: true });

        const choice = await popupMenu(entries, Object.assign({ label: "Rozpočet " + b.name }, pos));
        if (!choice) return;
        const open = () => { ui.budget = b.code; ui.view = "budget"; saveUi(); render(); };
        if (choice === "open") { open(); window.scrollTo({ top: 0 }); }
        else if (choice === "rename") renameBudgetDialog(b.code);
        else if (choice === "duplicate") duplicateBudgetDialog(b.code);
        else if (choice === "left" || choice === "right") shiftBudget(b.code, choice === "left" ? -1 : 1);
        else if (choice === "history") openBell("budget", b.code);
        else if (choice === "spend") openSpendDialog(b.code);
        else if (choice === "asof") asOfDialog(b.code);
        else if (choice === "link") copyLink({ view: "budget", year: ui.year, budget: budgetRef(b) }, "rozpočet");
        else if (choice === "xlsx") exportXlsx([b], fileName(b.name) + "_" + ui.year + ".xlsx", "budget");
        else if (choice === "print") { open(); setTimeout(() => window.print(), 50); }
        else if (choice === "delete") deleteBudgetDialog(b.code);
    }

    function shiftBudget(code, delta) {
        const y = currentYear();
        const i = y ? y.budgets.findIndex(x => x.code === code) : -1;
        if (i < 0) return;
        runSafe("Změněno pořadí rozpočtů", () => store.moveBudget(y.year, code, i + delta));
    }

    function renameBudgetDialog(code) {
        const b = budgetByCode(code || ui.budget);
        if (!b) return;
        const year = ui.year;
        openDialog({
            title: "Přejmenovat rozpočet",
            body: field("name", "Název", b.name, { required: true, maxlength: 100 }),
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Uložit", value: "ok", cls: "btn-primary" }],
            onSubmit: async (_, form) => {
                const v = formValues(form);
                await run("Rozpočet přejmenován", () => store.renameBudget(year, b.code, v.name));
            }
        });
    }

    function duplicateBudgetDialog(code) {
        const b = budgetByCode(code || ui.budget);
        if (!b) return;
        const srcYear = ui.year;
        const years = state().years.filter(y => !y.locked).map(y => y.year); // do uzavřeného roku kopírovat nelze
        if (!years.length) return;
        const pick = years.includes(srcYear) ? srcYear : years[years.length - 1];
        const yearOpts = years.slice().sort((a, b) => b - a).map(y => `<option value="${y}"${y === pick ? " selected" : ""}>${y}</option>`).join("");
        openDialog({
            title: "Duplikovat rozpočet " + b.name,
            body: field("name", "Název", (b.name + " (kopie)").slice(0, 100), { required: true, maxlength: 100 })
                + `<label class="field"><span>Do roku</span><select name="year">${yearOpts}</select></label>
                   <label class="field"><span>Částky</span><select name="amounts">
                     <option value="allocated">Zachovat naplánované částky, vynulovat čerpání</option>
                     <option value="all">Zachovat naplánováno i čerpáno</option>
                     <option value="none">Vynulovat všechny částky</option></select></label>`
                + `<p class="muted small">Zkopírují se kapitoly, podkapitoly, položky, poznámky i vlastní sloupce.`
                + (store.mode === "remote" ? ` Kopie ve stejném roce je nový rozpočet: uvidíte ji jen vy${store.isAdmin() ? " (a další administrátoři)" : " a administrátor"}, ostatním přístup přidá administrátor v Administraci. Kopie do jiného roku, kde rozpočet ještě není, pokračuje se stejnými přístupy.` : "")
                + `</p>`,
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Duplikovat", value: "ok", cls: "btn-primary" }],
            onSubmit: async (_, form) => {
                const v = formValues(form);
                const target = Number(v.year);
                await run("Zkopírován rozpočet " + b.name, async () => {
                    const created = await store.duplicateBudget(srcYear, b.code, target, "", v.name, v.amounts);
                    ui.year = target;
                    ui.budget = created;
                    ui.view = "budget";
                    if (target !== srcYear) await store.loadYear(target);
                });
            }
        });
    }

    function deleteBudgetDialog(code) {
        const b = budgetByCode(code || ui.budget);
        if (!b) return;
        const year = ui.year;
        openDialog({
            title: "Smazat rozpočet?",
            body: `<p>Rozpočet <b>${esc(b.name)}</b> v roce ${esc(year)} bude odstraněn i se všemi kapitolami a položkami.`
                + (store.mode === "local" ? " Akci lze vrátit tlačítkem Zpět." : " Akci nelze vrátit (obnova jen ze zálohy).") + `</p>`
                + field("confirm", "Pro potvrzení napište název rozpočtu: " + b.name, "", { required: true, maxlength: 100, autocomplete: "off" }),
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Smazat", value: "ok", cls: "btn-danger" }],
            onSubmit: async (_, form) => {
                const v = formValues(form);
                if (String(v.confirm || "").trim().toLowerCase() !== String(b.name).trim().toLowerCase()) throw new Error("Název nesouhlasí – rozpočet nebyl smazán.");
                await run("Smazán rozpočet " + b.name, () => store.deleteBudget(year, b.code));
            }
        });
    }

    /** Změna vlastního hesla; forced = po dočasném heslu od administrátora (nejde zavřít, jen odhlásit),
     *  "recovery" = po kliknutí na odkaz pro obnovu hesla z e-mailu. */
    function changePasswordDialog(forced) {
        const recovery = forced === "recovery";
        return openDialog({
            title: recovery ? "Nastavte si nové heslo" : forced ? "Zvolte si vlastní heslo" : "Změnit heslo",
            locked: !!forced,
            body: (recovery
                ? `<p class="muted small">Otevřeli jste odkaz pro obnovu hesla. Zvolte si nové heslo.</p>`
                : forced
                ? `<p class="muted small">Přihlásili jste se dočasným heslem od administrátora. Než budete pokračovat, zvolte si vlastní heslo.</p>`
                : field("current", "Současné heslo", "", { type: "password", required: true, autocomplete: "current-password" }))
                + field("password", "Nové heslo (alespoň 8 znaků)", "", { type: "password", required: true, autocomplete: "new-password" })
                + field("password2", "Nové heslo znovu", "", { type: "password", required: true, autocomplete: "new-password" }),
            actions: [forced ? { label: "Odhlásit se", value: "cancel" } : { label: "Zrušit", value: "cancel" },
                { label: forced ? "Uložit heslo" : "Změnit", value: "ok", cls: "btn-primary" }],
            onSubmit: async (_, form) => {
                const v = new FormData(form);
                const p1 = String(v.get("password") || ""), p2 = String(v.get("password2") || "");
                if (!forced && !v.get("current")) throw new Error("Zadejte současné heslo.");
                if (p1.length < 8) throw new Error("Heslo musí mít alespoň 8 znaků.");
                if (p1 !== p2) throw new Error("Hesla se neshodují.");
                await store.changePassword(p1, forced ? undefined : String(v.get("current") || ""));
                toast("Heslo změněno");
            }
        }).then(v => {
            if (forced && v === null) store.signOut().then(() => showLogin(""));
            return v;
        });
    }

    // ------------------------------------------------------------ export / import

    /** Název souboru z názvu rozpočtu (bez znaků, které systémy v názvech souborů nedovolí). */
    function fileName(name) {
        return String(name || "rozpocet").replace(/[\\/:*?"<>|]+/g, "_").replace(/\s+/g, "_").slice(0, 60) || "rozpocet";
    }

    function download(filename, text, type) {
        const blob = new Blob([text], { type });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    function stamp() {
        const d = new Date();
        const p = n => String(n).padStart(2, "0");
        return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + "_" + p(d.getHours()) + p(d.getMinutes());
    }

    async function exportJson() {
        setBusy(true);
        try {
            const data = await store.exportState();
            download("rozpocet-zaloha_" + stamp() + ".json", JSON.stringify(data, null, 2), "application/json");
            meta.lastExport = new Date().toISOString();
            meta.changesSinceExport = 0;
            saveMeta();
            renderFooter();
            toast("Záloha exportována");
        } catch (e) {
            toast("Export selhal: " + e.message);
        } finally {
            setBusy(false);
        }
    }

    /** Rozpočet pro export bez sloupců, které má uživatel podle práv skryté; hiddenOf vrací skryté klíče hlavní kapitoly. */
    function exportView(b) {
        const hiddenOf = rootId => store.chapterRights(b, rootId).hidden;
        return { budget: M.maskBudget(b, hiddenOf), hiddenOf };
    }

    /** Sešit Excel: u více rozpočtů úvodní list Přehled, pak list za každý rozpočet (vzorce, formátování, bez maker). */
    function exportXlsx(budgets, filename, scope) {
        const s = appSettings();
        // Zdroje vypadají stejně jako výdaje (jako v aplikaci), i když je uživatel nemůže měnit
        const views = budgets.map(exportView);
        const sheets = M.workbookSheets(views, ui.year, window.XlsxWriter.sheetNames,
            { title: M.appTitle(s), warnPercent: s && s.warnPercent, date: new Date(), author: exportAuthor() });
        const bytes = window.XlsxWriter.build(sheets);
        download(filename, bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
        logExport(budgets, "xlsx", scope || "budget");
    }

    // ------------------------------------------------------------ razítko tisku a exportu, záznam do historie

    /** Jméno přihlášeného pro hlavičku tisku a exportu (v režimu bez přihlášení prázdné – jen datum). */
    function exportAuthor() {
        return store.mode === "remote" && store.user ? (store.user.displayName || store.user.email || "") : "";
    }

    let lastExportLog = { key: "", at: 0 };
    /** Zapíše tisk / export do historie změn (databázový režim). Chyba zápisu export nezastaví. */
    function logExport(budgets, format, scope) {
        if (store.mode !== "remote" || !store.logExport || !budgets || !budgets.length) return;
        // některé prohlížeče ohlásí jeden tisk dvakrát
        const key = format + "|" + scope + "|" + budgets.map(b => b.id).join(",");
        const now = Date.now();
        if (format === "print" && lastExportLog.key === key && now - lastExportLog.at < 5000) return;
        lastExportLog = { key, at: now };
        store.logExport(budgets.map(b => b.id), format, scope).catch(() => {});
    }

    /** Hlavička tisku: název (rozpočet a rok) a vpravo „Vytvořeno <datum a čas> · <jméno>“. */
    function printHeadHtml(title) {
        return `<span class="ph-title">${esc(title)}</span><span class="ph-stamp">Vytvořeno ${esc(M.exportStamp(new Date(), exportAuthor()))}</span>`;
    }

    // tisk z nabídky i z prohlížeče (Ctrl+P): doplní hlavičku s časem a autorem a zapíše tisk do historie
    window.addEventListener("beforeprint", () => {
        const y = currentYear();
        const title = M.appTitle(appSettings());
        if (document.body.classList.contains("print-year")) {
            const head = $("printYearHead");
            if (head) head.innerHTML = printHeadHtml(title + (y ? " " + y.year : ""));
            if (y) logExport(y.budgets, "print", "year");
            return;
        }
        const b = ui.view === "budget" ? currentBudget() : null;
        const el = $("printHead");
        if (el) {
            el.innerHTML = printHeadHtml(b ? b.name + " – " + title.replace(/^Rozpočet\b/, "rozpočet") + " " + ui.year + (b.asOf ? " – stav k " + M.formatAsOf(b.asOf) : "")
                : title + (y ? " " + y.year : ""));
        }
        if (b) logExport([b], "print", "budget");
    });

    /** Sešit Excel za aktuální rok: každý rozpočet (ke kterému má uživatel přístup) na vlastním listu. */
    function exportYearXlsx() {
        const y = currentYear();
        if (!y || !y.budgets.length) return;
        exportXlsx(y.budgets, "rozpocet_" + y.year + ".xlsx", "year");
        toast("Exportován rok " + y.year + " do Excelu");
    }

    /** Tisk / PDF celého roku: všechny rozpočty za sebou, každý od nové stránky. */
    function printYear() {
        const y = currentYear();
        if (!y || !y.budgets.length) return;
        const amount = n => esc(money(n));
        const html = y.budgets.map(src => {
            const { budget: b, hiddenOf } = exportView(src);
            const names = M.csvColumnNames(b);
            const s = M.budgetSummary(b);
            let kind = null;
            const rows = M.flattenBudget(b).map(r => {
                let pre = "";
                if (r.kind !== kind) { kind = r.kind; pre = `<tr class="p-kind"><td colspan="${6 + names.length}">${kind === "income" ? "Zdroje" : "Výdaje"}</td></tr>`; }
                const ch = r.type === "chapter";
                const hid = hiddenOf(r.root);
                const cellAmt = k => `<td class="num">${hid.has(k) ? "" : esc(amtCol(r[k]))}</td>`;
                return pre + `<tr class="${ch ? "p-chapter" : "p-item"}"><td>${esc(r.number)}</td><td style="padding-left:${6 + (r.depth - 1) * 14}px">${esc(r.name)}</td>`
                    + cellAmt("allocated") + cellAmt("spent") + cellAmt("remaining") + `<td>${esc(r.note)}</td>`
                    + r.extra.map((v, i) => `<td${typeof v === "number" ? ` class="num"` : ""}>${esc(typeof v === "number" ? (r.extraCur[i] ? M.formatCurrency(v, r.extraCur[i]) : fmtNum.format(v)) : v)}</td>`).join("") + `</tr>`;
            }).join("");
            return `<section class="p-budget"><h2>${esc(b.name)} <small>${esc(y.year)}</small></h2>
                <p class="p-sum">Zdroje ${amount(s.income)} (přijato ${amount(s.received)}) · Naplánováno na výdaje ${amount(s.allocated)} · Vyčerpáno ${amount(s.spent)} · K rozdělení ${amount(s.unassigned)} · Zbývá dočerpat ${amount(s.remaining)}</p>
                <table><thead><tr><th>Číslo</th><th>Název</th><th class="num">Alokováno${CUR}</th><th class="num">Vyčerpáno${CUR}</th><th class="num">Zbývá${CUR}</th><th>Poznámka</th>${names.map(n => `<th>${esc(n)}</th>`).join("")}</tr></thead><tbody>${rows}</tbody></table></section>`;
        }).join("");
        let el = $("printYear");
        if (!el) { el = document.createElement("div"); el.id = "printYear"; document.body.appendChild(el); }
        el.innerHTML = `<div class="print-head" id="printYearHead">${printHeadHtml(M.appTitle(appSettings()) + " " + y.year)}</div>` + html;
        document.body.classList.add("print-year");
        const cleanup = () => { document.body.classList.remove("print-year"); el.innerHTML = ""; window.removeEventListener("afterprint", cleanup); };
        window.addEventListener("afterprint", cleanup);
        setTimeout(() => window.print(), 50);
    }

    function importJson(file) {
        const reader = new FileReader();
        reader.onload = async () => {
            let next;
            try {
                next = M.normalizeState(JSON.parse(String(reader.result)));
            } catch (e) {
                toast("Import selhal: " + (e instanceof SyntaxError ? "soubor není platný JSON." : e.message));
                return;
            }
            const yrs = next.years.map(y => y.year).join(", ") || "žádné";
            if (await confirmDialog("Importovat zálohu?", `Soubor obsahuje roky: <b>${esc(yrs)}</b>. Současná data v prohlížeči budou nahrazena (akci lze vrátit tlačítkem Zpět).`, "Importovat", true)) {
                runSafe("Záloha importována", () => store.importState(next));
            }
        };
        reader.readAsText(file);
    }

    // ------------------------------------------------------------ nová verze aplikace

    /*
     * Po nasazení nové verze by otevřená karta (třeba připnutá záložka) běžela dál na staré, dokud ji
     * uživatel ručně neobnoví. Aplikace se proto při návratu na kartu, po obnovení připojení a každých
     * 5 minut zeptá serveru, zda se její soubory změnily (js/version.js). Když ano:
     *  - karta je na pozadí a nic není rozepsané → stránka se obnoví hned (uživatel nic nepozná);
     *  - jinak se ukáže lišta „Je k dispozici nová verze“ s tlačítkem Načíst; když nic není rozepsané,
     *    stránka se sama obnoví po krátkém odpočtu; s otevřeným formulářem se čeká, až ho uživatel
     *    uloží nebo zavře (rozepsané hodnoty se navíc průběžně ukládají jako koncept).
     */
    const RELOAD_COUNTDOWN = 10; // s
    let versionWatcher = null;
    let versionCheckedAt = 0;
    let versionChecking = false;
    let newVersion = false;
    let reloadTimer = null;
    let reloadLeft = 0;

    /** Je něco rozepsané nebo probíhá ukládání? (pak se stránka sama neobnoví) */
    function editingInProgress() {
        if ($("dialog").open) return true;
        if (document.body.classList.contains("busy")) return true;
        const a = document.activeElement;
        if (!a) return false;
        if (a.isContentEditable || a.tagName === "TEXTAREA" || a.tagName === "SELECT") return true;
        return a.tagName === "INPUT" && !/^(button|submit|reset|checkbox|radio|range|color|file|image)$/i.test(a.type || "");
    }

    function readSession(key) { try { return sessionStorage.getItem(key); } catch (e) { return null; } }
    function writeSession(key, value) { try { sessionStorage.setItem(key, value); } catch (e) { /* jen pojistka */ } }

    function reloadNow(auto) {
        if (auto) writeSession(RELOAD_KEY, String(Date.now()));
        clearInterval(reloadTimer);
        reloadTimer = null;
        Promise.race([flushPrefs(), new Promise(r => setTimeout(r, 1500))]).then(() => location.reload());
    }

    /** Lišta s nabídkou načíst novou verzi (a odpočtem automatického obnovení). */
    function drawVersionBar() {
        const el = $("versionBar");
        if (!newVersion) { el.hidden = true; return; }
        const waiting = editingInProgress();
        const text = waiting
            ? "Je k dispozici nová verze aplikace. Načte se sama, až dokončíte rozepsanou úpravu."
            : reloadTimer && reloadLeft > 0
                ? "Je k dispozici nová verze aplikace. Načte se za " + reloadLeft + " s."
                : "Je k dispozici nová verze aplikace.";
        el.querySelector(".version-text").textContent = text;
        el.hidden = false;
    }

    /** Každou sekundu: odpočet, nebo čekání na dokončení rozepsané úpravy. */
    function reloadTick() {
        if (!newVersion) return;
        if (editingInProgress()) { reloadLeft = RELOAD_COUNTDOWN; drawVersionBar(); return; }
        if (document.hidden) { reloadNow(true); return; }
        reloadLeft--;
        if (reloadLeft <= 0) { reloadNow(true); return; }
        drawVersionBar();
    }

    function onNewVersion() {
        if (newVersion) return;
        newVersion = true;
        // ať se při obnovení načte i nový service worker
        if (navigator.serviceWorker && navigator.serviceWorker.getRegistration) {
            navigator.serviceWorker.getRegistration().then(r => r && r.update()).catch(() => { /* nevadí */ });
        }
        if (!V.reloadAllowed(readSession(RELOAD_KEY), Date.now())) { drawVersionBar(); return; } // jen nabídnout
        if (document.hidden && !editingInProgress()) { reloadNow(true); return; }
        reloadLeft = RELOAD_COUNTDOWN;
        reloadTimer = setInterval(reloadTick, 1000);
        drawVersionBar();
    }

    async function checkVersion(force) {
        if (!versionWatcher || newVersion || versionChecking) return;
        if (!force && Date.now() - versionCheckedAt < V.MIN_INTERVAL) return;
        if (navigator.onLine === false) return;
        versionChecking = true;
        versionCheckedAt = Date.now();
        try {
            if (await versionWatcher.check()) onNewVersion();
        } finally {
            versionChecking = false;
        }
    }

    function setupVersionCheck() {
        if (!V || !/^https?:$/.test(location.protocol) || typeof fetch !== "function") return;
        const base = location.href.replace(/[?#].*$/, "").replace(/[^/]*$/, "");
        versionWatcher = new V.VersionWatcher((url, opts) => fetch(url, opts), base);
        checkVersion(true); // výchozí otisk hned při načtení
        document.addEventListener("visibilitychange", () => { if (!document.hidden) checkVersion(false); });
        window.addEventListener("focus", () => checkVersion(false));
        window.addEventListener("online", () => checkVersion(true));
        setInterval(() => { if (!document.hidden) checkVersion(false); }, V.POLL_INTERVAL);
        $("versionBar").addEventListener("click", e => {
            if (e.target.closest("[data-reload]")) reloadNow(false);
        });
    }

    // ------------------------------------------------------------ toast

    let toastTimer = null;

    function toast(text, withUndo) {
        const el = $("toast");
        el.innerHTML = `<span>${esc(text)}</span>` + (withUndo ? `<button type="button" class="link" data-action="undo">Zpět</button>` : "");
        el.hidden = false;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => { el.hidden = true; }, 4000);
    }

    // ------------------------------------------------------------ události

    // ------------------------------------------------------------ kontextové menu záložky rozpočtu

    let suppressTabClick = false; // po podržení prstu nepřepínat rozpočet uvolněním

    /**
     * Podržení prstu na řádku položky nebo kapitoly otevře stejnou nabídku jako ⋯ (zamknout / odemknout, úpravy…).
     * Myš (pravé tlačítko) nechává nabídku prohlížeče; úchyt pro přetažení a tlačítka v řádku se neberou.
     */
    function setupRowMenu() {
        const rowOf = t => {
            if (!t || !t.closest || !t.closest("#main") || t.closest("[data-grip], [data-grip-chapter], input, select, textarea, .settle-btn")) return null;
            return t.closest(".item-row[data-item], .chapter-row");
        };
        const openFor = row => {
            if ($("dialog").open) return;
            if (row.classList.contains("item-row")) itemMenu(row.getAttribute("data-item"));
            else { const art = row.closest("[data-chapter]"); if (art) chapterMenu(art.getAttribute("data-chapter")); }
        };
        let timer = null, start = null, lastTouch = 0, suppress = 0, fired = false;
        const cancel = () => { clearTimeout(timer); timer = null; };
        document.addEventListener("touchstart", e => {
            lastTouch = Date.now();
            fired = false;
            suppress = 0; // nový dotyk (např. na tlačítko otevřené nabídky) už se nepotlačuje
            const row = e.touches.length === 1 ? rowOf(e.target) : null;
            cancel();
            if (!row) return;
            start = { x: e.touches[0].clientX, y: e.touches[0].clientY };
            timer = setTimeout(() => {
                timer = null;
                if (itemDrag) return;
                suppress = Date.now();
                fired = true;
                if (navigator.vibrate) { try { navigator.vibrate(10); } catch (_) { /* nepodstatné */ } }
                openFor(row);
            }, 550);
        }, { passive: true });
        document.addEventListener("touchmove", e => {
            if (!timer || !start) return;
            const t = e.touches[0];
            if (Math.abs(t.clientX - start.x) > 10 || Math.abs(t.clientY - start.y) > 10) cancel();
        }, { passive: true });
        // po podržení zvednutí prstu nesmí „kliknout“ (ani na tlačítko nabídky, která se pod prstem otevřela)
        document.addEventListener("touchend", e => { cancel(); if (fired) { fired = false; e.preventDefault(); } }, { passive: false });
        document.addEventListener("touchcancel", cancel, { passive: true });
        document.addEventListener("dragstart", cancel);
        // Android po podržení vyvolá i contextmenu: nabídku prohlížeče potlačit (naše už je otevřená)
        document.addEventListener("contextmenu", e => {
            if (Date.now() - lastTouch < 1500 && rowOf(e.target)) e.preventDefault();
        });
        // „klik“ po uvolnění prstu nesmí otevřít okno položky ani přepnout sbalení
        document.addEventListener("click", e => {
            if (suppress && Date.now() - suppress < 800) { e.preventDefault(); e.stopPropagation(); }
            suppress = 0;
        }, true);
    }

    function setupBudgetMenu() {
        const tabOf = t => t && t.closest ? t.closest('#budgetTabs [data-action="select-budget"]') : null;
        const openFor = (tab, x, y) => {
            if (closeMenu) return; // podržení na Androidu vyvolá i contextmenu – neotvírat dvakrát
            const keyboard = x === undefined;
            if (keyboard) { const r = tab.getBoundingClientRect(); x = r.left + 8; y = r.bottom; }
            budgetMenu(tab.getAttribute("data-code"), { x, y, returnFocus: tab, keyboard });
        };
        // pravé tlačítko myši, klávesa Menu / Shift+F10, na Androidu i podržení prstu
        document.addEventListener("contextmenu", e => {
            const tab = tabOf(e.target);
            if (!tab) return;
            e.preventDefault();
            const fromKeyboard = e.clientX === 0 && e.clientY === 0 || e.button === -1;
            openFor(tab, fromKeyboard ? undefined : e.clientX, fromKeyboard ? undefined : e.clientY);
        });
        // podržení prstu (iOS contextmenu nevyvolá)
        let timer = null, start = null;
        const cancel = () => { clearTimeout(timer); timer = null; };
        document.addEventListener("touchstart", e => {
            suppressTabClick = false; // nový dotyk – případný „klik“ po minulém podržení už nepřijde
            const tab = tabOf(e.target);
            if (!tab || e.touches.length !== 1) { cancel(); return; }
            start = { x: e.touches[0].clientX, y: e.touches[0].clientY };
            cancel();
            timer = setTimeout(() => {
                timer = null;
                suppressTabClick = true;
                setTimeout(() => { suppressTabClick = false; }, 1500);
                if (navigator.vibrate) { try { navigator.vibrate(10); } catch (_) { /* nepodstatné */ } }
                openFor(tab, start.x, start.y);
            }, 550);
        }, { passive: true });
        document.addEventListener("touchmove", e => {
            if (!timer || !start) return;
            const t = e.touches[0];
            if (Math.abs(t.clientX - start.x) > 10 || Math.abs(t.clientY - start.y) > 10) cancel();
        }, { passive: true });
        document.addEventListener("touchend", cancel, { passive: true });
        document.addEventListener("touchcancel", cancel, { passive: true });
        document.addEventListener("dragstart", cancel);
    }

    function onClick(e) {
        const el = e.target.closest("[data-action]");
        if (!el) return;
        if (suppressTabClick && el.getAttribute("data-action") === "select-budget") { suppressTabClick = false; return; }
        const action = el.getAttribute("data-action");
        const id = el.getAttribute("data-id");
        switch (action) {
            case "select-budget": ui.budget = el.getAttribute("data-code"); ui.view = "budget"; saveUi(); render(); window.scrollTo({ top: 0 }); break;
            case "open-settings": ui.view = "settings"; saveUi(); render(); window.scrollTo({ top: 0 }); break;
            case "open-admin": ui.view = "admin"; saveUi(); render(); window.scrollTo({ top: 0 }); break;
            case "open-overview": overview.cache.clear(); spend.cache.clear(); ui.view = "overview"; saveUi(); render(); window.scrollTo({ top: 0 }); break;
            case "search-open": // Ctrl/⌘ + klik nechá prohlížeč otevřít odkaz v nové kartě
                if (e.ctrlKey || e.metaKey || e.shiftKey || e.button) break;
                e.preventDefault(); navigateToUrl(el.getAttribute("href")); break;
            case "spend-chart": openSpendDialog(ui.budget); break;
            case "asof-date": asOfDialog(ui.budget); break;
            case "asof-close": closeAsOf(); break;
            case "asof-print": setTimeout(() => window.print(), 50); break;
            case "asof-xlsx": exportAsOfXlsx(); break;
            case "ov-open": ui.budget = el.getAttribute("data-code"); ui.view = "budget"; saveUi(); render(); window.scrollTo({ top: 0 }); break;
            case "delete-role": deleteRole(id); break;
            case "admin-tab": ui.adminTab = id; saveUi(); drawAdmin(); break;
            case "settings-tab": ui.settingsTab = id; saveUi(); renderSettings(); break;
            case "start-tour": startTour(); break;
            case "user-menu": userMenu(id); break;
            case "gen-password": { const inp = el.closest("form").querySelector("input[name=password]"); if (inp) inp.value = tempPassword(); break; }
            case "rights-reset": {
                const role = el.getAttribute("data-role");
                adminChange("Podrobná práva vrácena na výchozí", () => store.setChapterRights(role, id, null));
                break;
            }
            case "add-budget": addBudgetDialog(); break;
            case "add-year": addYearDialog(); break;
            case "add-root": addChapterDialog(el.getAttribute("data-kind"), null); break;
            case "add-sub": addChapterDialog(null, id); break;
            case "add-item": addItemDialog(id); break;
            case "edit-item": editItemDialog(id); break;
            case "budget-history": openBell("budget", null); break;
            case "app-versions": versionsDialog(); break;
            case "open-bell": if (bell.open) closeBell(); else openBell(null); break;
            case "item-menu": itemMenu(id); break;
            case "settle-item": settleDialog(id); break;
            case "chapter-menu": chapterMenu(id); break;
            case "column-add": if (canManageColumns(id)) columnFormDialog(null, id); break;
            case "column-menu": columnMenu(id); break;
            case "toggle":
                setCollapsed(currentBudget(), id, !isCollapsed(currentBudget(), id));
                render(); break;
            case "undo": $("toast").hidden = true; undo(); break;
            case "change-password": changePasswordDialog(); break;
            case "push-on": enablePush(); break;
            case "push-off": disablePush(); break;
            case "notify-test":
                store.sendTestNotify(el.getAttribute("data-channel") || "email")
                    .then(() => toast("Zkušební upozornění odesláno, přijde do minuty."), e => toast(e.message));
                break;
            case "notify-status-refresh":
                notifyStatusState = null;
                loadNotifyStatus();
                break;
            case "notify-clear-errors":
                store.notifyClearErrors()
                    .then(n => { if (n) toast(`Zahozeno neodeslaných zpráv: ${n}.`); notifyStatusState = null; loadNotifyStatus(); }, e => toast(e.message));
                break;
            case "limits-refresh":
                limitsState = null;
                loadLimits();
                break;
            case "limits-purge":
                if (limitsPurging) break;
                confirmDialog("Pročistit frontu zpráv",
                    `Smazat odeslané a zahozené zprávy starší než ${LIMITS_PURGE_DAYS} dní? Neodeslané zprávy zůstanou. Historie změn ani data rozpočtů se nemění.`,
                    "Pročistit").then(ok => {
                    if (!ok) return;
                    limitsPurging = true;
                    const area = $("limitsArea");
                    if (area) area.innerHTML = limitsHtml();
                    store.limitsPurgeOutbox(LIMITS_PURGE_DAYS)
                        .then(n => toast(n ? `Smazáno zpráv: ${n}.` : "Nebylo co mazat."), e => toast(e.message))
                        .finally(() => { limitsPurging = false; limitsState = null; loadLimits(); });
                });
                break;
            case "integrity-run":
                if (integrityRunning) break;
                integrityRunning = true;
                el.disabled = true;
                el.textContent = "Kontroluji…";
                store.integrityRun()
                    .then(r => toast(r.count ? `Kontrola dat: ${r.count === 1 ? "1 nález" : r.count <= 4 ? `${r.count} nálezy` : `${r.count} nálezů`}.` : "Kontrola dat: bez nálezů."),
                        e => toast(e.message))
                    .finally(() => { integrityRunning = false; notifyStatusState = null; loadNotifyStatus(); });
                break;
            case "notify-retry":
                store.notifyRetry()
                    .then(n => { toast(n ? `Znovu se pošle ${n} ${n === 1 ? "zpráva" : n <= 4 ? "zprávy" : "zpráv"}.` : "Nic k odeslání."); notifyStatusState = null; loadNotifyStatus(); },
                        e => toast(e.message));
                break;
            case "hide-announcement":
                writeJson(ANNOUNCE_KEY, appSettings().announcementAt || "");
                renderAnnouncement();
                break;
            case "sign-out":
                flushPrefs();
                adminData = null;
                closeBell();
                stopIdleTimer();
                pushOnSignOut().then(() => store.signOut()).then(() => showLogin(""));
                break;
        }
    }

    function setAllCollapsed(collapsed) {
        const b = currentBudget();
        if (!b) return;
        const ids = [];
        if (collapsed) M.walkChapters(b, ch => { ids.push(ch.id); });
        const key = collapseKey(b);
        const cs = collapseStore();
        delete cs.collapsed[key];
        cs.collapsed[key] = ids;
        M.setChapterCollapsed(cs, b, "", false, key); // jen zkrátí seznam zapamatovaných rozpočtů
        if (prefs.expand === "last") savePrefs();
        render();
    }

    async function init() {
        const savedUi = readJson(UI_KEY);
        if (savedUi) { ui = Object.assign(ui, savedUi, { search: "" }); delete ui.collapsed; }
        applyDensity();
        setupVersionCheck();
        document.addEventListener("visibilitychange", () => { if (document.hidden) flushPrefs(); });
        const savedSettings = readJson(SETTINGS_KEY);
        if (savedSettings && THEMES.some(t => t.value === savedSettings.theme)) settings = Object.assign(settings, savedSettings);
        applyBranding(cachedAppSettings);
        setupIdleLogout();
        applyTheme();
        const savedMeta = readJson(META_KEY);
        if (savedMeta) meta = Object.assign(meta, savedMeta);

        document.addEventListener("click", onClick);
        window.addEventListener("popstate", onUrlChange);
        window.addEventListener("hashchange", onUrlChange);
        if ("serviceWorker" in navigator) navigator.serviceWorker.addEventListener("message", e => {
            if (e.data && e.data.type === "open-url" && e.data.url) navigateToUrl(e.data.url);
        });
        setupBudgetMenu();
        setupRowMenu();
        setupDialog();
        setupBell();
        setupColumnDrag();
        setupItemDrag();
        $("authForm").addEventListener("submit", onLogin);
        $("authForgot").addEventListener("click", e => {
            if (e.target.closest && e.target.closest("[data-action=\"forgot-password\"]")) forgotPassword();
        });
        // druhé stisknutí tlačítka otevřenou nabídku zavře (a znovu ji neotevře)
        $("yearBtn").addEventListener("click", e => { if (!menuToggleClosed(e.currentTarget) && !closeMenu) yearMenu(); });
        $("menuBtn").addEventListener("click", e => { if (!menuToggleClosed(e.currentTarget) && !closeMenu) manageDialog(); });
        $("undoBtn").addEventListener("click", undo);
        document.querySelectorAll(".toolbar [data-icon]").forEach(el => { el.innerHTML = lineIcon(el.getAttribute("data-icon")); });
        $("editModeBtn").addEventListener("click", () => {
            prefs.editMode = !prefs.editMode;
            sessionSet(EDIT_SESSION_KEY, prefs.editMode ? "1" : null);
            savePrefs();
            render(); // úchyty pro přesouvání se kreslí jen v režimu úprav
        });
        $("searchInput").addEventListener("focus", openSearchPanel);
        $("searchInput").addEventListener("click", openSearchPanel);
        $("searchInput").addEventListener("keydown", e => { if (e.key === "Escape" && searchPanelOpen) { e.preventDefault(); closeSearchPanel(); } });
        $("searchPanel").addEventListener("keydown", e => { if (e.key === "Escape") { closeSearchPanel(); $("searchInput").focus(); } });
        $("searchPanel").addEventListener("change", e => {
            if (e.target.id === "spAll") {
                ui.searchAll = e.target.checked;
                if (!ui.searchAll) searchCache.clear();
            } else if (e.target.id === "spPast") ui.searchPast = e.target.checked;
            else return;
            saveUi();
            render(); // strom se při „Hledat všude“ nefiltruje
        });
        // klik mimo lištu a panel panel zavře
        document.addEventListener("pointerdown", e => {
            if (searchPanelOpen && !e.target.closest(".toolbar, #searchPanel")) closeSearchPanel();
        });
        $("expandAllBtn").addEventListener("click", () => setAllCollapsed(false));
        $("collapseAllBtn").addEventListener("click", () => setAllCollapsed(true));
        let searchTimer = null;
        $("searchInput").addEventListener("input", e => {
            clearTimeout(searchTimer);
            searchTimer = setTimeout(() => { ui.search = e.target.value.trim().toLowerCase(); openSearchPanel(); render(); }, 150);
        });
        $("importFile").addEventListener("change", e => {
            const file = e.target.files && e.target.files[0];
            if (file) importJson(file);
            e.target.value = "";
        });
        $("helpView").addEventListener("input", e => { if (e.target.id === "helpSearch") filterHelp(e.target.value); });
        $("settingsView").addEventListener("change", e => {
            if (e.target.name === "theme") {
                setTheme(e.target.value);
            } else if (e.target.name && e.target.name.indexOf("p_") === 0) onPersonalChange(e.target);
            else if (e.target.name && e.target.name.indexOf("n_") === 0) onNotifyChange(e.target);
        });
        $("adminView").addEventListener("change", onAdminChange);
        $("summary").addEventListener("keydown", e => {
            if ((e.key === "Enter" || e.key === " ") && e.target.matches("[data-action='spend-chart']")) { e.preventDefault(); openSpendDialog(ui.budget); }
        });
        $("overviewView").addEventListener("change", e => {
            if (!e.target.matches("[data-spend-pick]")) return;
            spend.pick = e.target.value;
            renderOverview();
        });
        $("adminView").addEventListener("submit", onAdminSubmit);
        $("adminView").addEventListener("input", e => {
            if (e.target.id === "as_warn" && $("as_warn_show")) $("as_warn_show").textContent = e.target.value;
        });
        document.addEventListener("keydown", e => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey && !$("dialog").open
                && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) {
                e.preventDefault();
                undo();
            }
        });

        if (remote && !window.supabase) {
            showBanner("Nepodařilo se načíst knihovnu Supabase (js/vendor). Aplikace nemůže pracovat se sdílenými daty.");
            hideSplash();
            return;
        }
        // odkaz pro obnovu hesla z e-mailu (Supabase přidá #…type=recovery; knihovna ho po přečtení smaže)
        recoveryLink = remote && /(^|[#&])type=recovery(&|$)/.test(location.hash);
        const linkError = remote && /error_code=otp_expired|error=access_denied/.test(location.hash);
        store = remote ? new window.SupabaseStore(config) : new window.LocalStore();
        store.onChange(message => {
            if (!store.user && store.mode === "remote") return;
            ensureSelection();
            render();
            checkEditingStale();
            if (message) toast(message);
        });

        setBusy(true);
        try {
            const res = await store.init();
            if (!res.signedIn) { showLogin(linkError ? "Odkaz pro obnovu hesla vypršel nebo už byl použit. Požádejte o nový." : ""); return; }
            await afterSignedIn();
        } catch (e) {
            if (store.mode === "remote") showLogin("Nelze načíst data: " + e.message);
            else showBanner(e.message);
        } finally {
            setBusy(false);
            hideSplash(true); // pojistka (např. chyba místního úložiště); jinak už je skrytá
        }

        if ("serviceWorker" in navigator && location.protocol === "https:") {
            navigator.serviceWorker.register("sw.js").catch(() => { /* offline režim není nutný */ });
        }
    }

    /* Přetažení stránky na telefonu za horní / dolní okraj: Safari má „gumu“ vypnutou (CSS overscroll-behavior),
       místo ní se natahuje záhlaví nebo zápatí (--pull-t / --pull-b), takže pozadí za stránkou není nikdy vidět. */
    function setupPullStretch() {
        if (!window.matchMedia || !matchMedia("(pointer: coarse)").matches) return;
        const root = document.documentElement;
        const MAX = 150;
        const rubber = d => MAX * (1 - Math.exp(-d / 260));
        let active = false, mode = null, y0 = 0;
        const reset = () => {
            if (mode) {
                root.classList.add("pull-back");
                root.style.setProperty("--pull-t", "0px");
                root.style.setProperty("--pull-b", "0px");
            }
            active = false; mode = null;
        };
        addEventListener("touchstart", e => {
            active = e.touches.length === 1 && !document.querySelector("dialog[open]") && !document.body.classList.contains("bell-open");
            mode = null;
        }, { passive: true });
        addEventListener("touchmove", e => {
            if (!active) return;
            if (e.touches.length !== 1) { reset(); return; }
            const y = e.touches[0].clientY;
            const se = document.scrollingElement || document.documentElement;
            if (!mode) {
                if (se.scrollTop <= 0) mode = "top";
                else if (se.scrollTop + window.innerHeight >= se.scrollHeight - 1) mode = "bottom";
                else return;
                y0 = y;
                root.classList.remove("pull-back");
            }
            const dy = y - y0;
            if (mode === "top") {
                if (dy < 0 && se.scrollTop > 0) { reset(); return; }
                root.style.setProperty("--pull-t", Math.max(0, rubber(dy)).toFixed(1) + "px");
            } else {
                if (dy > 0 && se.scrollTop + window.innerHeight < se.scrollHeight - 1) { reset(); return; }
                root.style.setProperty("--pull-b", Math.max(0, rubber(-dy)).toFixed(1) + "px");
                se.scrollTop = se.scrollHeight;
            }
        }, { passive: true });
        addEventListener("touchend", e => { if (!e.touches.length) reset(); }, { passive: true });
        addEventListener("touchcancel", reset, { passive: true });
    }
    setupPullStretch();

    init();
})();
