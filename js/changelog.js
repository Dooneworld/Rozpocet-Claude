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
            date: "",
            changes: [
                "První číslovaná verze aplikace Rozpočet ČSMP.",
                "Rozpočty po letech s kapitolami, podkapitolami a položkami; částky Alokováno, Vyčerpáno a Zbývá.",
                "Přehled roku s kartami rozpočtů a srovnáním s minulým rokem.",
                "Role a oprávnění až na úroveň kapitol, zamykání položek a kapitol, uzavření roku.",
                "Historie změn, upozornění e-mailem a v telefonu, odkazy přímo na rozpočet nebo položku.",
                "Export do Excelu, vlastní sloupce a barvy kapitol, vzhled Sklo ve světlém i tmavém motivu.",
                "Novinky v této verzi: Nápověda s častými dotazy a úvodní průvodce pro nové uživatele.",
                "Rychlejší ukládání: změna se ukáže hned po potvrzení, ostatní se dočte na pozadí.",
                "Animace znaku svazu při načítání a lepší ovládání na telefonu (lišta Uložit / Zrušit, přetažení stránky).",
                "Zdroje vypadají stejně jako výdaje, hlavní kapitoly Zdrojů jsou zelené."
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
