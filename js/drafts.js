/*
 * Rozpočet ČSMP – koncepty rozepsaných formulářů (bez DOM).
 *
 * Rozepsaný formulář položky se průběžně ukládá do localStorage, aby se neztratil při výpadku spojení,
 * obnovení stránky nebo zavření okna na mobilu. Koncept se smaže po úspěšném uložení nebo po tlačítku Zrušit.
 * Klíč konceptu obsahuje uživatele, rozpočet a položku (u nové položky kapitolu), takže se koncepty
 * různých lidí na sdíleném zařízení nepletou. Staré koncepty (po MAX_AGE) se zahodí.
 */
(function (global) {
    "use strict";

    const STORAGE_KEY = "rozpocet-csmp-drafts";
    const MAX_AGE = 14 * 24 * 3600 * 1000; // 14 dní

    /** Klíč konceptu: uživatel | rozpočet | položka (nebo nová položka v kapitole). */
    function draftKey(userId, budgetId, target) {
        return [userId || "local", budgetId || "", target || ""].join("|");
    }

    /** Liší se hodnoty formuláře od výchozích? (porovnává jen klíče, které formulář má) */
    function changed(initial, current) {
        const keys = new Set(Object.keys(initial || {}).concat(Object.keys(current || {})));
        for (const k of keys) {
            const a = initial && initial[k] !== undefined ? String(initial[k]) : "";
            const b = current && current[k] !== undefined ? String(current[k]) : "";
            if (a !== b) return true;
        }
        return false;
    }

    /** Je chyba výpadkem spojení (a ne např. chybou oprávnění)? */
    function isNetworkError(err) {
        if (!err) return false;
        if (err.offline) return true;
        return /Failed to fetch|NetworkError|Load failed|Network request failed|Nelze se spojit se serverem/i.test(err.message || "");
    }

    /**
     * Úložiště konceptů nad Storage (localStorage). Při chybě úložiště (plné, zakázané) se nic nestane:
     * koncept je pojistka, ne podmínka práce.
     */
    function DraftStore(storage, now) {
        this.storage = storage;
        this.now = now || (() => Date.now());
    }
    DraftStore.prototype._read = function () {
        try {
            const raw = this.storage && this.storage.getItem(STORAGE_KEY);
            const all = raw ? JSON.parse(raw) : {};
            return all && typeof all === "object" && !Array.isArray(all) ? all : {};
        } catch (e) {
            return {};
        }
    };
    DraftStore.prototype._write = function (all) {
        try {
            if (!this.storage) return false;
            if (Object.keys(all).length) this.storage.setItem(STORAGE_KEY, JSON.stringify(all));
            else this.storage.removeItem(STORAGE_KEY);
            return true;
        } catch (e) {
            return false;
        }
    };
    /** Vrátí koncept { values, version, original, savedAt } nebo null (staré koncepty zahodí). */
    DraftStore.prototype.load = function (key) {
        const all = this._read();
        const d = all[key];
        if (!d || typeof d !== "object" || !d.values) return null;
        if (!(this.now() - (d.savedAt || 0) <= MAX_AGE)) { delete all[key]; this._write(all); return null; }
        return d;
    };
    /** Uloží koncept; data = { values, version?, original? }. Vrací false, když úložiště nejde použít. */
    DraftStore.prototype.save = function (key, data) {
        const all = this._read();
        const t = this.now();
        Object.keys(all).forEach(k => { if (!(t - ((all[k] && all[k].savedAt) || 0) <= MAX_AGE)) delete all[k]; });
        all[key] = Object.assign({}, data, { savedAt: t });
        return this._write(all);
    };
    DraftStore.prototype.remove = function (key) {
        const all = this._read();
        if (!(key in all)) return;
        delete all[key];
        this._write(all);
    };

    const api = { STORAGE_KEY, MAX_AGE, draftKey, changed, isNetworkError, DraftStore };

    if (typeof module !== "undefined" && module.exports) module.exports = api;
    else global.BudgetDrafts = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
