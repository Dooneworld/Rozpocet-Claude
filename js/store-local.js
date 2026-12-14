/*
 * Rozpočet ČSMP – úložiště v prohlížeči (localStorage).
 * Používá se, když není nastavena databáze Supabase (js/config.js), např. pro vyzkoušení.
 * Rozhraní je stejné jako u SupabaseStore (js/store-supabase.js); všechny operace vracejí Promise.
 */
(function (global) {
    "use strict";

    const M = global.BudgetModel;
    const STORAGE_KEY = "rozpocet-csmp:data:v1";
    const UNDO_LIMIT = 30;

    function readJson(key) {
        try {
            const raw = localStorage.getItem(key);
            return raw ? JSON.parse(raw) : null;
        } catch (e) {
            return null;
        }
    }

    function LocalStore() {
        this.mode = "local";
        this.state = M.createState();
        this.user = null;
        this.undoStack = [];
        this.storageOk = true;
        this.warning = null;
        this.listeners = [];
        // nastavení aplikace (Administrace → Nastavení) je jen v režimu s databází; tady platí výchozí hodnoty
        this.appSettings = M.normalizeAppSettings(null);
        this.settingsReady = false;
    }

    LocalStore.prototype = {
        async init() {
            const raw = readJson(STORAGE_KEY);
            if (raw) {
                try {
                    this.state = M.normalizeState(raw);
                } catch (e) {
                    this.warning = "Uložená data se nepodařilo načíst (" + e.message + "). Zobrazuji ukázková data; původní záznam zůstal v prohlížeči beze změny.";
                    this.storageOk = false; // poškozená data automaticky nepřepisovat
                    this.state = M.sampleState();
                }
            } else {
                this.state = M.sampleState();
                this._persist();
            }
            // změna v jiné záložce prohlížeče
            window.addEventListener("storage", e => {
                if (e.key !== STORAGE_KEY || !e.newValue) return;
                try {
                    this.state = M.normalizeState(JSON.parse(e.newValue));
                    this._emit("Data byla změněna v jiném okně – načteno.");
                } catch (err) { /* ignorovat */ }
            });
            return { signedIn: true };
        },

        onChange(fn) { this.listeners.push(fn); },
        _emit(message) { this.listeners.forEach(fn => fn(message)); },

        // ---------------------------------------------------------------- oprávnění (lokálně vše)
        isAdmin() { return true; },
        async listYearBudgets(year) {
            const y = M.getYear(this.state, year);
            return y ? y.budgets.map(b => ({ code: b.code, name: b.name })) : [];
        },
        canManageYears() { return true; },
        canColorChapters() { return true; },
        isBudgetLocked(budget) { return M.isBudgetLocked(this.state, budget); },
        canEdit(budget) { return !this.isBudgetLocked(budget); },
        canManageBudget(budget) { return !this.isBudgetLocked(budget); },
        managesBudget() { return true; },
        canCreateBudgets() { return true; },
        chapterRights(budget) { return this.isBudgetLocked(budget) ? M.readOnlyRights(M.FULL_RIGHTS) : M.FULL_RIGHTS; },
        roleLabel() { return "vše (data v prohlížeči)"; },

        get canUndo() { return this.undoStack.length > 0; },
        get undoLabel() { return this.undoStack.length ? this.undoStack[this.undoStack.length - 1].label : ""; },

        async loadYear() { /* vše je v paměti */ },
        /** Rozpočty roku jen pro čtení (přehled celého roku). */
        async yearBudgets(year) { const y = M.getYear(this.state, Number(year)); return y ? y.budgets : []; },
        async refresh() { /* nic */ },
        /** Cíl odkazu (lokálně se rozpočet v odkazu zadává kódem). */
        async linkTarget(ref) {
            const y = this.state.years.find(x => x.budgets.some(b => b.code === ref));
            return y ? { status: "ok", year: y.year, code: ref } : { status: "missing" };
        },

        _persist() {
            if (!this.storageOk) return;
            try {
                localStorage.setItem(STORAGE_KEY, JSON.stringify(this.state));
                this.warning = null;
            } catch (e) {
                this.warning = "Změny se nepodařilo uložit do prohlížeče (soukromé okno nebo plné úložiště?). Exportujte zálohu, jinak o změny přijdete.";
            }
        },

        /** Provede změnu s možností vrácení. Při chybě se stav vrátí. */
        _mutate(label, fn) {
            const snapshot = JSON.stringify(this.state);
            try {
                fn();
            } catch (e) {
                this.state = JSON.parse(snapshot);
                throw e;
            }
            this.undoStack.push({ label, snapshot });
            if (this.undoStack.length > UNDO_LIMIT) this.undoStack.shift();
            this._persist();
        },

        async undo() {
            const last = this.undoStack.pop();
            if (!last) return null;
            this.state = JSON.parse(last.snapshot);
            this._persist();
            return last.label;
        },

        // ---------------------------------------------------------------- roky a rozpočty
        async addYear(year, copyFrom, opts) {
            this._mutate("Založen rok " + year, () => M.addYear(this.state, year, copyFrom, opts));
        },
        async deleteYear(year) {
            this._mutate("Smazán rok " + year, () => M.deleteYear(this.state, year));
        },
        async setYearLocked(year, locked) {
            this._mutate((locked ? "Uzavřen rok " : "Odemčen rok ") + year, () => M.setYearLocked(this.state, year, locked));
        },
        async renameYear(year, newYear) {
            this._mutate("Rok " + year + " přejmenován na " + newYear, () => M.renameYear(this.state, year, newYear));
        },
        async addBudget(year, code, name, starter) {
            let created;
            this._mutate("Založen rozpočet " + String(name || code || "").trim(), () => {
                created = M.addBudget(this.state, year, code, name);
                if (starter) {
                    M.addChapter(created, "expense", null, { name: "Výdaje" });
                    M.addChapter(created, "income", null, { name: "Zdroje" });
                }
            });
            return created.code;
        },
        async moveBudget(year, code, index) {
            this._mutate("Změněno pořadí rozpočtů", () => M.moveBudget(this.state, year, code, index));
        },
        async renameBudget(year, code, name, newCode) {
            let next;
            this._mutate("Rozpočet přejmenován", () => { next = M.renameBudget(this.state, year, code, name, newCode); });
            return next;
        },
        async duplicateBudget(year, code, targetYear, newCode, newName, amounts) {
            let created;
            this._mutate("Zkopírován rozpočet " + ((M.getBudget(this.state, year, code) || {}).name || code), () => {
                created = M.duplicateBudget(this.state, year, code, targetYear, newCode, newName, amounts);
            });
            return created.code;
        },
        async deleteBudget(year, code) {
            this._mutate("Smazán rozpočet " + ((M.getBudget(this.state, year, code) || {}).name || code), () => M.deleteBudget(this.state, year, code));
        },

        // ---------------------------------------------------------------- kapitoly
        async addChapter(b, kind, parentId, data) {
            this._mutate("Přidána kapitola „" + data.name + "“", () => M.addChapter(b, kind, parentId, data));
        },
        async updateChapter(b, id, data) {
            const f = M.findChapter(b, id);
            const name = data.name !== undefined ? data.name : f ? f.chapter.name : "";
            this._mutate((data.name === undefined ? "Změněna barva kapitoly „" : "Upravena kapitola „") + name + "“", () => M.updateChapter(b, id, data));
        },
        async deleteChapter(b, id) {
            this._mutate("Smazána kapitola", () => M.deleteChapter(b, id));
        },
        async shiftChapter(b, id, delta) {
            this._mutate(delta < 0 ? "Kapitola posunuta nahoru" : "Kapitola posunuta dolů", () => M.shiftChapter(b, id, delta));
        },
        async moveChapter(b, id, target) {
            this._mutate("Kapitola přesunuta", () => M.moveChapter(b, id, target));
        },

        // ---------------------------------------------------------------- položky
        async addItem(b, chapterId, data, position) {
            this._mutate("Přidána položka „" + data.name + "“", () => M.addItem(b, chapterId, data, position));
        },
        async updateItem(b, id, data) {
            this._mutate("Upravena položka „" + data.name + "“", () => M.updateItem(b, id, data));
        },
        async deleteItem(b, id) {
            this._mutate("Smazána položka", () => M.deleteItem(b, id));
        },
        async shiftItem(b, id, delta) {
            this._mutate(delta < 0 ? "Položka posunuta nahoru" : "Položka posunuta dolů", () => M.shiftItem(b, id, delta));
        },
        async moveItem(b, id, targetChapterId, position, mixed) {
            this._mutate("Položka přesunuta", () => M.moveItem(b, id, targetChapterId, position, mixed));
        },
        async setItemFinal(b, id, final) {
            this._mutate(final ? "Položka uzamčena" : "Položka odemčena", () => M.setItemFinal(b, id, final));
        },
        async setChapterFinal(b, id, final) {
            this._mutate(final ? "Kapitola uzamčena" : "Kapitola odemčena", () => M.setChapterFinal(b, id, final));
        },
        async settleItem(b, id, otherId) {
            this._mutate("Alokace vyrovnána", () => M.settleItem(b, id, otherId));
        },

        // ---------------------------------------------------------------- vlastní sloupce
        async addColumn(b, chapterId, data, index) {
            this._mutate("Přidán sloupec „" + data.name + "“", () => M.addColumn(b, chapterId, data, index));
        },
        async updateColumn(b, id, data) {
            this._mutate("Upraven sloupec „" + data.name + "“", () => M.updateColumn(b, id, data));
        },
        async deleteColumn(b, id) {
            this._mutate("Smazán sloupec", () => M.deleteColumn(b, id));
        },
        async moveColumn(b, id, index) {
            this._mutate("Sloupec přesunut", () => M.moveColumn(b, id, index));
        },
        async shiftColumn(b, id, delta) {
            this._mutate("Sloupec posunut", () => M.shiftColumn(b, id, delta));
        },
        async setAmountOrder(b, chapterId, order) {
            this._mutate("Změněno pořadí sloupců", () => M.setAmountOrder(b, chapterId, order));
        },

        // ---------------------------------------------------------------- záloha
        async exportState() { return this.state; },
        async importState(next) {
            this.storageOk = true;
            this._mutate("Záloha importována", () => { this.state = next; });
        },
        async resetSample() {
            this._mutate("Obnovena ukázková data", () => { this.state = M.sampleState(); });
        }
    };

    global.LocalStore = LocalStore;
})(window);
