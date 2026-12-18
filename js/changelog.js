/*
 * Rozpočet ČSMP – číslo verze aplikace a přehled změn (bez DOM).
 *
 * Číslo verze se mění jen při vydání do produkce (sloučení test → main). Nová verze se přidává
 * NA ZAČÁTEK seznamu VERSIONS; první položka je aktuální verze, kterou ukazuje zápatí.
 * Texty změn jsou krátké věty pro běžné uživatele (bez technických podrobností), bez HTML.
 */
(function (global) {
    "use strict";

    /** Vydané verze od nejnovější. date = den vydání do produkce (RRRR-MM-DD). */
    const VERSIONS = [
        {
            version: "1.0",
            date: "2026-12-18",
            changes: [
                "První číslovaná verze aplikace Rozpočet ČSMP."
            ]
        }
    ];

    /** Aktuální (nejnovější) verze. */
    function current() { return VERSIONS[0]; }

    /** Datum vydání česky („18. 12. 2026“), prázdné, když ještě není. */
    function fmtDate(iso) {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso || "");
        return m ? `${Number(m[3])}. ${Number(m[2])}. ${m[1]}` : "";
    }

    const api = { VERSIONS, current, fmtDate };

    if (typeof module !== "undefined" && module.exports) module.exports = api;
    else global.BudgetChangelog = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
