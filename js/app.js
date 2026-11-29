/*
 * Rozpočet ČSMP – uživatelské rozhraní.
 * Žádné knihovny, žádný server: stav se ukládá do localStorage, zálohuje se exportem JSON.
 */
(function () {
    "use strict";

    const M = window.BudgetModel;
    const STORAGE_KEY = "rozpocet-csmp:data:v1";
    const UI_KEY = "rozpocet-csmp:ui:v1";
    const META_KEY = "rozpocet-csmp:meta:v1";
    const SETTINGS_KEY = "rozpocet-csmp:settings:v1";
    const THEMES = [
        { value: "system", label: "Podle systému", hint: "Řídí se nastavením telefonu nebo počítače." },
        { value: "light", label: "Světlý" },
        { value: "dark", label: "Tmavý" }
    ];
    const UNDO_LIMIT = 30;

    const $ = id => document.getElementById(id);
    const fmt = new Intl.NumberFormat("cs-CZ", { maximumFractionDigits: 2 });
    const money = n => fmt.format(n) + " Kč";
    const esc = s => String(s === null || s === undefined ? "" : s)
        .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

    let state;
    let ui = { year: null, budget: null, view: "budget", collapsed: {}, search: "" };
    let settings = { theme: "system" };
    let meta = { lastExport: null, changesSinceExport: 0 };
    const undoStack = [];
    let storageOk = true;

    // ------------------------------------------------------------ úložiště

    function readJson(key) {
        try {
            const raw = localStorage.getItem(key);
            return raw ? JSON.parse(raw) : null;
        } catch (e) {
            return null;
        }
    }

    function writeJson(key, value) {
        try {
            localStorage.setItem(key, JSON.stringify(value));
            return true;
        } catch (e) {
            return false;
        }
    }

    function loadState() {
        const raw = readJson(STORAGE_KEY);
        if (raw) {
            try {
                return M.normalizeState(raw);
            } catch (e) {
                showBanner("Uložená data se nepodařilo načíst (" + e.message + "). Zobrazuji ukázková data; původní záznam zůstal v prohlížeči beze změny.");
                storageOk = false; // nepřepisovat poškozená data automaticky
                return M.sampleState();
            }
        }
        return M.sampleState();
    }

    function persist() {
        if (!storageOk) return;
        if (!writeJson(STORAGE_KEY, state)) {
            showBanner("Změny se nepodařilo uložit do prohlížeče (soukromé okno nebo plné úložiště?). Exportujte zálohu, jinak o změny přijdete.");
        } else {
            hideBanner();
        }
    }

    function saveUi() { writeJson(UI_KEY, ui); }
    function saveMeta() { writeJson(META_KEY, meta); }

    function showBanner(text) {
        const el = $("storageWarning");
        el.textContent = text;
        el.hidden = false;
    }

    function hideBanner() { $("storageWarning").hidden = true; }

    // ------------------------------------------------------------ změny stavu

    /** Provede změnu stavu s možností vrácení. fn dostane aktuální rozpočet (může být null). */
    function mutate(label, fn) {
        const snapshot = JSON.stringify(state);
        try {
            fn(currentBudget());
        } catch (e) {
            state = JSON.parse(snapshot);
            throw e;
        }
        undoStack.push({ label, snapshot });
        if (undoStack.length > UNDO_LIMIT) undoStack.shift();
        meta.changesSinceExport++;
        saveMeta();
        persist();
        render();
        toast(label, true);
    }

    function undo() {
        const last = undoStack.pop();
        if (!last) return;
        state = JSON.parse(last.snapshot);
        persist();
        ensureSelection();
        render();
        toast("Vráceno: " + last.label);
    }

    // ------------------------------------------------------------ výběr

    function currentYear() { return M.getYear(state, ui.year); }
    function currentBudget() { return M.getBudget(state, ui.year, ui.budget); }

    function ensureSelection() {
        if (!state.years.length) { ui.year = null; ui.budget = null; return; }
        if (!currentYear()) {
            const thisYear = new Date().getFullYear();
            const y = M.getYear(state, thisYear) || state.years[state.years.length - 1];
            ui.year = y.year;
        }
        const y = currentYear();
        if (!y.budgets.some(b => b.code === ui.budget)) ui.budget = y.budgets.length ? y.budgets[0].code : null;
        saveUi();
    }

    // ------------------------------------------------------------ vykreslení

    function render() {
        renderYears();
        renderTabs();
        const inSettings = ui.view === "settings";
        $("settingsView").hidden = !inSettings;
        if (inSettings) {
            document.querySelectorAll(".kind-section, .summary, .toolbar").forEach(el => { el.hidden = true; });
            $("emptyState").hidden = true;
            renderSettings();
            $("undoBtn").disabled = undoStack.length === 0;
            renderBackupInfo();
            return;
        }
        const b = currentBudget();
        const has = !!b;
        document.querySelectorAll(".kind-section, .summary, .toolbar").forEach(el => { el.hidden = !has; });
        $("emptyState").hidden = has;
        if (!has) {
            $("emptyState").innerHTML = state.years.length
                ? `<p>V roce ${esc(ui.year)} zatím není žádný rozpočet.</p><button class="btn btn-primary" data-action="add-budget">+ Přidat rozpočet</button>`
                : `<p>Zatím není založen žádný rok.</p><button class="btn btn-primary" data-action="add-year">+ Přidat rok</button>`;
        } else {
            renderSummary(b);
            renderTree(b, "expense", $("expenseTree"));
            renderTree(b, "income", $("incomeTree"));
        }
        $("undoBtn").disabled = undoStack.length === 0;
        $("undoBtn").title = undoStack.length ? "Zpět: " + undoStack[undoStack.length - 1].label : "Zpět";
        renderBackupInfo();
    }

    function renderYears() {
        const sel = $("yearSelect");
        sel.innerHTML = state.years.map(y => `<option value="${y.year}"${y.year === ui.year ? " selected" : ""}>${y.year}</option>`).join("")
            + `<option value="__new">+ Nový rok…</option>`;
    }

    function renderTabs() {
        const y = currentYear();
        const inSettings = ui.view === "settings";
        const tabs = y ? y.budgets.map(b =>
            `<button type="button" role="tab" class="tab${!inSettings && b.code === ui.budget ? " active" : ""}" aria-selected="${!inSettings && b.code === ui.budget}" data-action="select-budget" data-code="${esc(b.code)}">
                <span class="tab-code">${esc(b.code)}</span><span class="tab-name">${esc(b.name)}</span></button>`).join("") : "";
        $("budgetTabs").innerHTML = tabs + (y ? `<button type="button" class="tab tab-add" data-action="add-budget" title="Přidat rozpočet">+</button>` : "")
            + `<button type="button" role="tab" class="tab tab-settings${inSettings ? " active" : ""}" aria-selected="${inSettings}" data-action="open-settings" aria-label="Nastavení" title="Nastavení">
                <span class="tab-code">⚙<span class="tab-settings-label"> Nastavení</span></span><span class="tab-name">vzhled</span></button>`;
    }

    function ratioBar(spent, allocated, compact) {
        if (!allocated && !spent) return compact ? "" : `<div class="bar"><span style="width:0"></span></div>`;
        const ratio = allocated ? spent / allocated : 1.01;
        const cls = ratio > 1 ? "over" : (Math.abs(ratio - 1) < 1e-9 ? "full" : "");
        const w = Math.min(100, Math.max(0, ratio * 100));
        return `<div class="bar ${cls}" title="${allocated ? Math.round(ratio * 100) + " %" : "bez rozpočtu"}"><span style="width:${w}%"></span></div>`;
    }

    function renderSummary(b) {
        const s = M.budgetSummary(b);
        const neg = n => n < 0 ? " neg" : "";
        $("summary").innerHTML = `
            <div class="card stat">
                <div class="stat-label">Příjmy (rozpočet)</div>
                <div class="stat-value">${money(s.income)}</div>
                <div class="stat-sub">přijato ${money(s.received)}</div>
                ${ratioBar(s.received, s.income)}
            </div>
            <div class="card stat">
                <div class="stat-label">Přiděleno na výdaje</div>
                <div class="stat-value">${money(s.allocated)}</div>
                <div class="stat-sub${neg(s.unassigned)}">k rozdělení ${money(s.unassigned)}</div>
            </div>
            <div class="card stat">
                <div class="stat-label">Vyčerpáno</div>
                <div class="stat-value">${money(s.spent)}</div>
                <div class="stat-sub">${s.allocated ? Math.round(s.spent / s.allocated * 100) + " % přiděleného" : "&nbsp;"}</div>
                ${ratioBar(s.spent, s.allocated)}
            </div>
            <div class="card stat">
                <div class="stat-label">Zbývá dočerpat</div>
                <div class="stat-value${neg(s.remaining)}">${money(s.remaining)}</div>
                <div class="stat-sub">${esc(b.name)} · ${esc(ui.year)}</div>
            </div>`;
    }

    function matchesSearch(text) {
        return !ui.search || String(text || "").toLowerCase().indexOf(ui.search) >= 0;
    }

    /** Vrátí true, pokud kapitola nebo něco v jejím podstromu odpovídá hledání. */
    function chapterMatches(ch) {
        if (!ui.search) return true;
        if (matchesSearch(ch.name)) return true;
        if (ch.items.some(itemMatches)) return true;
        return ch.children.some(chapterMatches);
    }

    function itemMatches(it) {
        return matchesSearch(it.name) || matchesSearch(it.note) || matchesSearch(it.field1) || matchesSearch(it.field2);
    }

    function renderTree(b, kind, container) {
        const list = b[kind];
        if (!list.length) {
            container.innerHTML = `<p class="muted pad">Žádné kapitoly.</p>`;
            return;
        }
        const infos = {};
        M.walkChapters(b, (ch, info) => { infos[ch.id] = info; });
        const html = list.filter(chapterMatches).map(ch => renderChapter(ch, infos)).join("");
        container.innerHTML = html || `<p class="muted pad">Nic neodpovídá hledání.</p>`;
    }

    function renderChapter(ch, infos) {
        const info = infos[ch.id];
        const t = M.chapterTotals(ch);
        const collapsed = !ui.search && ui.collapsed[ch.id];
        const fieldLabels = [ch.field1Label, ch.field2Label].filter(Boolean);
        const items = ch.items.map((it, i) => ({ it, i })).filter(x => !ui.search || itemMatches(x.it) || matchesSearch(ch.name));
        const children = ch.children.filter(chapterMatches);
        return `
        <article class="chapter depth-${Math.min(info.depth, 4)}" data-chapter="${esc(ch.id)}">
            <div class="row chapter-row${collapsed ? " collapsed" : ""}">
                <button type="button" class="toggle" data-action="toggle" data-id="${esc(ch.id)}" aria-expanded="${!collapsed}" aria-label="${collapsed ? "Rozbalit" : "Sbalit"} kapitolu">${collapsed ? "▸" : "▾"}</button>
                <span class="c-num">${esc(info.number)}</span>
                <span class="c-name">
                    <span class="name">${esc(ch.name) || '<em class="muted">(bez názvu)</em>'}</span>
                    ${fieldLabels.length ? `<span class="chips">${fieldLabels.map(l => `<span class="chip">${esc(l)}</span>`).join("")}</span>` : ""}
                </span>
                <span class="c-amt num" data-label="${info.kind === "income" ? "Plánováno" : "Přiděleno"}">${money(t.allocated)}</span>
                <span class="c-amt num" data-label="${info.kind === "income" ? "Přijato" : "Vyčerpáno"}">${money(t.spent)}${ratioBar(t.spent, t.allocated, true)}</span>
                <span class="c-amt num${t.remaining < 0 ? " neg" : ""}" data-label="Zbývá">${money(t.remaining)}</span>
                <button type="button" class="icon-btn more" data-action="chapter-menu" data-id="${esc(ch.id)}" aria-label="Akce kapitoly ${esc(info.number)}">⋯</button>
            </div>
            ${collapsed ? "" : `
            <div class="chapter-body">
                ${items.map(({ it, i }) => renderItem(it, M.itemNumber(info, ch, i), ch, info)).join("")}
                ${children.map(c => renderChapter(c, infos)).join("")}
                <div class="row add-row">
                    <button type="button" class="btn btn-ghost btn-sm" data-action="add-item" data-id="${esc(ch.id)}">+ Položka</button>
                    <button type="button" class="btn btn-ghost btn-sm" data-action="add-sub" data-id="${esc(ch.id)}">+ Podkapitola</button>
                </div>
            </div>`}
        </article>`;
    }

    function renderItem(it, number, ch, info) {
        const rem = it.allocated - it.spent;
        const extra = [];
        if (ch.field1Label && it.field1) extra.push(`<span class="chip"><b>${esc(ch.field1Label)}:</b> ${esc(it.field1)}</span>`);
        if (ch.field2Label && it.field2) extra.push(`<span class="chip"><b>${esc(ch.field2Label)}:</b> ${esc(it.field2)}</span>`);
        return `
            <div class="row item-row${it.spent > it.allocated ? " is-over" : ""}" data-item="${esc(it.id)}">
                <span class="c-num">${esc(number)}</span>
                <span class="c-name">
                    <button type="button" class="link name" data-action="edit-item" data-id="${esc(it.id)}">${esc(it.name) || '<em class="muted">(bez názvu)</em>'}</button>
                    ${it.note ? `<span class="note">${esc(it.note)}</span>` : ""}
                    ${extra.length ? `<span class="chips">${extra.join("")}</span>` : ""}
                </span>
                <span class="c-amt num" data-label="${info.kind === "income" ? "Plánováno" : "Přiděleno"}">${money(it.allocated)}</span>
                <span class="c-amt num" data-label="${info.kind === "income" ? "Přijato" : "Vyčerpáno"}">${money(it.spent)}${ratioBar(it.spent, it.allocated, true)}</span>
                <span class="c-amt num${rem < 0 ? " neg" : ""}" data-label="Zbývá">${money(rem)}</span>
                <button type="button" class="icon-btn more" data-action="item-menu" data-id="${esc(it.id)}" aria-label="Akce položky ${esc(number)}">⋯</button>
            </div>`;
    }

    function renderSettings() {
        $("settingsView").innerHTML = `
            <h2>Nastavení</h2>
            <div class="card settings-card">
                <fieldset class="settings-group">
                    <legend>Režim zobrazení</legend>
                    ${THEMES.map(t => `
                    <label class="radio">
                        <input type="radio" name="theme" value="${t.value}"${settings.theme === t.value ? " checked" : ""}>
                        <span><b>${esc(t.label)}</b>${t.hint ? `<small>${esc(t.hint)}</small>` : ""}</span>
                    </label>`).join("")}
                </fieldset>
            </div>
            <p class="muted">Nastavení platí pro tento prohlížeč.</p>`;
    }

    function applyTheme() {
        const root = document.documentElement;
        if (settings.theme === "light" || settings.theme === "dark") root.setAttribute("data-theme", settings.theme);
        else root.removeAttribute("data-theme");
    }

    function renderBackupInfo() {
        const el = $("lastBackup");
        if (meta.lastExport) {
            const d = new Date(meta.lastExport);
            el.textContent = "Poslední záloha: " + d.toLocaleString("cs-CZ") + (meta.changesSinceExport ? " · od té doby " + meta.changesSinceExport + " změn" : "");
        } else {
            el.textContent = meta.changesSinceExport ? "Záloha zatím nebyla exportována (" + meta.changesSinceExport + " změn)." : "";
        }
    }

    // ------------------------------------------------------------ dialogy

    let dialogResolve = null;

    /**
     * Otevře dialog. opts: { title, body (HTML), actions: [{label, value, cls}], onSubmit(value, form) → true/false nebo vyhodí chybu }.
     * Vrací Promise s hodnotou tlačítka (nebo null při zrušení).
     */
    function openDialog(opts) {
        const dlg = $("dialog");
        $("dialogTitle").textContent = opts.title || "";
        $("dialogBody").innerHTML = opts.body || "";
        $("dialogError").hidden = true;
        const actions = opts.actions || [{ label: "Zavřít", value: "cancel" }];
        $("dialogActions").innerHTML = actions.map(a =>
            `<button type="submit" value="${esc(a.value)}" class="btn ${a.cls || "btn-ghost"}"${a.value === "cancel" ? " formnovalidate" : ""}>${esc(a.label)}</button>`).join("");
        dlg.className = opts.sheet ? "sheet" : "";
        return new Promise(resolve => {
            dialogResolve = { resolve, onSubmit: opts.onSubmit };
            if (typeof dlg.showModal === "function") dlg.showModal(); else dlg.setAttribute("open", "");
            const first = dlg.querySelector("#dialogBody input, #dialogBody select, #dialogBody textarea");
            if (first && !opts.sheet) { first.focus(); if (first.select) first.select(); }
        });
    }

    function closeDialog(value) {
        const dlg = $("dialog");
        if (dlg.open) { if (typeof dlg.close === "function") dlg.close(); else dlg.removeAttribute("open"); }
        if (dialogResolve) { const r = dialogResolve.resolve; dialogResolve = null; r(value); }
    }

    function setupDialog() {
        const form = $("dialogForm");
        form.addEventListener("submit", e => {
            e.preventDefault();
            const value = e.submitter ? e.submitter.value : "ok";
            if (value === "cancel" || !dialogResolve || !dialogResolve.onSubmit) { closeDialog(value === "cancel" ? null : value); return; }
            try {
                const ok = dialogResolve.onSubmit(value, form);
                if (ok !== false) closeDialog(value);
            } catch (err) {
                const el = $("dialogError");
                el.textContent = err.message;
                el.hidden = false;
            }
        });
        $("dialog").addEventListener("cancel", e => { e.preventDefault(); closeDialog(null); });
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
            opts.required ? "required" : "",
            opts.maxlength ? `maxlength="${opts.maxlength}"` : "",
            opts.placeholder ? `placeholder="${esc(opts.placeholder)}"` : ""
        ].join(" ");
        if (opts.textarea) return `<label class="field" for="${id}"><span>${esc(label)}</span><textarea id="${id}" name="${name}" rows="2">${esc(value)}</textarea></label>`;
        return `<label class="field" for="${id}"><span>${esc(label)}</span><input type="text" ${attrs}></label>`;
    }

    function formValues(form) {
        const out = {};
        new FormData(form).forEach((v, k) => { out[k] = typeof v === "string" ? v.trim() : v; });
        return out;
    }

    // ------------------------------------------------------------ akce: položky

    function itemForm(item, chapter, kind) {
        const a = kind === "income" ? ["Plánováno (Kč)", "Přijato (Kč)"] : ["Přiděleno (Kč)", "Vyčerpáno (Kč)"];
        const amt = n => n ? String(n).replace(".", ",") : "";
        return field("name", "Název položky", item ? item.name : "", { required: true, maxlength: 300 })
            + `<div class="field-pair">${field("allocated", a[0], item ? amt(item.allocated) : "", { number: true, placeholder: "0" })}
               ${field("spent", a[1], item ? amt(item.spent) : "", { number: true, placeholder: "0" })}</div>`
            + field("note", "Poznámka", item ? item.note : "", { textarea: true })
            + (chapter.field1Label || chapter.field2Label ? `<div class="field-pair">
                ${chapter.field1Label ? field("field1", chapter.field1Label, item ? item.field1 : "", { maxlength: 200 }) : ""}
                ${chapter.field2Label ? field("field2", chapter.field2Label, item ? item.field2 : "", { maxlength: 200 }) : ""}</div>` : "");
    }

    function validateItemValues(v) {
        if (!v.name) throw new Error("Vyplňte název položky.");
        if (!M.isValidNumber(v.allocated) || !M.isValidNumber(v.spent)) throw new Error("Částka musí být číslo (např. 12 500 nebo 1250,50).");
    }

    function addItemDialog(chapterId) {
        const b = currentBudget();
        const f = M.findChapter(b, chapterId);
        openDialog({
            title: "Nová položka v kapitole " + f.number,
            body: itemForm(null, f.chapter, f.kind),
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Přidat", value: "ok", cls: "btn-primary" }],
            onSubmit: (_, form) => {
                const v = formValues(form);
                validateItemValues(v);
                mutate("Přidána položka „" + v.name + "“", bud => M.addItem(bud, chapterId, v));
            }
        });
    }

    function editItemDialog(itemId) {
        const b = currentBudget();
        const f = M.findItem(b, itemId);
        if (!f) return;
        openDialog({
            title: "Položka " + M.itemNumber(f.chapterInfo, f.chapter, f.index),
            body: itemForm(f.item, f.chapter, f.chapterInfo.kind),
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Uložit", value: "ok", cls: "btn-primary" }],
            onSubmit: (_, form) => {
                const v = formValues(form);
                validateItemValues(v);
                mutate("Upravena položka „" + v.name + "“", bud => M.updateItem(bud, itemId, v));
            }
        });
    }

    async function itemMenu(itemId) {
        const b = currentBudget();
        const f = M.findItem(b, itemId);
        if (!f) return;
        const num = M.itemNumber(f.chapterInfo, f.chapter, f.index);
        const choice = await actionSheet((num + " ") + (f.item.name || "Položka"), [
            { label: "Upravit", value: "edit" },
            { label: "Posunout nahoru", value: "up", disabled: f.index === 0 },
            { label: "Posunout dolů", value: "down", disabled: f.index === f.chapter.items.length - 1 },
            { label: "Přesunout do jiné kapitoly…", value: "move" },
            { label: "Vložit novou položku pod", value: "insert" },
            { sep: true },
            { label: "Smazat položku", value: "delete", danger: true }
        ]);
        if (choice === "edit") editItemDialog(itemId);
        else if (choice === "up") mutate("Položka posunuta nahoru", bud => M.shiftItem(bud, itemId, -1));
        else if (choice === "down") mutate("Položka posunuta dolů", bud => M.shiftItem(bud, itemId, 1));
        else if (choice === "move") moveItemDialog(itemId);
        else if (choice === "insert") insertItemDialog(f.chapter.id, f.index + 1);
        else if (choice === "delete") {
            if (await confirmDialog("Smazat položku?", `Položka <b>${esc(f.item.name || num)}</b> bude odstraněna. Akci lze vrátit tlačítkem Zpět.`, "Smazat", true)) {
                mutate("Smazána položka „" + (f.item.name || num) + "“", bud => M.deleteItem(bud, itemId));
            }
        }
    }

    function insertItemDialog(chapterId, position) {
        const b = currentBudget();
        const f = M.findChapter(b, chapterId);
        openDialog({
            title: "Nová položka v kapitole " + f.number,
            body: itemForm(null, f.chapter, f.kind),
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Přidat", value: "ok", cls: "btn-primary" }],
            onSubmit: (_, form) => {
                const v = formValues(form);
                validateItemValues(v);
                mutate("Přidána položka „" + v.name + "“", bud => M.addItem(bud, chapterId, v, position));
            }
        });
    }

    function moveItemDialog(itemId) {
        const b = currentBudget();
        const f = M.findItem(b, itemId);
        const opts = [];
        M.walkChapters(b, (ch, info) => {
            opts.push(`<option value="${esc(ch.id)}"${ch.id === f.chapter.id ? " selected" : ""}>${"  ".repeat(info.depth - 1)}${esc(info.number)} ${esc(ch.name || "(bez názvu)")}${info.kind === "income" ? " (příjmy)" : ""}</option>`);
        });
        openDialog({
            title: "Přesunout položku „" + (f.item.name || "") + "“",
            body: `<label class="field"><span>Cílová kapitola</span><select name="target">${opts.join("")}</select></label>
                   <label class="field"><span>Umístění</span><select name="pos"><option value="end">Na konec kapitoly</option><option value="start">Na začátek kapitoly</option></select></label>`,
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Přesunout", value: "ok", cls: "btn-primary" }],
            onSubmit: (_, form) => {
                const v = formValues(form);
                mutate("Položka přesunuta", bud => M.moveItem(bud, itemId, v.target, v.pos === "start" ? 0 : undefined));
            }
        });
    }

    // ------------------------------------------------------------ akce: kapitoly

    function chapterForm(ch) {
        return field("name", "Název kapitoly", ch ? ch.name : "", { required: true, maxlength: 300 })
            + `<p class="hint">Volitelné údaje: když vyplníte název, u každé položky kapitoly se objeví pole pro tento údaj (např. „Termín“, „Místo“).</p>`
            + `<div class="field-pair">${field("field1Label", "Údaj 1 – název", ch ? ch.field1Label : "", { maxlength: 60 })}
               ${field("field2Label", "Údaj 2 – název", ch ? ch.field2Label : "", { maxlength: 60 })}</div>`;
    }

    function addChapterDialog(kind, parentId) {
        const b = currentBudget();
        const parent = parentId ? M.findChapter(b, parentId) : null;
        openDialog({
            title: parent ? "Nová podkapitola v " + parent.number : (kind === "income" ? "Nová příjmová kapitola" : "Nová výdajová kapitola"),
            body: chapterForm(null),
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Přidat", value: "ok", cls: "btn-primary" }],
            onSubmit: (_, form) => {
                const v = formValues(form);
                if (!v.name) throw new Error("Vyplňte název kapitoly.");
                mutate("Přidána kapitola „" + v.name + "“", bud => {
                    const ch = M.addChapter(bud, kind, parentId || null, v);
                    if (parentId) delete ui.collapsed[parentId];
                    return ch;
                });
            }
        });
    }

    function editChapterDialog(chapterId) {
        const b = currentBudget();
        const f = M.findChapter(b, chapterId);
        openDialog({
            title: "Kapitola " + f.number,
            body: chapterForm(f.chapter),
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Uložit", value: "ok", cls: "btn-primary" }],
            onSubmit: (_, form) => {
                const v = formValues(form);
                if (!v.name) throw new Error("Vyplňte název kapitoly.");
                mutate("Upravena kapitola „" + v.name + "“", bud => M.updateChapter(bud, chapterId, v));
            }
        });
    }

    async function chapterMenu(chapterId) {
        const b = currentBudget();
        const f = M.findChapter(b, chapterId);
        if (!f) return;
        const choice = await actionSheet(f.number + " " + (f.chapter.name || "Kapitola"), [
            { label: "Upravit název a údaje", value: "edit" },
            { label: "Přidat položku", value: "add-item" },
            { label: "Přidat podkapitolu", value: "add-sub" },
            { label: "Posunout nahoru", value: "up", disabled: f.index === 0 },
            { label: "Posunout dolů", value: "down", disabled: f.index === f.siblings.length - 1 },
            { label: "Přesunout jinam…", value: "move" },
            { sep: true },
            { label: "Smazat kapitolu", value: "delete", danger: true }
        ]);
        if (choice === "edit") editChapterDialog(chapterId);
        else if (choice === "add-item") addItemDialog(chapterId);
        else if (choice === "add-sub") addChapterDialog(f.kind, chapterId);
        else if (choice === "up") mutate("Kapitola posunuta nahoru", bud => M.shiftChapter(bud, chapterId, -1));
        else if (choice === "down") mutate("Kapitola posunuta dolů", bud => M.shiftChapter(bud, chapterId, 1));
        else if (choice === "move") moveChapterDialog(chapterId);
        else if (choice === "delete") {
            const c = M.countSubtree(f.chapter);
            const detail = c.chapters > 1
                ? `Smaže se celá kapitola <b>${esc(f.number)} ${esc(f.chapter.name)}</b> včetně ${c.chapters - 1} podkapitol a ${c.items} položek.`
                : `Smaže se kapitola <b>${esc(f.number)} ${esc(f.chapter.name)}</b> a ${c.items} položek.`;
            if (await confirmDialog("Smazat kapitolu?", detail + " Akci lze vrátit tlačítkem Zpět.", "Smazat", true)) {
                try {
                    mutate("Smazána kapitola „" + (f.chapter.name || f.number) + "“", bud => M.deleteChapter(bud, chapterId));
                } catch (e) { toast(e.message); }
            }
        }
    }

    function moveChapterDialog(chapterId) {
        const b = currentBudget();
        const f = M.findChapter(b, chapterId);
        const targets = M.chapterMoveTargets(b, chapterId);
        const opts = targets.map((t, i) => {
            const current = (t.parentId === null && f.depth === 1 && t.kind === f.kind) || (f.parent && t.parentId === f.parent.id);
            const indent = t.depth ? "  ".repeat(t.depth) : "";
            return `<option value="${i}"${current ? " selected" : ""}>${indent}${esc(t.parentId ? "do " + t.label : t.label)}</option>`;
        }).join("");
        openDialog({
            title: "Přesunout kapitolu " + f.number,
            body: `<label class="field"><span>Kam (kapitola se přesune na konec cíle i s podkapitolami a položkami)</span><select name="target">${opts}</select></label>`,
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Přesunout", value: "ok", cls: "btn-primary" }],
            onSubmit: (_, form) => {
                const t = targets[Number(formValues(form).target)];
                mutate("Kapitola přesunuta", bud => M.moveChapter(bud, chapterId, { parentId: t.parentId, kind: t.kind }));
            }
        });
    }

    // ------------------------------------------------------------ akce: roky a rozpočty

    function addYearDialog() {
        const last = state.years.length ? state.years[state.years.length - 1].year : null;
        const suggestion = last ? last + 1 : new Date().getFullYear();
        const copyOpts = state.years.map(y => `<option value="${y.year}"${y.year === last ? " selected" : ""}>Zkopírovat strukturu z roku ${y.year}</option>`).join("");
        openDialog({
            title: "Nový rok",
            body: field("year", "Rok", String(suggestion), { number: true, required: true })
                + `<label class="field"><span>Obsah</span><select name="copy"><option value="">Prázdný rok (bez rozpočtů)</option>${copyOpts}</select></label>
                   <label class="field"><span>Částky při kopírování</span><select name="amounts">
                     <option value="keepAllocated">Zachovat přidělené částky, vynulovat čerpání</option>
                     <option value="reset">Vynulovat všechny částky</option></select></label>`,
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Založit", value: "ok", cls: "btn-primary" }],
            onSubmit: (_, form) => {
                const v = formValues(form);
                mutate("Založen rok " + v.year, () => {
                    M.addYear(state, Number(v.year), v.copy ? Number(v.copy) : null, { resetAllocated: v.amounts === "reset" });
                    ui.year = Number(v.year);
                    ui.budget = null;
                    ensureSelection();
                });
            }
        }).then(() => renderYears());
    }

    function addBudgetDialog() {
        openDialog({
            title: "Nový rozpočet v roce " + ui.year,
            body: field("code", "Kód (např. REPRE)", "", { required: true, maxlength: 20 })
                + field("name", "Název", "", { maxlength: 100 })
                + `<label class="check"><input type="checkbox" name="starter" checked> Založit první výdajovou a příjmovou kapitolu</label>`,
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Založit", value: "ok", cls: "btn-primary" }],
            onSubmit: (_, form) => {
                const v = formValues(form);
                mutate("Založen rozpočet " + v.code.toUpperCase(), () => {
                    const b = M.addBudget(state, ui.year, v.code, v.name);
                    if (v.starter) {
                        M.addChapter(b, "expense", null, { name: "Výdaje" });
                        M.addChapter(b, "income", null, { name: "Příjmy" });
                    }
                    ui.budget = b.code;
                    saveUi();
                });
            }
        });
    }

    async function manageDialog() {
        const y = currentYear();
        const b = currentBudget();
        const entries = [
            { label: "Přidat rok…", value: "add-year" },
            { label: "Přidat rozpočet…", value: "add-budget", disabled: !y },
            { label: b ? "Přejmenovat rozpočet " + b.code + "…" : "Přejmenovat rozpočet", value: "rename-budget", disabled: !b },
            { sep: true },
            { label: "Exportovat zálohu (JSON)", value: "export" },
            { label: "Importovat zálohu…", value: "import" },
            { label: b ? "Exportovat " + b.code + " do CSV (Excel)" : "Exportovat do CSV", value: "csv", disabled: !b },
            { label: "Tisk / PDF", value: "print", disabled: !b },
            { sep: true },
            { label: b ? "Smazat rozpočet " + b.code + "…" : "Smazat rozpočet", value: "delete-budget", danger: true, disabled: !b },
            { label: y ? "Smazat rok " + y.year + "…" : "Smazat rok", value: "delete-year", danger: true, disabled: !y },
            { label: "Obnovit ukázková data…", value: "reset", danger: true }
        ];
        const choice = await actionSheet("Nabídka", entries);
        if (choice === "add-year") addYearDialog();
        else if (choice === "add-budget") addBudgetDialog();
        else if (choice === "rename-budget") renameBudgetDialog();
        else if (choice === "export") exportJson();
        else if (choice === "import") $("importFile").click();
        else if (choice === "csv") exportCsv();
        else if (choice === "print") window.print();
        else if (choice === "delete-budget") {
            if (await confirmDialog("Smazat rozpočet?", `Rozpočet <b>${esc(b.code)} – ${esc(b.name)}</b> v roce ${esc(ui.year)} bude odstraněn i se všemi kapitolami a položkami.`, "Smazat", true)) {
                mutate("Smazán rozpočet " + b.code, () => { M.deleteBudget(state, ui.year, b.code); ensureSelection(); });
            }
        } else if (choice === "delete-year") {
            if (await confirmDialog("Smazat rok?", `Rok <b>${esc(y.year)}</b> bude odstraněn včetně ${y.budgets.length} rozpočtů.`, "Smazat", true)) {
                mutate("Smazán rok " + y.year, () => { M.deleteYear(state, y.year); ui.year = null; ensureSelection(); });
            }
        } else if (choice === "reset") {
            if (await confirmDialog("Obnovit ukázková data?", "Všechna data v tomto prohlížeči se nahradí ukázkovými. Doporučujeme nejdřív exportovat zálohu.", "Nahradit", true)) {
                mutate("Obnovena ukázková data", () => { state = M.sampleState(); ui.year = null; ensureSelection(); });
            }
        }
    }

    function renameBudgetDialog() {
        const b = currentBudget();
        openDialog({
            title: "Přejmenovat rozpočet " + b.code,
            body: field("name", "Název", b.name, { required: true, maxlength: 100 }),
            actions: [{ label: "Zrušit", value: "cancel" }, { label: "Uložit", value: "ok", cls: "btn-primary" }],
            onSubmit: (_, form) => {
                const v = formValues(form);
                mutate("Rozpočet přejmenován", () => M.renameBudget(state, ui.year, b.code, v.name));
            }
        });
    }

    // ------------------------------------------------------------ export / import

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

    function exportJson() {
        download("rozpocet-zaloha_" + stamp() + ".json", JSON.stringify(state, null, 2), "application/json");
        meta.lastExport = new Date().toISOString();
        meta.changesSinceExport = 0;
        saveMeta();
        renderBackupInfo();
        toast("Záloha exportována");
    }

    function exportCsv() {
        const b = currentBudget();
        // BOM, aby Excel správně poznal UTF-8 a češtinu
        download(b.code + "_" + ui.year + ".csv", "﻿" + M.budgetToCsv(b), "text/csv;charset=utf-8");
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
                storageOk = true;
                mutate("Záloha importována", () => { state = next; ensureSelection(); });
            }
        };
        reader.readAsText(file);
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

    function onClick(e) {
        const el = e.target.closest("[data-action]");
        if (!el) return;
        const action = el.getAttribute("data-action");
        const id = el.getAttribute("data-id");
        try {
            switch (action) {
                case "select-budget": ui.budget = el.getAttribute("data-code"); ui.view = "budget"; saveUi(); render(); window.scrollTo({ top: 0 }); break;
                case "open-settings": ui.view = "settings"; saveUi(); render(); window.scrollTo({ top: 0 }); break;
                case "add-budget": addBudgetDialog(); break;
                case "add-year": addYearDialog(); break;
                case "add-root": addChapterDialog(el.getAttribute("data-kind"), null); break;
                case "add-sub": addChapterDialog(null, id); break;
                case "add-item": addItemDialog(id); break;
                case "edit-item": editItemDialog(id); break;
                case "item-menu": itemMenu(id); break;
                case "chapter-menu": chapterMenu(id); break;
                case "toggle":
                    if (ui.collapsed[id]) delete ui.collapsed[id]; else ui.collapsed[id] = true;
                    saveUi(); render(); break;
                case "undo": $("toast").hidden = true; undo(); break;
            }
        } catch (err) {
            toast(err.message);
        }
    }

    function setAllCollapsed(collapsed) {
        const b = currentBudget();
        if (!b) return;
        ui.collapsed = {};
        if (collapsed) M.walkChapters(b, ch => { ui.collapsed[ch.id] = true; });
        saveUi();
        render();
    }

    function init() {
        state = loadState();
        const savedUi = readJson(UI_KEY);
        if (savedUi) ui = Object.assign(ui, savedUi, { search: "" });
        const savedSettings = readJson(SETTINGS_KEY);
        if (savedSettings && THEMES.some(t => t.value === savedSettings.theme)) settings = Object.assign(settings, savedSettings);
        applyTheme();
        const savedMeta = readJson(META_KEY);
        if (savedMeta) meta = Object.assign(meta, savedMeta);
        if (storageOk && !readJson(STORAGE_KEY)) persist(); // první spuštění: uložit ukázková data
        ensureSelection();

        document.addEventListener("click", onClick);
        setupDialog();
        $("yearSelect").addEventListener("change", e => {
            if (e.target.value === "__new") { addYearDialog(); return; }
            ui.year = Number(e.target.value);
            ui.view = "budget";
            ensureSelection();
            render();
        });
        $("menuBtn").addEventListener("click", manageDialog);
        $("settingsView").addEventListener("change", e => {
            if (e.target.name === "theme") {
                settings.theme = e.target.value;
                writeJson(SETTINGS_KEY, settings);
                applyTheme();
            }
        });
        $("undoBtn").addEventListener("click", undo);
        $("expandAllBtn").addEventListener("click", () => setAllCollapsed(false));
        $("collapseAllBtn").addEventListener("click", () => setAllCollapsed(true));
        let searchTimer = null;
        $("searchInput").addEventListener("input", e => {
            clearTimeout(searchTimer);
            searchTimer = setTimeout(() => { ui.search = e.target.value.trim().toLowerCase(); render(); }, 150);
        });
        $("importFile").addEventListener("change", e => {
            const file = e.target.files && e.target.files[0];
            if (file) importJson(file);
            e.target.value = "";
        });
        document.addEventListener("keydown", e => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey && !$("dialog").open
                && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName)) {
                e.preventDefault();
                undo();
            }
        });
        // změna v jiné záložce prohlížeče → načíst aktuální data
        window.addEventListener("storage", e => {
            if (e.key === STORAGE_KEY && e.newValue) {
                try {
                    state = M.normalizeState(JSON.parse(e.newValue));
                    ensureSelection();
                    render();
                    toast("Data byla změněna v jiném okně – načteno.");
                } catch (err) { /* ignorovat */ }
            }
        });

        render();

        if ("serviceWorker" in navigator && location.protocol === "https:") {
            navigator.serviceWorker.register("sw.js").catch(() => { /* offline režim není nutný */ });
        }
    }

    init();
})();
