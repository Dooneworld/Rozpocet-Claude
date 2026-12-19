/*
 * Rozpočet ČSMP – datový model a čistá logika (bez DOM).
 *
 * Model: Rok → Rozpočet → Kapitola (libovolně vnořená) → Položka.
 * Kořenové kapitoly jsou dvou druhů: výdajové a příjmové; každý druh se čísluje samostatně od 1.
 * Uvnitř kapitoly jsou nejdřív přímé položky, pak podkapitoly, a sdílejí jedno pořadí:
 * kapitola 1 se dvěma položkami a jednou podkapitolou má položky 1.1, 1.2 a podkapitolu 1.3
 * (její položky 1.3.1, …). Každá položka i kapitola tak má jednoznačné číslo.
 *
 * Každá hlavní kapitola může mít vlastní volitelné sloupce (columns: [{ id, name, type }]), které platí pro
 * celý její podstrom; hodnoty jsou u položek v item.extra[columnId] (text). Typ sloupce: "text", "number"
 * (sčítá se), "currency:EUR" (částka v měně sloupce, sčítá se), "date" (hodnota "2026-03-01") nebo "range"
 * (termín od–do, hodnota "2026-03-01/2026-03-05") nebo "range-noyear" (totéž, ale v tabulce a exportu bez roku). Hlavní kapitola
 * nese také pořadí tří pevných sloupců částek (amountOrder), které je společné pro celý rozpočet (všechny
 * hlavní kapitoly mají stejné, aby částky byly vždy pod sebou). Čerpáno (skutečnost) smí přesáhnout
 * naplánováno (plán) – takovou položku aplikace zvýrazní červeně; naplánované výdaje celkem nesmí přesáhnout plánované příjmy rozpočtu.
 *
 * Čerpání po zdrojích: zdroje financování jsou příjmové položky rozpočtu. Výdajová položka může mít
 * item.sources = { idPříjmovéPoložky: částka }; její čerpáno (spent) = součet zdrojů + případná část
 * „bez určení zdroje“ (starší data). Čerpáno příjmové položky se ručně nezadává: je to vždy součet čerpání
 * všech výdajů z tohoto zdroje (model ho po každé změně přepočítá).
 *
 * Soubor funguje v prohlížeči (globální objekt BudgetModel) i v Node (module.exports).
 */
(function (global) {
    "use strict";

    const SCHEMA_VERSION = 3;
    /** Druhy vlastních sloupců; měna se ukládá jako typ "currency:KÓD" (např. "currency:EUR"). */
    const COLUMN_TYPES = ["text", "number", "currency", "date", "range", "range-noyear"];
    /** Nabízené měny (ISO 4217); první je výchozí. */
    const CURRENCIES = ["CZK", "EUR", "USD", "GBP", "CHF", "PLN", "HUF", "SEK", "NOK", "DKK", "JPY", "CNY", "CAD", "AUD"];
    /** Šířka volitelného sloupce v px (null = výchozí COLUMN_WIDTH). */
    const COLUMN_WIDTH = 110, COLUMN_WIDTH_MIN = 40, COLUMN_WIDTH_MAX = 600;
    /** Výchozí šířka sloupce s termínem (od–do se do běžné šířky nevejde). */
    const COLUMN_WIDTH_RANGE = 170;
    /** Výchozí šířka termínu bez roku („30. 12. – 31. 12.“). */
    const COLUMN_WIDTH_RANGE_NOYEAR = 130;

    /** Platná šířka sloupce, nebo null (výchozí); neplatná hodnota → chyba (strict) nebo null. */
    function columnWidth(value, strict) {
        if (value === null || value === undefined || String(value).trim() === "") return null;
        const n = Math.round(Number(value));
        if (isFinite(n) && n >= COLUMN_WIDTH_MIN && n <= COLUMN_WIDTH_MAX) return n;
        if (strict) throw new Error("Šířka sloupce musí být " + COLUMN_WIDTH_MIN + " až " + COLUMN_WIDTH_MAX + " px.");
        return null;
    }

    /** Zobrazovaná šířka sloupce (nastavená, jinak výchozí). */
    function widthOf(column) {
        if (column && column.width) return column.width;
        if (isNoYearRange(column)) return COLUMN_WIDTH_RANGE_NOYEAR;
        return columnKind(column) === "range" ? COLUMN_WIDTH_RANGE : COLUMN_WIDTH;
    }

    /** Kopie definice sloupce s novým id (název, typ, šířka). */
    /** Platný typ sloupce (neznámý = "text"; samotné "currency" = koruny). */
    function columnType(type) {
        const t = String(type === null || type === undefined ? "" : type).trim();
        if (t === "currency") return "currency:" + CURRENCIES[0];
        if (/^currency:[A-Z]{3}$/.test(t)) return t;
        return COLUMN_TYPES.indexOf(t) >= 0 ? t : "text";
    }

    /** Druh sloupce: "text" | "number" | "currency" | "date" | "range" (termín s rokem i bez roku). */
    function columnKind(col) {
        const t = columnType(col && typeof col === "object" ? col.type : col);
        if (t === "range-noyear") return "range";
        return t.indexOf("currency:") === 0 ? "currency" : t;
    }

    /** Termín, který se v tabulce a exportu zobrazuje bez roku? (typ "range-noyear") */
    function isNoYearRange(col) {
        return columnType(col && typeof col === "object" ? col.type : col) === "range-noyear";
    }

    /** Měna sloupce (jen u druhu "currency"), jinak "". */
    function columnCurrency(col) {
        const t = columnType(col && typeof col === "object" ? col.type : col);
        return t.indexOf("currency:") === 0 ? t.slice(9) : "";
    }

    /** Sčítá se sloupec v kapitolách? (číslo a měna) */
    function isSumColumn(col) {
        const k = columnKind(col);
        return k === "number" || k === "currency";
    }

    function copyColumn(c, id) {
        const col = { id, name: c.name, type: c.type };
        if (c.width) col.width = c.width;
        return col;
    }
    const AMOUNT_COLUMNS = ["allocated", "spent", "remaining"];
    const KIND = { EXPENSE: "expense", INCOME: "income" };

    /*
     * Podrobná práva ke kapitole (podle hlavní kapitoly). Plná práva má správce rozpočtu,
     * administrátor a režim jen v prohlížeči; žádná práva = jen čtení. hidden = skryté sloupce
     * ("allocated", "spent", "remaining", "note" nebo id volitelného sloupce).
     */
    const RIGHT_KEYS = ["allocated", "spent", "extra", "note", "structure", "columns"];
    /** Čerpání po zdrojích v detailu položky: "none" = nevidí (jen součet v tabulce), "view" = vidí, "edit" = vidí a mění. */
    const SPENDING_LEVELS = ["none", "view", "edit"];
    const FULL_RIGHTS = Object.freeze({ allocated: true, spent: true, extra: true, note: true, structure: true, columns: true, spending: "edit", finalize: true, hidden: new Set() });
    const NO_RIGHTS = Object.freeze({ allocated: false, spent: false, extra: false, note: false, structure: false, columns: false, spending: "none", finalize: false, hidden: new Set() });
    /** Smí uživatel v kapitole měnit aspoň něco u položek? */
    function canEditAnyField(r) { return !!(r && (r.allocated || r.spent || r.extra || r.note || r.structure || r.spending === "edit")); }
    /** Vidí uživatel v detailu položky čerpání po zdrojích? */
    function canViewSpending(r) { return !!r && (r.spending === "view" || r.spending === "edit"); }

    function uid() {
        return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    }

    function deepClone(obj) {
        return JSON.parse(JSON.stringify(obj));
    }

    // ------------------------------------------------------------ tvorba entit

    function createItem(data) {
        data = data || {};
        return {
            id: uid(),
            name: String(data.name || ""),
            allocated: toAmount(data.allocated),
            spent: toAmount(data.spent),
            note: String(data.note || ""),
            extra: cleanExtra(data.extra),
            sources: cleanSources(data.sources)
        };
    }

    /** Čerpání po zdrojích: { idZdroje: částka > 0 }; nuly a neplatné hodnoty se neukládají. */
    function cleanSources(sources) {
        const out = {};
        if (sources && typeof sources === "object") {
            Object.keys(sources).forEach(k => {
                const n = round2(toNumber(sources[k]));
                if (isFinite(n) && n > 0) out[k] = n;
            });
        }
        return out;
    }

    function round2(n) { return Math.round(n * 100) / 100; }

    /** Součet čerpání položky ze zdrojů. */
    function sourcesSum(item) {
        let sum = 0;
        Object.keys((item && item.sources) || {}).forEach(k => { sum += item.sources[k]; });
        return round2(sum);
    }

    /** Hodnoty vlastních sloupců: { columnId: text }; prázdné hodnoty se neukládají. */
    function cleanExtra(extra) {
        const out = {};
        if (extra && typeof extra === "object") {
            Object.keys(extra).forEach(k => {
                const v = extra[k] === null || extra[k] === undefined ? "" : String(extra[k]);
                if (v !== "") out[k] = v;
            });
        }
        return out;
    }

    function createChapter(data) {
        data = data || {};
        const ch = {
            id: uid(),
            name: String(data.name || ""),
            columns: [],
            amountOrder: AMOUNT_COLUMNS.slice(),
            items: [],
            children: []
        };
        const hue = normalizeHue(data.hue);
        if (hue !== null) ch.hue = hue;
        return ch;
    }

    function createBudget(code, name) {
        return { code: String(code), name: String(name || code), expense: [], income: [] };
    }

    function createState() {
        return { version: SCHEMA_VERSION, years: [] };
    }

    // ------------------------------------------------------------ čísla

    /** Převede vstup (číslo nebo text v českém i anglickém zápisu) na číslo; prázdné = 0. */
    function toNumber(value) {
        if (typeof value === "number") return isFinite(value) ? value : 0;
        if (value === null || value === undefined) return 0;
        let s = String(value).replace(/\s| |Kč/gi, "").trim();
        if (s === "") return 0;
        if (s.indexOf(",") >= 0 && s.indexOf(".") >= 0) {
            // 1.234,50 → 1234.50
            s = s.replace(/\./g, "").replace(",", ".");
        } else {
            s = s.replace(",", ".");
        }
        const n = Number(s);
        return isFinite(n) ? n : NaN;
    }

    /** Částka (Kč) zaokrouhlená na haléře, jak ji uloží i databáze (numeric(14, 2)); neplatná = NaN. */
    function toAmount(value) {
        const n = toNumber(value);
        return isNaN(n) ? NaN : round2(n);
    }

    /** Ověří, že vstup lze převést na číslo (prázdný vstup je 0). */
    function isValidNumber(value) {
        return !isNaN(toNumber(value));
    }

    // ------------------------------------------------------------ data a termíny vlastních sloupců

    const pad2 = n => (n < 10 ? "0" : "") + n;
    function isoDate(y, m, d) {
        if (!(y >= 1900 && y <= 2200 && m >= 1 && m <= 12 && d >= 1)) return null;
        const t = new Date(Date.UTC(y, m - 1, d));
        if (t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d) return null;
        return y + "-" + pad2(m) + "-" + pad2(d);
    }

    /**
     * Datum zadané člověkem → "RRRR-MM-DD". Přijímá "1. 3. 2026", "1.3.2026", "1.3.26", "1/3/2026",
     * "2026-03-01" i "1. 3." (rok = defaultYear, jinak letošní). Prázdné → "", neplatné → null.
     */
    function parseDate(value, defaultYear) {
        const s = String(value === null || value === undefined ? "" : value).trim();
        if (!s) return "";
        let r = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
        if (r) return isoDate(+r[1], +r[2], +r[3]);
        r = /^(\d{1,2})\s*[./]\s*(\d{1,2})\s*(?:[./]\s*(\d{4}|\d{2})?\s*)?$/.exec(s);
        if (!r) return null;
        let y = r[3] ? +r[3] : Number(defaultYear) || new Date().getFullYear();
        if (r[3] && r[3].length === 2) y += 2000;
        return isoDate(y, +r[2], +r[1]);
    }

    /** "2026-03-01" → "1. 3. 2026" (neplatné vrátí beze změny). */
    function formatDate(iso) {
        const r = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ""));
        return r ? (+r[3]) + ". " + (+r[2]) + ". " + r[1] : String(iso || "");
    }

    /** Termín od–do → "RRRR-MM-DD/RRRR-MM-DD"; vyplněný jen jeden konec = jednodenní termín. Prázdné → "". */
    function parseRange(from, to, defaultYear) {
        const a = parseDate(from, defaultYear), b = parseDate(to, defaultYear);
        if (a === null) throw new Error("Začátek termínu není platné datum (např. 1. 3. 2026).");
        if (b === null) throw new Error("Konec termínu není platné datum (např. 5. 3. 2026).");
        if (!a && !b) return "";
        const x = a || b, y = b || a;
        if (y < x) throw new Error("Konec termínu je dřív než jeho začátek.");
        return x + "/" + y;
    }

    /** Uložený termín → { from, to } ("RRRR-MM-DD"); neplatný → null. */
    function splitRange(value) {
        const r = /^(\d{4}-\d{2}-\d{2})\/(\d{4}-\d{2}-\d{2})$/.exec(String(value || ""));
        return r ? { from: r[1], to: r[2] } : null;
    }

    /** "2026-03-01/2026-03-05" → "1. 3. – 5. 3. 2026"; stejný den → jedno datum. */
    function formatRange(value) {
        const r = splitRange(value);
        if (!r) return String(value || "");
        if (r.from === r.to) return formatDate(r.from);
        const a = formatDate(r.from), b = formatDate(r.to);
        return r.from.slice(0, 4) === r.to.slice(0, 4) ? a.slice(0, a.lastIndexOf(" ")) + " – " + b : a + " – " + b;
    }

    /**
     * Termín bez roku musí ležet celý v roce rozpočtu (v tabulce rok není vidět). Vrátí hodnotu, jinak chyba.
     * Jiný typ sloupce, prázdná hodnota nebo neznámý rok → bez kontroly.
     */
    function checkRangeYear(col, value, year) {
        const r = splitRange(value), y = Number(year);
        if (!r || !isNoYearRange(col) || !(y >= 1900 && y <= 2200)) return value;
        if (+r.from.slice(0, 4) !== y || +r.to.slice(0, 4) !== y) {
            throw new Error("Sloupec „" + ((col && col.name) || "") + "“: termín musí být celý v roce " + y + " (rok rozpočtu).");
        }
        return value;
    }

    /** Termín bez roku: "2026-05-03/2026-05-10" → "3. 5. – 10. 5."; stejný den → "3. 5.". */
    function formatRangeShort(value) {
        const r = splitRange(value);
        if (!r) return String(value || "");
        const dm = iso => { const t = formatDate(iso); return t.slice(0, t.lastIndexOf(" ")); };
        return r.from === r.to ? dm(r.from) : dm(r.from) + " – " + dm(r.to);
    }

    const NUM_FORMAT = new Intl.NumberFormat("cs-CZ", { maximumFractionDigits: 4 });
    const CURRENCY_FORMATS = {};
    /** Částka v měně: "1 234,5 €", "100 Kč". */
    function formatCurrency(n, currency) {
        const c = currency || CURRENCIES[0];
        if (!CURRENCY_FORMATS[c]) {
            try {
                // vždy s desetinnými místy měny (Kč, € … 2 = haléře / centy; u JPY 0)
                const d = new Intl.NumberFormat("cs-CZ", { style: "currency", currency: c }).resolvedOptions().maximumFractionDigits;
                CURRENCY_FORMATS[c] = new Intl.NumberFormat("cs-CZ", { style: "currency", currency: c, minimumFractionDigits: d, maximumFractionDigits: d });
            } catch (e) {
                const f = new Intl.NumberFormat("cs-CZ", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
                CURRENCY_FORMATS[c] = { format: x => f.format(x) + "\u00a0" + c };
            }
        }
        return CURRENCY_FORMATS[c].format(n);
    }

    /**
     * Hodnota vlastního sloupce pro zobrazení (číslo, měna, datum, termín); neplatná zůstane jak je.
     * Termín bez roku ("range-noyear") se zkrátí na den a měsíc, s fullDate = true ukáže celé datum (bublina u buňky).
     */
    function formatColumnValue(col, value, fullDate) {
        const v = value === null || value === undefined ? "" : String(value);
        if (v === "") return "";
        const kind = columnKind(col);
        if (kind === "number" || kind === "currency") {
            const n = toNumber(v);
            if (isNaN(n)) return v;
            return kind === "currency" ? formatCurrency(n, columnCurrency(col)) : NUM_FORMAT.format(n);
        }
        if (kind === "date") return formatDate(v);
        if (kind === "range") return !fullDate && isNoYearRange(col) && splitRange(v) ? formatRangeShort(v) : formatRange(v);
        return v;
    }

    /**
     * Ověří a sjednotí hodnotu vlastního sloupce k uložení (datum → "RRRR-MM-DD", termín → "od/do",
     * číslo a měna musí být číslo). Prázdné → "". Neplatné → chyba s názvem sloupce.
     */
    function normalizeColumnValue(col, value, defaultYear) {
        const v = String(value === null || value === undefined ? "" : value).trim();
        if (!v) return "";
        const kind = columnKind(col);
        const name = "Sloupec „" + ((col && col.name) || "") + "“";
        if (kind === "number" || kind === "currency") {
            if (!isValidNumber(v)) throw new Error(name + " musí obsahovat číslo.");
            return v;
        }
        if (kind === "date") {
            const d = parseDate(v, defaultYear);
            if (!d) throw new Error(name + " musí obsahovat datum (např. 1. 3. 2026).");
            return d;
        }
        if (kind === "range") {
            if (splitRange(v)) { const r = splitRange(v); return checkRangeYear(col, parseRange(r.from, r.to), defaultYear); }
            const parts = v.split(/\s*(?:\/|–|—|\s-\s)\s*/);
            if (parts.length === 2) {
                let res;
                try { res = parseRange(parts[0], parts[1], defaultYear); } catch (e) { throw new Error(name + ": " + e.message); }
                return checkRangeYear(col, res, defaultYear);
            }
            throw new Error(name + " musí obsahovat termín od–do (např. 1. 3. 2026 – 5. 3. 2026).");
        }
        return v.slice(0, 200);
    }

    // ------------------------------------------------------------ vyhledávání

    function getYear(state, year) {
        return state.years.find(y => y.year === Number(year)) || null;
    }

    function getBudget(state, year, code) {
        const y = getYear(state, year);
        return y ? y.budgets.find(b => b.code === code) || null : null;
    }

    /**
     * Projde celý rozpočet do hloubky (pre-order) a pro každou kapitolu zavolá cb.
     * cb(chapter, info) kde info = { kind, depth, parent, root, siblings, index, number }; root = hlavní kapitola.
     */
    function walkChapters(budget, cb) {
        [KIND.EXPENSE, KIND.INCOME].forEach(kind => {
            const visit = (list, parent, root, depth, parentNumber) => {
                // podkapitola se čísluje podle místa mezi přímými položkami nadřazené kapitoly
                const at = parent ? slots(parent) : null;
                list.forEach((ch, index) => {
                    const number = depth === 1 ? String(index + 1) : parentNumber + "." + (at[index] + index + 1);
                    const r = root || ch;
                    cb(ch, { kind, depth, parent, root: r, siblings: list, index, number });
                    visit(ch.children, ch, r, depth + 1, number);
                });
            };
            visit(budget[kind], null, null, 1, "");
        });
    }

    /** Volitelné sloupce, které platí pro kapitolu (= sloupce její hlavní kapitoly). */
    function columnsOf(budget, chapterId) {
        const f = findChapter(budget, chapterId);
        return f ? f.root.columns || [] : [];
    }

    /** Najde kapitolu podle id. Vrací info z walkChapters doplněné o chapter, nebo null. */
    function findChapter(budget, chapterId) {
        let found = null;
        walkChapters(budget, (ch, info) => {
            if (!found && ch.id === chapterId) found = Object.assign({ chapter: ch }, info);
        });
        return found;
    }

    /** Najde položku podle id. Vrací { item, chapter, chapterInfo, index } nebo null. */
    function findItem(budget, itemId) {
        let found = null;
        walkChapters(budget, (ch, info) => {
            if (found) return;
            const index = ch.items.findIndex(it => it.id === itemId);
            if (index >= 0) found = { item: ch.items[index], chapter: ch, chapterInfo: info, index };
        });
        return found;
    }

    /** Číslo položky: číslo kapitoly + pořadí položky mezi přímými položkami a podkapitolami kapitoly. */
    function itemNumber(chapterInfo, chapter, index) {
        return chapterInfo.number + "." + (itemEntryIndex(chapter, index) + 1);
    }

    // ------------------------------------------------------------ společné pořadí položek a podkapitol
    // Podkapitola může stát kdekoli mezi přímými položkami nadřazené kapitoly. Místo si nese v údaji
    // at = kolik přímých položek nadřazené kapitoly je před ní (bez údaje = za všemi položkami, jako dřív).
    // Pole items a children zůstávají každé ve svém pořadí; společné pořadí = entries().

    /** Skutečná místa podkapitol (neklesající, v rozsahu 0..počet položek), v pořadí pole children. */
    function slots(chapter) {
        const n = chapter.items.length;
        let prev = 0;
        return chapter.children.map(c => {
            const a = typeof c.at === "number" && c.at >= 0 ? Math.min(Math.floor(c.at), n) : n;
            prev = Math.max(prev, a);
            return prev;
        });
    }

    /** Společné pořadí přímého obsahu kapitoly: [{ type: "item"|"chapter", item|chapter, index }]. */
    function entries(chapter) {
        const at = slots(chapter);
        const out = [];
        let c = 0;
        for (let i = 0; i <= chapter.items.length; i++) {
            while (c < at.length && at[c] <= i) { out.push({ type: "chapter", chapter: chapter.children[c], index: c }); c++; }
            if (i < chapter.items.length) out.push({ type: "item", item: chapter.items[i], index: i });
        }
        return out;
    }

    /** Nastaví obsah kapitoly podle společného pořadí (doplní podkapitolám údaj at). */
    function setEntries(chapter, list) {
        const items = [], children = [];
        list.forEach(e => {
            if (e.type === "item") items.push(e.item);
            else { e.chapter.at = items.length; children.push(e.chapter); }
        });
        chapter.items = items;
        chapter.children = children;
    }

    /** Pořadí položky (index v items) ve společném pořadí kapitoly. */
    function itemEntryIndex(chapter, index) {
        return index + slots(chapter).filter(a => a <= index).length;
    }

    /** Pořadí podkapitoly (index v children) ve společném pořadí nadřazené kapitoly. */
    function childEntryIndex(chapter, index) {
        return slots(chapter)[index] + index;
    }

    /** Přesune záznam (položku nebo podkapitolu) ve společném pořadí kapitoly z from na to (to = po vyjmutí). */
    function moveEntry(chapter, from, to) {
        const list = entries(chapter);
        const [e] = list.splice(from, 1);
        list.splice(Math.max(0, Math.min(to, list.length)), 0, e);
        setEntries(chapter, list);
    }

    /**
     * Kde je položka nebo podkapitola ve společném pořadí své kapitoly: { chapter, index, count } (count = počet
     * záznamů kapitoly), nebo null (neexistuje nebo jde o hlavní kapitolu).
     */
    function entryPos(budget, id) {
        const it = findItem(budget, id);
        if (it) return { chapter: it.chapter, index: itemEntryIndex(it.chapter, it.index), count: it.chapter.items.length + it.chapter.children.length };
        const f = findChapter(budget, id);
        if (!f || !f.parent) return null;
        return { chapter: f.parent, index: childEntryIndex(f.parent, f.index), count: f.parent.items.length + f.parent.children.length };
    }

    function isInSubtree(rootChapter, chapterId) {
        if (rootChapter.id === chapterId) return true;
        return rootChapter.children.some(c => isInSubtree(c, chapterId));
    }

    function countSubtree(chapter) {
        let chapters = 0, items = 0;
        const visit = ch => {
            chapters++;
            items += ch.items.length;
            ch.children.forEach(visit);
        };
        visit(chapter);
        return { chapters, items };
    }

    // ------------------------------------------------------------ součty

    /** Součet kapitoly: přímé položky + součty podkapitol (každá položka právě jednou). */
    function chapterTotals(chapter) {
        let allocated = 0, spent = 0;
        chapter.items.forEach(it => { allocated += it.allocated; spent += it.spent; });
        chapter.children.forEach(c => {
            const t = chapterTotals(c);
            allocated += t.allocated;
            spent += t.spent;
        });
        // součty na haléře (bez chyb plovoucí čárky typu 0,1 + 0,2)
        return { allocated: round2(allocated), spent: round2(spent), remaining: round2(allocated - spent) };
    }

    function kindTotals(budget, kind) {
        let allocated = 0, spent = 0;
        budget[kind].forEach(ch => {
            const t = chapterTotals(ch);
            allocated += t.allocated;
            spent += t.spent;
        });
        // součty na haléře (bez chyb plovoucí čárky typu 0,1 + 0,2)
        return { allocated: round2(allocated), spent: round2(spent), remaining: round2(allocated - spent) };
    }

    /**
     * Souhrn rozpočtu (odpovídá dashboardu původní tabulky):
     *  - income     = plánované příjmy (sloupec PŘIDĚLENO příjmových položek), received = skutečně přijato,
     *  - allocated  = naplánováno na výdaje, spent = čerpáno z výdajů,
     *  - unassigned = příjmy − naplánováno na výdaje („K rozdělení“),
     *  - remaining  = příjmy − čerpáno („Zbývá dočerpat“).
     */
    function budgetSummary(budget) {
        const exp = kindTotals(budget, KIND.EXPENSE);
        const inc = kindTotals(budget, KIND.INCOME);
        return {
            income: inc.allocated,
            received: inc.spent,
            allocated: exp.allocated,
            spent: exp.spent,
            remaining: round2(inc.allocated - exp.spent),
            unassigned: round2(inc.allocated - exp.allocated)
        };
    }

    // ------------------------------------------------------------ kontrola čerpání

    // ------------------------------------------------------------ konečné položky a vyrovnání alokace

    const FINAL_MESSAGE = "Položka je označena jako konečná – je jen pro čtení. Nejdřív zrušte označení.";
    /** Konečná (uzamčená) položka je jen pro čtení; jedinou povolenou změnou je vyrovnání alokace. */
    function isFinal(item) { return !!(item && item.final); }
    function checkNotFinal(item) { if (isFinal(item)) throw new Error(FINAL_MESSAGE); }

    /**
     * Rozdíl k vyrovnání (alokováno − vyčerpáno) u položky konečné nebo přečerpané, jinak 0.
     * Kladný = přebytek k převodu do jiné položky, záporný = chybí (ubere se jiné položce).
     */
    function settleDiff(kind, item) {
        if (!item) return 0;
        const diff = round2(item.allocated - item.spent);
        if (Math.abs(diff) < 0.005) return 0;
        return isFinal(item) || isOverspent(kind, item.allocated, item.spent) ? diff : 0;
    }

    /**
     * Položky, mezi které lze rozdíl převést: { item, number, free, take, ok, chapter, root, chapterName }.
     * Výdaje: kterákoli výdajová položka téhož rozpočtu (uživatel 2026-12-18); zdroje jen v rámci kapitoly.
     * Konečné položky a položky v zamčených kapitolách se nenabízejí. Při chybějící částce lze vzít jen
     * nevyčerpanou část (take), aby se druhá položka nepřečerpala; deficit se pak zmenší a zbytek lze vzít z další.
     * Práva k jiným kapitolám model nezná – filtruje je aplikace podle root.
     */
    function settleTargets(budget, itemId) {
        const f = findItem(budget, itemId);
        if (!f) return [];
        const diff = settleDiff(f.chapterInfo.kind, f.item);
        const out = [];
        walkChapters(budget, (ch, info) => {
            if (info.kind !== f.chapterInfo.kind) return;
            if (f.chapterInfo.kind !== KIND.EXPENSE && ch.id !== f.chapter.id) return;
            if (ch.id !== f.chapter.id && chapterLock(budget, ch.id)) return;
            ch.items.forEach((it, i) => {
                if (it.id === itemId || isFinal(it)) return;
                const free = round2(it.allocated - it.spent);
                const take = diff > 0 ? diff : round2(Math.max(0, Math.min(free, -diff)));
                out.push({ item: it, number: itemNumber(info, ch, i), free, take, ok: take > 0,
                    chapter: ch, root: info.root, chapterName: ch.name, same: ch.id === f.chapter.id });
            });
        });
        return out;
    }

    /**
     * Vyrovná alokaci položky na vyčerpáno a rozdíl převede na položku otherId: u výdajů z kterékoli
     * výdajové položky téhož rozpočtu, u zdrojů jen ze stejné kapitoly.
     */
    function settleItem(budget, itemId, otherId) {
        const f = findItem(budget, itemId);
        if (!f) throw new Error("Položka neexistuje.");
        checkChapterUnlocked(budget, f.chapter.id);
        const diff = settleDiff(f.chapterInfo.kind, f.item);
        if (!diff) throw new Error("Položku není potřeba vyrovnat.");
        const g = otherId !== itemId ? findItem(budget, otherId) : null;
        const fits = g && (g.chapter.id === f.chapter.id || (f.chapterInfo.kind === KIND.EXPENSE && g.chapterInfo.kind === KIND.EXPENSE));
        if (!fits) throw new Error("Alokaci lze převést jen mezi výdajovými položkami rozpočtu (u zdrojů jen v rámci kapitoly).");
        const o = g.item;
        if (isFinal(o)) throw new Error("Položka „" + o.name + "“ je konečná – její alokaci nelze měnit.");
        checkChapterUnlocked(budget, g.chapter.id);
        // chybějící částka: jen nevyčerpaná část druhé položky (deficit se zmenší, zbytek z další položky)
        const move = diff > 0 ? diff : -Math.min(-diff, round2(o.allocated - o.spent));
        if (diff < 0 && move >= 0) throw new Error("Položka „" + o.name + "“ nemá žádnou nevyčerpanou alokaci.");
        o.allocated = round2(o.allocated + move);
        f.item.allocated = round2(f.item.allocated - move);
    }

    function setItemFinal(budget, itemId, final) {
        const f = findItem(budget, itemId);
        if (!f) throw new Error("Položka neexistuje.");
        if (final) f.item.final = true; else delete f.item.final;
    }

    // ------------------------------------------------------------ zamčené kapitoly (migrace 046)

    /**
     * Zamčená kapitola zamyká vše pod sebou (položky i podkapitoly). Vlastní zámek položky zůstává samostatný,
     * po odemčení kapitoly má položka zase svůj stav.
     */
    function isChapterFinal(chapter) { return !!(chapter && chapter.final); }

    /** Mapa id kapitoly → nejbližší zamčená kapitola (ona sama nebo nadřazená); nezamčené kapitoly v mapě nejsou. */
    function chapterLocks(budget) {
        const map = new Map();
        walkChapters(budget, (ch, info) => {
            const up = info.parent ? map.get(info.parent.id) : null;
            const lock = isChapterFinal(ch) ? ch : up || null;
            if (lock) map.set(ch.id, lock);
        });
        return map;
    }

    /** Nejbližší zamčená kapitola nad kapitolou (včetně ní), nebo null. */
    function chapterLock(budget, chapterId) { return chapterLocks(budget).get(chapterId) || null; }

    /** Zamčená kapitola v podstromu kapitoly (ona sama nebo některá podkapitola), nebo null. */
    function subtreeLock(chapter) {
        if (isChapterFinal(chapter)) return chapter;
        for (const c of chapter.children) { const l = subtreeLock(c); if (l) return l; }
        return null;
    }

    function lockedMessage(lock) {
        return "Kapitola „" + (lock.name || "(bez názvu)") + "“ je uzamčená – je jen pro čtení. Nejdřív ji odemkněte.";
    }
    function checkChapterUnlocked(budget, chapterId) {
        const lock = chapterLock(budget, chapterId);
        if (lock) throw new Error(lockedMessage(lock));
    }

    /** Je položka jen pro čtení (vlastní zámek nebo zamčená kapitola nad ní)? */
    function isItemLocked(budget, itemId) {
        const f = findItem(budget, itemId);
        return !!f && (isFinal(f.item) || !!chapterLock(budget, f.chapter.id));
    }

    function setChapterFinal(budget, chapterId, final) {
        const f = findChapter(budget, chapterId);
        if (!f) throw new Error("Kapitola neexistuje.");
        if (final) f.chapter.final = true; else delete f.chapter.final;
    }

    /**
     * Skutečnost (čerpáno) smí přesáhnout plán – aplikace takovou položku jen zvýrazní (isOverspent).
     * Dříve to bylo zakázáno, od migrace 030 to nebrání ani databáze.
     */
    function isOverspent(kind, allocated, spent) {
        return kind === KIND.EXPENSE && (Number(spent) || 0) > (Number(allocated) || 0) + 1e-9;
    }

    const AMOUNT_FORMAT = new Intl.NumberFormat("cs-CZ", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    /** Částka v Kč vždy s haléři: "1 234,50 Kč". */
    function formatAmount(n) {
        return AMOUNT_FORMAT.format(Number(n) || 0) + "\u00a0Kč"; // nezalomitelná mezera
    }


    /**
     * Naplánované výdaje rozpočtu nesmí být vyšší než plánované příjmy. dExp/dInc = změna součtů,
     * kterou operace způsobí. Odmítne se jen změna, která stav zhorší, takže rozpočet, který pravidlo
     * porušuje (např. starší data), jde postupně opravit.
     */
    function checkPlan(budget, dExp, dInc) {
        if (!(dExp - dInc > 1e-9)) return;
        const exp = kindTotals(budget, KIND.EXPENSE).allocated + dExp;
        const inc = kindTotals(budget, KIND.INCOME).allocated + dInc;
        if (exp > inc + 1e-9) {
            throw new Error("Naplánované výdaje (" + formatAmount(exp) + ") by byly vyšší než zdroje (" + formatAmount(inc)
                + "). Nejdřív navyšte zdroje nebo snižte jiné výdaje.");
        }
    }

    /** Změna součtů (výdaje, příjmy), když se částka amount přesune z druhu fromKind do toKind (null = zmizí / přibude). */
    function planDelta(fromKind, toKind, amount) {
        const d = { exp: 0, inc: 0 };
        if (fromKind === KIND.EXPENSE) d.exp -= amount; else if (fromKind === KIND.INCOME) d.inc -= amount;
        if (toKind === KIND.EXPENSE) d.exp += amount; else if (toKind === KIND.INCOME) d.inc += amount;
        return d;
    }

    function checkPlanMove(budget, fromKind, toKind, amount) {
        const d = planDelta(fromKind, toKind, amount);
        checkPlan(budget, d.exp, d.inc);
    }

    // ------------------------------------------------------------ zdroje financování (příjmové položky)

    /** Zdroje financování rozpočtu = příjmové položky v pořadí rozpočtu: [{ id, number, name, item }]. */
    function sourceList(budget) {
        const out = [];
        walkChapters(budget, (ch, info) => {
            if (info.kind !== KIND.INCOME) return;
            ch.items.forEach((it, i) => out.push({ id: it.id, number: itemNumber(info, ch, i), name: it.name, item: it }));
        });
        return out;
    }

    /** Kolik se ze kterého zdroje čerpá ve výdajích: { idZdroje: součet }. */
    function sourceUsage(budget) {
        const usage = {};
        walkChapters(budget, (ch, info) => {
            if (info.kind !== KIND.EXPENSE) return;
            ch.items.forEach(it => Object.keys(it.sources || {}).forEach(k => { usage[k] = round2((usage[k] || 0) + it.sources[k]); }));
        });
        return usage;
    }

    /** Výdajové položky, které čerpají z některého ze zdrojů ids (Set). */
    function itemsUsingSources(budget, ids) {
        const out = [];
        walkChapters(budget, (ch, info) => {
            if (info.kind !== KIND.EXPENSE) return;
            ch.items.forEach(it => { if (Object.keys(it.sources || {}).some(k => ids.has(k))) out.push(it); });
        });
        return out;
    }

    /** Čerpáno příjmových položek = součet čerpání výdajů z daného zdroje (ručně se nezadává). */
    function syncSourceSpent(budget) {
        const usage = sourceUsage(budget);
        sourceList(budget).forEach(s => { s.item.spent = usage[s.id] || 0; });
    }

    /**
     * Součet čerpání ze zdroje nesmí přesáhnout jeho přiděleno. Kontroluje změnu položky item (druh kind)
     * na hodnoty next: u výdaje navýšené čerpání ze zdrojů, u příjmu snížené přiděleno. Odmítne se jen zhoršení.
     */
    function checkSourceLimits(budget, item, kind, next) {
        const usage = sourceUsage(budget);
        if (kind === KIND.EXPENSE && next.sources) {
            const old = (item && item.sources) || {};
            sourceList(budget).forEach(s => {
                const add = (next.sources[s.id] || 0) - (old[s.id] || 0);
                const total = round2((usage[s.id] || 0) + add);
                if (add > 1e-9 && total > s.item.allocated + 1e-9) {
                    throw new Error("Čerpání ze zdroje „" + (s.name || s.number) + "“ by bylo " + formatAmount(total)
                        + ", víc než alokováno (" + formatAmount(s.item.allocated) + ").");
                }
            });
        }
        if (kind === KIND.INCOME && item && next.allocated < item.allocated - 1e-9 && (usage[item.id] || 0) > next.allocated + 1e-9) {
            throw new Error("Alokováno nesmí být nižší než čerpání výdajů z tohoto zdroje (" + formatAmount(usage[item.id]) + ").");
        }
    }

    /** Ověří, že zdroje jsou příjmové položky rozpočtu. */
    function checkSources(budget, sources) {
        const ids = new Set(sourceList(budget).map(s => s.id));
        Object.keys(sources).forEach(k => {
            if (!ids.has(k)) throw new Error("Zdroj financování už v rozpočtu neexistuje. Zavřete okno a zkuste to znovu.");
        });
    }

    /** Smazání nebo přesun příjmových položek, ze kterých se čerpá, není povolen. */
    function checkSourcesUnused(budget, items, action) {
        const ids = new Set(items.map(it => it.id));
        const users = itemsUsingSources(budget, ids);
        if (users.length) {
            throw new Error("Z " + (ids.size === 1 ? "tohoto zdroje" : "těchto zdrojů") + " se čerpá u " + users.length
                + (users.length === 1 ? " výdajové položky" : " výdajových položek") + " (např. „" + (users[0].name || "bez názvu")
                + "“). Nejdřív u nich čerpání z tohoto zdroje odeberte, pak jde " + action + ".");
        }
    }

    function subtreeItems(chapter) {
        const out = [];
        forEachItem(chapter, it => out.push(it));
        return out;
    }

    /** Výdajové položky s čerpáním po zdrojích nelze přesunout do příjmů. */
    function checkNoOwnSources(items, action) {
        const it = items.find(x => sourcesSum(x) > 0);
        if (it) throw new Error("Položka „" + (it.name || "bez názvu") + "“ má čerpání po zdrojích; nejdřív ho odeberte, pak jde " + action + ".");
    }

    // ------------------------------------------------------------ volitelné sloupce (u hlavních kapitol)

    /** Najde sloupec: { column, root, index } nebo null. */
    function findColumn(budget, columnId) {
        let found = null;
        [KIND.EXPENSE, KIND.INCOME].forEach(kind => budget[kind].forEach(root => {
            const index = (root.columns || []).findIndex(c => c.id === columnId);
            if (!found && index >= 0) found = { column: root.columns[index], root, index };
        }));
        return found;
    }

    function normalizeColumnData(data) {
        const name = String((data && data.name) || "").trim();
        if (!name) throw new Error("Zadejte název sloupce.");
        if (name.length > 40) throw new Error("Název sloupce může mít nejvýš 40 znaků.");
        return { name, type: columnType(data.type), width: columnWidth(data.width, true) };
    }

    function rootOf(budget, chapterId) {
        const f = findChapter(budget, chapterId);
        if (!f) throw new Error("Kapitola neexistuje.");
        f.root.columns = f.root.columns || [];
        return f.root;
    }

    /** Přidá sloupec hlavní kapitole, do které patří chapterId (na pozici index, jinak na konec). */
    function addColumn(budget, chapterId, data, index) {
        const d = normalizeColumnData(data);
        const root = rootOf(budget, chapterId);
        if (root.columns.some(c => c.name.toLowerCase() === d.name.toLowerCase())) throw new Error("Sloupec „" + d.name + "“ už v kapitole existuje.");
        const col = { id: uid(), name: d.name, type: d.type };
        if (d.width) col.width = d.width;
        if (typeof index === "number" && index >= 0 && index <= root.columns.length) root.columns.splice(index, 0, col);
        else root.columns.push(col);
        return col;
    }

    function updateColumn(budget, columnId, data) {
        const f = findColumn(budget, columnId);
        if (!f) throw new Error("Sloupec neexistuje.");
        const d = normalizeColumnData(Object.assign({ type: f.column.type, width: f.column.width }, data));
        if (f.root.columns.some(c => c.id !== columnId && c.name.toLowerCase() === d.name.toLowerCase())) throw new Error("Sloupec „" + d.name + "“ už v kapitole existuje.");
        f.column.name = d.name;
        f.column.type = d.type;
        if (d.width) f.column.width = d.width; else delete f.column.width;
        return f.column;
    }

    /** Smaže sloupec i jeho hodnoty u položek kapitoly. */
    function deleteColumn(budget, columnId) {
        const f = findColumn(budget, columnId);
        if (!f) throw new Error("Sloupec neexistuje.");
        f.root.columns.splice(f.index, 1);
        forEachItem(f.root, it => { delete it.extra[columnId]; });
    }

    /** Přesune sloupec na pozici index mezi volitelnými sloupci své kapitoly. */
    function moveColumn(budget, columnId, index) {
        const f = findColumn(budget, columnId);
        if (!f) throw new Error("Sloupec neexistuje.");
        f.root.columns.splice(f.index, 1);
        index = Math.max(0, Math.min(Number(index) || 0, f.root.columns.length));
        f.root.columns.splice(index, 0, f.column);
    }

    function shiftColumn(budget, columnId, delta) {
        const f = findColumn(budget, columnId);
        if (!f) throw new Error("Sloupec neexistuje.");
        return shiftInList(f.root.columns, f.index, delta);
    }

    /** Pořadí tří pevných sloupců částek v hlavní kapitole (permutace allocated, spent, remaining). */
    function setAmountOrder(budget, chapterId, order) {
        if (!isAmountOrder(order)) throw new Error("Neplatné pořadí sloupců.");
        rootOf(budget, chapterId); // kontrola existence
        roots(budget).forEach(r => { r.amountOrder = order.slice(); });
    }

    /** Společné pořadí částek rozpočtu (podle první hlavní kapitoly). */
    function amountOrderOf(budget) {
        const r = roots(budget).find(x => isAmountOrder(x.amountOrder));
        return r ? r.amountOrder.slice() : AMOUNT_COLUMNS.slice();
    }

    function roots(budget) {
        return (budget[KIND.EXPENSE] || []).concat(budget[KIND.INCOME] || []);
    }

    function isAmountOrder(order) {
        return Array.isArray(order) && order.length === 3 && AMOUNT_COLUMNS.every(k => order.indexOf(k) >= 0);
    }

    function forEachItem(chapter, fn) {
        chapter.items.forEach(fn);
        chapter.children.forEach(c => forEachItem(c, fn));
    }

    /** Hodnoty položek převede ze sloupců fromCols na sloupce toCols se stejným názvem; ostatní zahodí. */
    function remapExtra(chapterOrItems, fromCols, toCols) {
        const byName = {};
        (toCols || []).forEach(c => { byName[c.name.toLowerCase()] = c.id; });
        const map = {};
        (fromCols || []).forEach(c => { if (byName[c.name.toLowerCase()]) map[c.id] = byName[c.name.toLowerCase()]; });
        const fix = it => {
            const next = {};
            Object.keys(it.extra || {}).forEach(k => { if (map[k]) next[map[k]] = it.extra[k]; });
            it.extra = next;
        };
        if (Array.isArray(chapterOrItems)) chapterOrItems.forEach(fix); else forEachItem(chapterOrItems, fix);
    }

    /** Součet číselného sloupce (i měny) za kapitolu (včetně podkapitol). */
    function chapterColumnSum(chapter, columnId) {
        let sum = 0;
        chapter.items.forEach(it => { const n = toNumber(it.extra[columnId]); if (!isNaN(n)) sum += n; });
        chapter.children.forEach(c => { sum += chapterColumnSum(c, columnId); });
        return sum;
    }

    // ------------------------------------------------------------ operace

    function addYear(state, year, copyFrom, options) {
        year = Number(year);
        if (!Number.isInteger(year) || year < 1900 || year > 2999) throw new Error("Neplatný rok.");
        if (getYear(state, year)) throw new Error("Rok " + year + " už existuje.");
        const entry = { year, budgets: [] };
        if (copyFrom !== undefined && copyFrom !== null && copyFrom !== "") {
            const src = getYear(state, copyFrom);
            if (!src) throw new Error("Zdrojový rok neexistuje.");
            // options.codes = kódy rozpočtů ke zkopírování (chybí = všechny); options.structure === false = jen prázdné rozpočty
            const codes = options && Array.isArray(options.codes) ? new Set(options.codes) : null;
            const structure = !(options && options.structure === false);
            entry.budgets = src.budgets.filter(b => !codes || codes.has(b.code))
                .map(b => structure ? copyBudgetStructure(b, options) : createBudget(b.code, b.name));
        }
        state.years.push(entry);
        state.years.sort((a, b) => a.year - b.year);
        return entry;
    }

    /** Zkopíruje rozpočet s novými id; volitelně vynuluje částky (keepAmounts=false). */
    function copyBudgetStructure(budget, options) {
        const keepAmounts = !!(options && options.keepAmounts);
        const copy = deepClone(budget);
        const ids = {};
        walkChapters(copy, ch => {
            ch.id = uid();
            delete ch.final; // kopie začíná odemčená
            ch.items.forEach(it => {
                const id = uid();
                ids[it.id] = id;
                it.id = id;
                delete it.final; // kopie začíná odemčená
                if (!keepAmounts) { it.spent = 0; it.sources = {}; }
                if (!keepAmounts && options && options.resetAllocated) { it.allocated = 0; }
            });
        });
        // čerpání po zdrojích odkazuje na nová id příjmových položek
        walkChapters(copy, ch => ch.items.forEach(it => {
            const next = {};
            Object.keys(it.sources || {}).forEach(k => { if (ids[k]) next[ids[k]] = it.sources[k]; });
            it.sources = next;
        }));
        syncSourceSpent(copy);
        return copy;
    }

    function deleteYear(state, year) {
        const i = state.years.findIndex(y => y.year === Number(year));
        if (i < 0) throw new Error("Rok neexistuje.");
        if (state.years[i].locked) throw new Error("Rok " + year + " je uzavřený. Nejdřív ho odemkněte.");
        state.years.splice(i, 1);
    }

    function renameYear(state, year, newYear) {
        const y = getYear(state, year);
        if (!y) throw new Error("Rok neexistuje.");
        if (y.locked) throw new Error("Rok " + y.year + " je uzavřený. Nejdřív ho odemkněte.");
        newYear = Number(newYear);
        if (!Number.isInteger(newYear) || newYear < 1900 || newYear > 2999) throw new Error("Neplatný rok.");
        if (newYear === y.year) return y;
        if (getYear(state, newYear)) throw new Error("Rok " + newYear + " už existuje.");
        y.year = newYear;
        state.years.sort((a, b) => a.year - b.year);
        return y;
    }

    /** Uzavřený rok je jen ke čtení (v databázi to hlídají triggery, migrace 020). */
    function setYearLocked(state, year, locked) {
        const y = getYear(state, year);
        if (!y) throw new Error("Rok neexistuje.");
        if (locked) y.locked = true; else delete y.locked;
        return y;
    }
    function isYearLocked(state, year) { const y = getYear(state, year); return !!(y && y.locked); }
    /** Patří rozpočet (objekt ze stavu) do uzavřeného roku? */
    function isBudgetLocked(state, budget) {
        if (budget && budget.asOf) return true; // stav k datu (budgetAsOf) je vždy jen pro čtení
        return !!budget && state.years.some(y => y.locked && y.budgets.indexOf(budget) >= 0);
    }
    /** Stejná práva ke čtení (skryté sloupce, náhled čerpání), ale nic nelze měnit. */
    function readOnlyRights(rights) {
        return Object.freeze(Object.assign({}, rights, {
            allocated: false, spent: false, extra: false, note: false, structure: false, columns: false, finalize: false,
            spending: rights.spending === "edit" ? "view" : rights.spending
        }));
    }

    function normalizeCode(code) {
        return String(code || "").trim().toUpperCase();
    }

    /**
     * Nový skrytý kód rozpočtu (uživatel vidí jen název). Kód spojuje rozpočet napříč roky (práva rolí,
     * skryté sloupce, kopie roku), proto nesmí kolidovat s žádným rozpočtem v žádném roce.
     */
    function newBudgetCode(state) {
        const taken = new Set();
        (state && state.years || []).forEach(y => (y.budgets || []).forEach(b => taken.add(b.code)));
        for (;;) {
            let code = "R";
            while (code.length < 11) code += Math.floor(Math.random() * 16).toString(16).toUpperCase();
            if (!taken.has(code)) return code;
        }
    }

    /** code prázdný = vygeneruje se skrytý kód (newBudgetCode). */
    function addBudget(state, year, code, name) {
        const y = getYear(state, year);
        if (!y) throw new Error("Rok neexistuje.");
        code = normalizeCode(code) ? checkBudgetCode(code) : newBudgetCode(state);
        if (y.budgets.some(b => b.code === code)) throw new Error("Rozpočet " + code + " už v roce " + y.year + " existuje.");
        const b = createBudget(code, String(name || "").trim() || code);
        y.budgets.push(b);
        return b;
    }

    /** Přesune rozpočet (záložku) v rámci roku na pozici index. */
    function moveBudget(state, year, code, index) {
        const y = getYear(state, year);
        if (!y) throw new Error("Rok neexistuje.");
        const i = y.budgets.findIndex(b => b.code === code);
        if (i < 0) throw new Error("Rozpočet neexistuje.");
        const [b] = y.budgets.splice(i, 1);
        index = Math.max(0, Math.min(Number(index) || 0, y.budgets.length));
        y.budgets.splice(index, 0, b);
    }

    function checkBudgetCode(code) {
        code = normalizeCode(code);
        if (!/^[A-Z0-9_]{1,20}$/.test(code)) throw new Error("Kód rozpočtu smí obsahovat jen písmena A–Z, číslice a podtržítko (max. 20 znaků).");
        return code;
    }

    /** Přejmenuje rozpočet; newCode (volitelně) změní i kód. Vrací (případně nový) kód. */
    function renameBudget(state, year, code, name, newCode) {
        const y = getYear(state, year);
        const b = getBudget(state, year, code);
        if (!b) throw new Error("Rozpočet neexistuje.");
        let next = b.code;
        if (newCode !== undefined && newCode !== null && normalizeCode(newCode) !== b.code) {
            next = checkBudgetCode(newCode);
            if (y.budgets.some(x => x.code === next)) throw new Error("Rozpočet " + next + " už v roce " + y.year + " existuje.");
        }
        b.code = next;
        b.name = String(name || "").trim() || b.code;
        return next;
    }

    /**
     * Zkopíruje rozpočet (kapitoly, podkapitoly, položky, vlastní sloupce) pod novým kódem do roku targetYear
     * (stejného nebo jiného; newCode prázdný = kód se určí sám). amounts: "all" = zachovat naplánováno i vyčerpáno, "allocated" (výchozí) = vynulovat
     * vyčerpáno, "none" = vynulovat všechny částky. Kopie se zařadí hned za zdroj (v jiném roce na konec).
     */
    function duplicateBudget(state, year, code, targetYear, newCode, newName, amounts) {
        const src = getBudget(state, year, code);
        if (!src) throw new Error("Rozpočet neexistuje.");
        const ty = getYear(state, targetYear);
        if (!ty) throw new Error("Cílový rok neexistuje.");
        const generated = !normalizeCode(newCode);
        if (generated) {
            // bez kódu: do jiného roku, kde rozpočet ještě není, pokračuje stejný rozpočet (stejný kód), jinak nový kód
            newCode = ty.year !== Number(year) && !ty.budgets.some(b => b.code === src.code) ? src.code : newBudgetCode(state);
        }
        newCode = checkBudgetCode(newCode);
        if (ty.budgets.some(b => b.code === newCode)) throw new Error("Rozpočet " + newCode + " už v roce " + ty.year + " existuje.");
        const copy = copyBudgetStructure(src, amounts === "all" ? { keepAmounts: true } : { resetAllocated: amounts === "none" });
        delete copy.id;
        copy.code = newCode;
        copy.name = String(newName || "").trim() || (generated ? src.name : newCode);
        const i = ty.year === Number(year) ? ty.budgets.indexOf(src) + 1 : ty.budgets.length;
        ty.budgets.splice(i, 0, copy);
        return copy;
    }

    function deleteBudget(state, year, code) {
        const y = getYear(state, year);
        if (!y) throw new Error("Rok neexistuje.");
        const i = y.budgets.findIndex(b => b.code === code);
        if (i < 0) throw new Error("Rozpočet neexistuje.");
        y.budgets.splice(i, 1);
    }

    /**
     * Přidá kapitolu. parentId = null → kořenová kapitola daného druhu (kind),
     * jinak podkapitola (druh se dědí po kořeni).
     */
    function addChapter(budget, kind, parentId, data) {
        const ch = createChapter(data);
        if (parentId) {
            const p = findChapter(budget, parentId);
            if (!p) throw new Error("Nadřazená kapitola neexistuje.");
            checkChapterUnlocked(budget, parentId);
            ch.at = p.chapter.items.length; // na konec kapitoly (za položky i podkapitoly)
            p.chapter.children.push(ch);
        } else {
            if (kind !== KIND.EXPENSE && kind !== KIND.INCOME) throw new Error("Neznámý druh kapitoly.");
            ch.amountOrder = amountOrderOf(budget);
            budget[kind].push(ch);
        }
        return ch;
    }

    function updateChapter(budget, chapterId, data) {
        const f = findChapter(budget, chapterId);
        if (!f) throw new Error("Kapitola neexistuje.");
        if (data.name !== undefined && String(data.name) !== f.chapter.name) checkChapterUnlocked(budget, chapterId);
        if (data.name !== undefined) f.chapter.name = String(data.name);
        if (data.hue !== undefined) {
            const hue = normalizeHue(data.hue);
            if (hue !== (f.chapter.hue === undefined ? null : f.chapter.hue)) checkChapterUnlocked(budget, chapterId);
            if (hue === null) delete f.chapter.hue;
            else f.chapter.hue = hue;
        }
        return f.chapter;
    }

    /** Smaže kapitolu včetně celého podstromu (Q3). Poslední kořenovou kapitolu daného druhu nelze smazat. */
    function deleteChapter(budget, chapterId) {
        const f = findChapter(budget, chapterId);
        if (!f) throw new Error("Kapitola neexistuje.");
        if (f.depth === 1 && f.siblings.length === 1) {
            throw new Error("Nelze smazat poslední " + (f.kind === KIND.INCOME ? "kapitolu zdrojů" : "výdajovou kapitolu") + ".");
        }
        const lock = chapterLock(budget, chapterId) || subtreeLock(f.chapter);
        if (lock) throw new Error(lockedMessage(lock));
        const items = subtreeItems(f.chapter);
        if (f.kind === KIND.INCOME) checkSourcesUnused(budget, items, "kapitolu smazat");
        checkPlanMove(budget, f.kind, null, chapterTotals(f.chapter).allocated);
        f.siblings.splice(f.index, 1);
        syncSourceSpent(budget);
    }

    function addItem(budget, chapterId, data, position) {
        const f = findChapter(budget, chapterId);
        if (!f) throw new Error("Kapitola neexistuje.");
        checkChapterUnlocked(budget, chapterId);
        const it = createItem(data);
        if (isNaN(it.allocated) || isNaN(it.spent)) throw new Error("Neplatná částka.");
        if (f.kind !== KIND.EXPENSE) it.sources = {};
        checkSources(budget, it.sources);
        if (sourcesSum(it) > it.spent + 1e-9) throw new Error("Vyčerpáno nesmí být menší než součet čerpání ze zdrojů.");
        checkSourceLimits(budget, null, f.kind, it);
        checkPlanMove(budget, null, f.kind, it.allocated);
        insertItem(f.chapter, it, position);
        syncSourceSpent(budget);
        return it;
    }

    function updateItem(budget, itemId, data) {
        const f = findItem(budget, itemId);
        if (!f) throw new Error("Položka neexistuje.");
        checkChapterUnlocked(budget, f.chapter.id);
        checkNotFinal(f.item);
        const next = Object.assign({}, f.item);
        ["name", "note"].forEach(k => {
            if (data[k] !== undefined) next[k] = String(data[k]);
        });
        ["allocated", "spent"].forEach(k => {
            if (data[k] !== undefined) {
                const n = toAmount(data[k]);
                if (isNaN(n)) throw new Error("Neplatná částka.");
                next[k] = n;
            }
        });
        if (data.extra !== undefined) next.extra = cleanExtra(data.extra);
        if (data.sources !== undefined && f.chapterInfo.kind === KIND.EXPENSE) {
            next.sources = cleanSources(data.sources);
            checkSources(budget, next.sources);
            // bez zadaného celku zůstane část „bez určení zdroje“ stejná
            if (data.spent === undefined) next.spent = round2(f.item.spent - sourcesSum(f.item) + sourcesSum(next));
            if (sourcesSum(next) > next.spent + 1e-9) throw new Error("Vyčerpáno nesmí být menší než součet čerpání ze zdrojů.");
        }
        if (next.allocated < f.item.allocated - 1e-9 && isOverspent(f.chapterInfo.kind, f.item.allocated, f.item.spent)) {
            throw new Error("Položka je přečerpaná – její alokaci lze jen zvýšit, ne snížit.");
        }
        checkSourceLimits(budget, f.item, f.chapterInfo.kind, data.sources !== undefined ? next : { allocated: next.allocated });
        checkPlanMove(budget, null, f.chapterInfo.kind, next.allocated - f.item.allocated);
        Object.assign(f.item, next);
        syncSourceSpent(budget);
        return f.item;
    }

    function deleteItem(budget, itemId) {
        const f = findItem(budget, itemId);
        if (!f) throw new Error("Položka neexistuje.");
        checkChapterUnlocked(budget, f.chapter.id);
        checkNotFinal(f.item);
        if (f.chapterInfo.kind === KIND.INCOME) checkSourcesUnused(budget, [f.item], "položku smazat");
        checkPlanMove(budget, f.chapterInfo.kind, null, f.item.allocated);
        removeItem(f.chapter, f.index);
        syncSourceSpent(budget);
    }

    /**
     * Vloží položku do kapitoly. position = pořadí mezi položkami (nová je hned za položkou position − 1,
     * tedy před podkapitolami, které za ní stojí); bez něj za poslední položku.
     */
    function insertItem(chapter, item, position, mixed) {
        const list = entries(chapter);
        const n = chapter.items.length;
        let k;
        if (typeof mixed === "number") k = Math.max(0, Math.min(Math.floor(mixed), list.length));
        else {
            const p = typeof position === "number" && position >= 0 && position <= n ? position : n;
            k = p === 0 ? 0 : itemEntryIndex(chapter, p - 1) + 1;
        }
        list.splice(k, 0, { type: "item", item });
        setEntries(chapter, list);
    }

    /** Vyjme položku z kapitoly (podkapitoly zůstanou na svých místech mezi ostatními položkami). */
    function removeItem(chapter, index) {
        const list = entries(chapter);
        list.splice(itemEntryIndex(chapter, index), 1);
        setEntries(chapter, list);
    }

    /** Posune položku o delta (−1 nahoru, +1 dolů) v rámci kapitoly – o jedno místo mezi položkami a podkapitolami. */
    function shiftItem(budget, itemId, delta) {
        const f = findItem(budget, itemId);
        if (!f) throw new Error("Položka neexistuje.");
        const from = itemEntryIndex(f.chapter, f.index);
        const to = from + delta;
        if (to < 0 || to >= f.chapter.items.length + f.chapter.children.length) return false;
        moveEntry(f.chapter, from, to);
        return true;
    }

    /** Posune kapitolu o delta: hlavní mezi hlavními, podkapitolu o jedno místo mezi položkami a podkapitolami. */
    function shiftChapter(budget, chapterId, delta) {
        const f = findChapter(budget, chapterId);
        if (!f) throw new Error("Kapitola neexistuje.");
        if (!f.parent) return shiftInList(f.siblings, f.index, delta);
        const from = childEntryIndex(f.parent, f.index);
        const to = from + delta;
        if (to < 0 || to >= f.parent.items.length + f.parent.children.length) return false;
        moveEntry(f.parent, from, to);
        return true;
    }

    function shiftInList(list, index, delta) {
        const target = index + delta;
        if (target < 0 || target >= list.length) return false;
        const [x] = list.splice(index, 1);
        list.splice(target, 0, x);
        return true;
    }

    /** Mají dvě sady volitelných sloupců stejné sloupce? (název bez ohledu na velikost písmen a typ; na pořadí nezáleží) */
    function sameColumns(a, b) {
        const key = cols => (cols || []).map(c => String(c.name || "").trim().toLowerCase() + "\u0000" + (c.type || "text")).sort().join("\u0001");
        return key(a) === key(b);
    }

    /**
     * Sloupce položky, jejichž hodnoty by se přesunem do cílové kapitoly ztratily (cíl má jiné sloupce):
     * jen sloupce s vyplněnou hodnotou. Prázdné pole = přesun nic neztratí.
     */
    function moveItemLostColumns(budget, itemId, targetChapterId) {
        const f = findItem(budget, itemId);
        const t = findChapter(budget, targetChapterId);
        if (!f || !t || t.root === f.chapterInfo.root) return [];
        const from = f.chapterInfo.root.columns || [];
        if (sameColumns(from, t.root.columns)) return [];
        return from.filter(c => String((f.item.extra || {})[c.id] || "").trim() !== "");
    }

    /**
     * Přesune položku do jiné kapitoly (za poslední položku, nebo na zadanou pozici). Jiná hlavní kapitola se stejnými
     * sloupci hodnoty zachová, s jinými sloupci dostane položka sloupce cíle s prázdnými hodnotami.
     * position = pořadí mezi položkami cíle; mixed = pořadí mezi položkami i podkapitolami cíle (po vyjmutí, má přednost).
     */
    function moveItem(budget, itemId, targetChapterId, position, mixed) {
        const f = findItem(budget, itemId);
        if (!f) throw new Error("Položka neexistuje.");
        const t = findChapter(budget, targetChapterId);
        if (!t) throw new Error("Cílová kapitola neexistuje.");
        if (t.chapter !== f.chapter) {
            checkChapterUnlocked(budget, f.chapter.id);
            checkChapterUnlocked(budget, t.chapter.id);
        }
        if (t.kind !== f.chapterInfo.kind) {
            if (f.chapterInfo.kind === KIND.INCOME) checkSourcesUnused(budget, [f.item], "položku přesunout do výdajů");
            else checkNoOwnSources([f.item], "ji přesunout do zdrojů");
            checkPlanMove(budget, f.chapterInfo.kind, t.kind, f.item.allocated);
        }
        if (t.root !== f.chapterInfo.root) {
            // stejné sloupce → hodnoty zachovat (podle názvu); jiné sloupce → sloupce cíle s prázdnými hodnotami
            if (sameColumns(f.chapterInfo.root.columns, t.root.columns)) remapExtra([f.item], f.chapterInfo.root.columns, t.root.columns);
            else f.item.extra = {};
        }
        removeItem(f.chapter, f.index);
        insertItem(t.chapter, f.item, position, mixed);
        syncSourceSpent(budget);
    }

    /** Hlavní kapitola, pod kterou by kapitola po přesunu na cíl patřila (null = sama se stane hlavní). */
    function chapterMoveDestRoot(budget, target) {
        const parentId = target && target.parentId ? target.parentId : null;
        if (!parentId) return null;
        const p = findChapter(budget, parentId);
        return p ? p.root : null;
    }

    /**
     * Sloupce, jejichž hodnoty by se přesunem kapitoly (celého podstromu) ztratily: cílová hlavní kapitola
     * má jiné sloupce. Jen sloupce, které má aspoň jedna položka podstromu vyplněné. Prázdné pole = nic se neztratí.
     */
    function moveChapterLostColumns(budget, chapterId, target) {
        const f = findChapter(budget, chapterId);
        if (!f) return [];
        const destRoot = chapterMoveDestRoot(budget, target);
        if (!destRoot || destRoot === f.root) return []; // stane se hlavní (kopie sloupců) nebo zůstává pod stejnou
        const from = f.root.columns || [];
        if (sameColumns(from, destRoot.columns)) return [];
        const items = subtreeItems(f.chapter);
        return from.filter(c => items.some(it => String((it.extra || {})[c.id] || "").trim() !== ""));
    }

    /**
     * Přesune kapitolu (celý podstrom). target = { parentId } (null = kořen), volitelně { kind } pro kořen
     * a { index } = pořadí mezi sourozenci v cíli (po vyjmutí kapitoly; bez něj na konec), u podkapitoly případně
     * { mixed } = pořadí mezi položkami i podkapitolami cílové kapitoly (po vyjmutí; má přednost před index).
     * Přesun do vlastního podstromu je zakázán (Q4). Přesun může změnit úroveň.
     * Hodnoty sloupců: cílová hlavní kapitola se stejnými sloupci je zachová, s jinými se vyprázdní (jako u položky).
     */
    function moveChapter(budget, chapterId, target) {
        const f = findChapter(budget, chapterId);
        if (!f) throw new Error("Kapitola neexistuje.");
        const parentId = target && target.parentId ? target.parentId : null;
        if (parentId !== (f.parent ? f.parent.id : null)) {
            // z kapitoly zamčené nadřazenou kapitolou nic nevyjmeme, do zamčené nic nepřesuneme
            const lock = chapterLock(budget, chapterId);
            if (lock && lock !== f.chapter) throw new Error(lockedMessage(lock));
            if (parentId) checkChapterUnlocked(budget, parentId);
            if (subtreeLock(f.chapter) && moveChapterLostColumns(budget, chapterId, target).length) {
                throw new Error("Zamčenou kapitolu nelze přesunout pod kapitolu s jinými sloupci – ztratily by se hodnoty jejích položek.");
            }
        }
        let destList, destKind, destRoot = null, destParent = null;
        if (parentId) {
            if (isInSubtree(f.chapter, parentId)) throw new Error("Kapitolu nelze přesunout do jejího vlastního podstromu.");
            const p = findChapter(budget, parentId);
            if (!p) throw new Error("Cílová kapitola neexistuje.");
            destList = p.chapter.children;
            destParent = p.chapter;
            destKind = p.kind;
            destRoot = p.root;
        } else {
            const kind = (target && target.kind) || f.kind;
            if (kind !== KIND.EXPENSE && kind !== KIND.INCOME) throw new Error("Neznámý druh kapitoly.");
            destList = budget[kind];
            destKind = kind;
        }
        if (f.depth === 1 && f.siblings.length === 1 && destList !== f.siblings) {
            throw new Error("Nelze přesunout poslední " + (f.kind === KIND.INCOME ? "kořenovou kapitolu zdrojů" : "výdajovou kořenovou kapitolu") + ".");
        }
        if (destKind !== f.kind) {
            if (f.kind === KIND.INCOME) checkSourcesUnused(budget, subtreeItems(f.chapter), "kapitolu přesunout do výdajů");
            else checkNoOwnSources(subtreeItems(f.chapter), "kapitolu přesunout do zdrojů");
            checkPlanMove(budget, f.kind, destKind, chapterTotals(f.chapter).allocated);
        }
        if (f.parent) {
            const src = entries(f.parent);
            src.splice(childEntryIndex(f.parent, f.index), 1);
            setEntries(f.parent, src);
        } else {
            f.siblings.splice(f.index, 1);
        }
        const index = target && typeof target.index === "number" ? target.index : -1;
        if (destParent) {
            const list = entries(destParent);
            let k = list.length;
            if (target && typeof target.mixed === "number") k = Math.max(0, Math.min(Math.floor(target.mixed), list.length));
            else if (index >= 0 && index < destParent.children.length) k = childEntryIndex(destParent, index);
            list.splice(k, 0, { type: "chapter", chapter: f.chapter });
            setEntries(destParent, list);
        } else {
            delete f.chapter.at;
            if (index >= 0 && index <= destList.length) destList.splice(index, 0, f.chapter);
            else destList.push(f.chapter);
        }
        // volitelné sloupce: z podkapitoly se stane hlavní kapitola s kopií sloupců; pod jinou hlavní kapitolou
        // se stejnými sloupci se hodnoty převedou podle názvu, s jinými sloupci se vyprázdní
        const oldRoot = f.root;
        if (!destRoot && f.depth > 1) {
            f.chapter.columns = (oldRoot.columns || []).map(c => copyColumn(c, uid()));
            f.chapter.amountOrder = (oldRoot.amountOrder || AMOUNT_COLUMNS).slice();
            remapExtra(f.chapter, oldRoot.columns, f.chapter.columns);
        } else if (destRoot && destRoot !== oldRoot) {
            if (sameColumns(oldRoot.columns, destRoot.columns)) remapExtra(f.chapter, oldRoot.columns, destRoot.columns);
            else forEachItem(f.chapter, it => { it.extra = {}; });
            f.chapter.columns = [];
            f.chapter.amountOrder = amountOrderOf(budget);
        }
        syncSourceSpent(budget);
    }

    /** Seznam možných cílů pro přesun kapitoly (vynechá vlastní podstrom). */
    function chapterMoveTargets(budget, chapterId) {
        const f = findChapter(budget, chapterId);
        const targets = [];
        targets.push({ parentId: null, kind: KIND.EXPENSE, label: "Hlavní úroveň – výdaje" });
        targets.push({ parentId: null, kind: KIND.INCOME, label: "Hlavní úroveň – zdroje" });
        walkChapters(budget, (ch, info) => {
            if (f && isInSubtree(f.chapter, ch.id)) return;
            targets.push({ parentId: ch.id, kind: info.kind, depth: info.depth, label: info.number + " " + (ch.name || "(bez názvu)") });
        });
        return targets;
    }

    // ------------------------------------------------------------ validace / import

    /** Ověří a doplní načtená data (import JSON / localStorage). Vyhodí chybu při neplatné struktuře. */
    function normalizeState(raw) {
        if (!raw || typeof raw !== "object" || !Array.isArray(raw.years)) throw new Error("Soubor neobsahuje data rozpočtu.");
        if (raw.version !== undefined && raw.version > SCHEMA_VERSION) throw new Error("Data jsou z novější verze aplikace.");
        const state = createState();
        const seenYears = new Set();
        raw.years.forEach(y => {
            const year = Number(y.year);
            if (!Number.isInteger(year) || seenYears.has(year)) throw new Error("Neplatný nebo duplicitní rok: " + y.year);
            seenYears.add(year);
            const seenCodes = new Set();
            const budgets = (Array.isArray(y.budgets) ? y.budgets : []).map(b => {
                const code = normalizeCode(b.code);
                if (!code || seenCodes.has(code)) throw new Error("Neplatný nebo duplicitní kód rozpočtu v roce " + year + ".");
                seenCodes.add(code);
                const nb = createBudget(code, b.name || code);
                // verze 2 měla sloupce u rozpočtu, verze 1 pevné „Údaj 1/2“: převést na sloupce hlavních kapitol
                const budgetCols = Array.isArray(b.columns) ? b.columns : (hasFieldData(b) ? migrateFieldColumns(b) : null);
                nb.expense = (b.expense || []).map(c => normalizeRoot(c, budgetCols));
                nb.income = (b.income || []).map(c => normalizeRoot(c, budgetCols));
                const order = amountOrderOf(nb);
                roots(nb).forEach(r => { r.amountOrder = order.slice(); }); // pořadí částek je společné
                normalizeSources(nb);
                return nb;
            });
            state.years.push(y.locked ? { year, budgets, locked: true } : { year, budgets });
        });
        state.years.sort((a, b) => a.year - b.year);
        return state;
    }

    /** Čerpání po zdrojích jen u výdajů a jen z existujících příjmových položek; čerpáno ≥ součet zdrojů. */
    function normalizeSources(budget) {
        const ids = new Set(sourceList(budget).map(s => s.id));
        walkChapters(budget, (ch, info) => ch.items.forEach(it => {
            const next = {};
            if (info.kind === KIND.EXPENSE) Object.keys(it.sources || {}).forEach(k => { if (ids.has(k)) next[k] = it.sources[k]; });
            it.sources = next;
            if (sourcesSum(it) > it.spent) it.spent = sourcesSum(it);
        }));
        syncSourceSpent(budget);
    }

    /**
     * Převod dat verze 1: pevné „Údaj 1 / Údaj 2“ s názvy na kapitolách → vlastní sloupce rozpočtu.
     * Každý použitý název se stane sloupcem; hodnoty bez názvu dostanou sloupec „Údaj 1“ / „Údaj 2“.
     */
    function migrateFieldColumns(b) {
        const cols = [];
        const byName = {};
        const visit = (ch, inherited) => {
            ["field1", "field2"].forEach((f, i) => {
                const label = String(ch[f + "Label"] || "").trim() || "Údaj " + (i + 1);
                const used = (ch.items || []).some(it => it[f]) || String(ch[f + "Label"] || "").trim();
                if (used && !byName[label.toLowerCase()]) {
                    byName[label.toLowerCase()] = { id: "c" + (cols.length + 1), name: label.slice(0, 40), type: "text" };
                    cols.push(byName[label.toLowerCase()]);
                }
                (ch.items || []).forEach(it => {
                    if (!it[f]) return;
                    it.extra = it.extra || {};
                    it.extra[byName[label.toLowerCase()].id] = String(it[f]);
                });
            });
            (ch.children || []).forEach(visit);
        };
        (b.expense || []).concat(b.income || []).forEach(visit);
        return cols;
    }

    function hasFieldData(b) {
        let found = false;
        const visit = ch => {
            if (ch.field1Label || ch.field2Label || (ch.items || []).some(it => it.field1 || it.field2)) found = true;
            (ch.children || []).forEach(visit);
        };
        (b.expense || []).concat(b.income || []).forEach(visit);
        return found;
    }

    function cleanColumns(list) {
        const seen = new Set();
        return (Array.isArray(list) ? list : []).filter(c => c && c.id && String(c.name || "").trim()).map(c => copyColumn({
            name: String(c.name).trim().slice(0, 40), type: columnType(c.type), width: columnWidth(c.width)
        }, String(c.id))).filter(c => !seen.has(c.name.toLowerCase()) && seen.add(c.name.toLowerCase()));
    }

    /** Hlavní kapitola: vlastní sloupce, nebo (starší data) kopie sloupců rozpočtu s novými id. */
    function normalizeRoot(c, budgetCols) {
        let columns, map = null;
        if (budgetCols) {
            map = {};
            columns = cleanColumns(budgetCols).map(col => { const id = uid(); map[col.id] = id; return copyColumn(col, id); });
        } else {
            columns = cleanColumns(c.columns);
        }
        const ch = normalizeChapter(c, columns, map);
        ch.columns = columns;
        ch.amountOrder = isAmountOrder(c.amountOrder) ? c.amountOrder.slice() : AMOUNT_COLUMNS.slice();
        return ch;
    }

    function normalizeChapter(c, columns, map) {
        const ch = createChapter(c);
        if (c.id) ch.id = String(c.id);
        if (c.final) ch.final = true;
        const ids = new Set((columns || []).map(x => x.id));
        ch.items = (c.items || []).map(i => {
            const it = createItem(i);
            if (i.id) it.id = String(i.id);
            if (isNaN(it.allocated)) it.allocated = 0;
            if (isNaN(it.spent)) it.spent = 0;
            if (i.final) it.final = true;
            if (map) { const e = {}; Object.keys(it.extra).forEach(k => { if (map[k]) e[map[k]] = it.extra[k]; }); it.extra = e; }
            Object.keys(it.extra).forEach(k => { if (!ids.has(k)) delete it.extra[k]; });
            return it;
        });
        ch.children = (c.children || []).map(x => normalizeChapter(x, columns, map));
        // místo podkapitoly mezi položkami nadřazené kapitoly (bez údaje = za položkami)
        if (typeof c.at === "number" && c.at >= 0) ch.at = Math.floor(c.at);
        return ch;
    }

    // ------------------------------------------------------------ export CSV

    /** Plochý seznam řádků rozpočtu v pořadí jako v původní tabulce. */
    function flattenBudget(budget) {
        const rows = [];
        const names = csvColumnNames(budget);
        // měna sloupce typu měna (pro formát v tisku a v Excelu), jinak ""
        const colCur = c => c && columnKind(c) === "currency" ? columnCurrency(c) : "";
        const infos = {};
        walkChapters(budget, (ch, info) => { infos[ch.id] = info; });
        const locks = chapterLocks(budget);
        const emit = (ch, inherited) => {
            const info = infos[ch.id];
            const hue = normalizeHue(ch.hue) !== null ? normalizeHue(ch.hue) : (inherited === undefined ? null : inherited);
            const t = chapterTotals(ch);
            const own = info.root.columns || [];
            const cols = names.map(n => own.find(c => c.name.toLowerCase() === n.toLowerCase()) || null);
            rows.push({
                type: "chapter", kind: info.kind, depth: info.depth, number: info.number, name: ch.name, root: info.root.id, hue,
                allocated: t.allocated, spent: t.spent, remaining: t.remaining, note: "",
                extra: cols.map(c => c && isSumColumn(c) ? chapterColumnSum(ch, c.id) : ""),
                extraCur: cols.map(colCur)
            });
            entries(ch).forEach(e => {
                if (e.type === "chapter") { emit(e.chapter, hue); return; }
                const it = e.item;
                rows.push({
                    type: "item", kind: info.kind, depth: info.depth + 1, number: itemNumber(info, ch, e.index), name: it.name, root: info.root.id, hue,
                    allocated: it.allocated, spent: it.spent, remaining: round2(it.allocated - it.spent), note: it.note, final: !!it.final || locks.has(ch.id),
                    extra: cols.map(c => {
                        if (!c) return "";
                        const v = it.extra[c.id] || "";
                        const n = toNumber(v);
                        if (isSumColumn(c)) return v !== "" && !isNaN(n) ? n : v;
                        const k = columnKind(c);
                        return k === "date" || k === "range" ? formatColumnValue(c, v) : v;
                    }),
                    extraCur: cols.map(colCur)
                });
            });
        };
        [KIND.EXPENSE, KIND.INCOME].forEach(kind => budget[kind].forEach(ch => emit(ch, null)));
        return rows;
    }

    /** Sloupce do CSV: sjednocení názvů volitelných sloupců všech kapitol v pořadí výskytu. */
    function csvColumnNames(budget) {
        const names = [];
        [KIND.EXPENSE, KIND.INCOME].forEach(kind => budget[kind].forEach(root => (root.columns || []).forEach(c => {
            if (!names.some(n => n.toLowerCase() === c.name.toLowerCase())) names.push(c.name);
        })));
        return names;
    }

    function csvCell(v) {
        let s = v === null || v === undefined ? "" : String(v);
        if (typeof v === "number") s = String(v).replace(".", ",");
        // ochrana proti vzorcům v tabulkových procesorech
        if (/^[=+\-@\t\r]/.test(s) && typeof v !== "number") s = "'" + s;
        if (/[";\n\r]/.test(s)) s = '"' + s.replace(/"/g, '""') + '"';
        return s;
    }

    function budgetToCsv(budget) {
        const head = ["Typ", "Číslo", "Název", "Alokováno (Kč)", "Vyčerpáno (Kč)", "Zbývá (Kč)", "Poznámka"].concat(csvColumnNames(budget));
        const lines = [head.map(csvCell).join(";")];
        flattenBudget(budget).forEach(r => {
            const typ = r.type === "chapter" ? (r.kind === KIND.INCOME ? "Kapitola zdrojů" : "Kapitola") : "Položka";
            lines.push([typ, r.number, r.name, r.allocated, r.spent, r.remaining, r.note].concat(r.extra).map(csvCell).join(";"));
        });
        return lines.join("\r\n");
    }

    /**
     * Kopie rozpočtu pro export bez sloupců a poznámek, které má uživatel skryté (hiddenOf(rootId) → Set
     * id sloupců a klíčů allocated / spent / remaining / note). Skryté částky vynechá až budgetToSheet / tisk.
     */
    function maskBudget(budget, hiddenOf) {
        const copy = deepClone(budget);
        [KIND.EXPENSE, KIND.INCOME].forEach(kind => copy[kind].forEach(root => {
            const hidden = hiddenOf(root.id);
            if (!hidden || !hidden.size) return;
            root.columns = (root.columns || []).filter(c => !hidden.has(c.id));
            forEachItem(root, it => {
                if (hidden.has("note")) it.note = "";
                Object.keys(it.extra || {}).forEach(k => { if (hidden.has(k)) delete it.extra[k]; });
            });
        }));
        return copy;
    }

    // ------------------------------------------------------------ export do Excelu (vzhled jako aplikace)

    // ------------------------------------------------------------ barva kapitol

    /**
     * Vlastní barva kapitoly = jiný barevný odstín (hue v OKLCH) při stejné světlosti a sytosti jako výchozí
     * modrá: řádek hlavní kapitoly, podkapitol, písmo i stín karty. Podkapitola bez vlastní barvy přebírá barvu
     * nadřazené kapitoly. Předvolby jsou odstíny, které od sebe jde dobře rozeznat.
     */
    const DEFAULT_HUE = 255;
    const HUE_PRESETS = [
        { hue: 255, name: "Modrá" }, { hue: 205, name: "Tyrkysová" }, { hue: 155, name: "Zelená" },
        { hue: 115, name: "Olivová" }, { hue: 80, name: "Zlatá" }, { hue: 50, name: "Oranžová" },
        { hue: 25, name: "Červená" }, { hue: 350, name: "Růžová" }, { hue: 305, name: "Fialová" }
    ];
    // světlost a sytost (OKLCH) výchozích barev z css/app.css; výchozí modrá se vrací přesně (hex níže)
    const HUE_TONES = {
        light: { head1: [0.9523, 0.0171], head2: [0.981, 0.0062], head3: [0.9844, 0.0045], head4: [0.9882, 0.0041],
            chap: [0.3635, 0.0981], sub: [0.5236, 0.1206], shadow: [0.4261, 0.1148] },
        dark: { head1: [0.2541, 0.045], head2: [0.217, 0.0326], head3: [0.2086, 0.0305], head4: [0.2036, 0.0288],
            chap: [0.7972, 0.104], sub: [0.8679, 0.0656] }
    };
    const HUE_DEFAULT = {
        light: { head1: "#e8f0fb", head2: "#f6f9fd", head3: "#f8fafd", head4: "#fafbfe", chap: "#133e70", sub: "#2f6cad", shadow: "#1f4e8c" },
        dark: { head1: "#142338", head2: "#111a29", head3: "#101826", head4: "#0f1724", chap: "#8fc0ff", sub: "#b8d6ff" }
    };

    /** Odstín 0–359 (celé číslo), jinak null (výchozí barva). */
    function normalizeHue(v) {
        if (v === null || v === undefined || v === "") return null;
        const n = Math.round(Number(v));
        return Number.isFinite(n) ? ((n % 360) + 360) % 360 : null;
    }

    /** OKLCH → sRGB [0–1]; null, je-li barva mimo rozsah sRGB. */
    function oklchToRgb(L, C, h) {
        const a = C * Math.cos(h * Math.PI / 180), b = C * Math.sin(h * Math.PI / 180);
        const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
        const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
        const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
        const lin = [
            4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
            -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
            -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
        ];
        if (lin.some(x => x < -1e-4 || x > 1 + 1e-4)) return null;
        return lin.map(x => { x = Math.min(1, Math.max(0, x)); return x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055; });
    }

    /** Barva se světlostí L, sytostí C (u odstínů mimo sRGB nižší, světlost zůstává) a odstínem h jako #rrggbb. */
    function oklchHex(L, C, h) {
        let rgb = oklchToRgb(L, C, h);
        for (let c = C; !rgb && c > 0; c = Math.max(0, c - 0.002)) rgb = oklchToRgb(L, c, h);
        rgb = rgb || oklchToRgb(L, 0, h);
        return "#" + rgb.map(x => Math.round(x * 255).toString(16).padStart(2, "0")).join("");
    }

    /** Barvy kapitoly pro odstín: { light: {head1..head4, chap, sub, shadow}, dark: {...} } (#rrggbb). */
    function chapterPalette(hue) {
        hue = normalizeHue(hue);
        if (hue === null || hue === DEFAULT_HUE) return deepClone(HUE_DEFAULT);
        const out = {};
        Object.keys(HUE_TONES).forEach(mode => {
            out[mode] = {};
            Object.keys(HUE_TONES[mode]).forEach(k => { out[mode][k] = oklchHex(HUE_TONES[mode][k][0], HUE_TONES[mode][k][1], hue); });
        });
        return out;
    }

    /** Barva kapitoly včetně zděděné od nadřazené kapitoly (null = výchozí). */
    function chapterHue(budget, chapterId) {
        let f = findChapter(budget, chapterId);
        while (f) {
            if (normalizeHue(f.chapter.hue) !== null) return normalizeHue(f.chapter.hue);
            f = f.parent ? findChapter(budget, f.parent.id) : null;
        }
        return null;
    }

    /** Název předvolby barvy („Zelená“), jinak „Vlastní“; null = „Výchozí“. */
    function hueName(hue) {
        hue = normalizeHue(hue);
        if (hue === null) return "Výchozí";
        const p = HUE_PRESETS.find(x => x.hue === hue);
        return p ? p.name : "Vlastní";
    }

    /**
     * Vzhled exportu převzatý z aplikace (světlý motiv „Sklo“): jemně modrošedý podklad stránky, světlé záhlaví
     * listu místo tmavého pruhu, souhrnné karty s tenkým pruhem na šedé dráze, hlavní kapitoly jako bílé karty
     * s jemným rámečkem a vlastním záhlavím sloupců (popisky bez verzálek), řádek hlavní kapitoly světle modrý
     * s tmavě modrým písmem, podkapitoly jemný pruh, částky s haléři, přečerpaná položka celá červeně, součet sekce
     * modrý jako tlačítka aplikace, sekce Zdroje zašedlá (kdo není správce). Excel neumí zaoblení ani průhlednost,
     * barvy jsou proto plné odstíny, které na bílém podkladu odpovídají aplikaci.
     */
    const XL = (() => {
        const P = {
            bg: "EEF2F8", surface: "FFFFFF", surface2: "F2F5FA", text: "0F1A2A", muted: "5F6B7D", border: "E2E8F0",
            primary: "1F5FAE", onPrimary: "DCE8F8", accent: "4A8BE6", head1: "E8F0FB", head2: "F6F9FD", head3: "F8FAFD", head4: "FAFBFE",
            chapText: "133E70", subText: "2F6CAD", chapBorder: "DCE3EE", rowLine: "EEF2F7", amtTint: "F9FAFD",
            danger: "C0392B", dangerBg: "FDECEA", warn: "C26A0E", ok: "1D6B34", barLight: "C6DAF6",
            // záhlaví listu jako skleněná horní lišta aplikace, dráha pruhů v souhrnných kartách, zašedlý součet Zdrojů
            band: "E3ECFA", bandEdge: "CFDDF4", track: "E6ECF4", mutedTotal: "8E9AB0"
        };
        const MONEY = '#,##0.00" Kč";[Red]-#,##0.00" Kč";0.00" Kč"';
        // částka bez měny pro sloupce, které mají měnu v záhlaví („Alokováno (Kč)“)
        const AMT = '#,##0.00;[Red]-#,##0.00;0.00';
        const PCT = '0 %;-0 %;0 %';
        const NUM = "#,##0.##";
        const st = (o) => {
            const s = { font: { sz: o.sz || 11, color: o.color || P.text, b: !!o.b, i: !!o.i, u: !!o.u }, align: { v: "center" } };
            if (o.fill) s.fill = o.fill;
            if (o.numFmt) s.numFmt = o.numFmt;
            if (o.h) s.align.h = o.h;
            if (o.indent) { s.align.indent = o.indent; s.align.h = s.align.h || "left"; }
            return s;
        };
        return {
            P, MONEY, AMT, PCT, NUM, st,
            /** Formát sloupce typu měna: "#,##0.00 €" (desetinná místa podle měny, u Kč haléře). */
            currencyFmt(cur) {
                if (cur === "CZK") return MONEY;
                let sym = cur, d = 2;
                try {
                    const f = new Intl.NumberFormat("cs-CZ", { style: "currency", currency: cur });
                    d = f.resolvedOptions().maximumFractionDigits;
                    sym = (f.formatToParts(1).find(p => p.type === "currency") || {}).value || cur;
                } catch (e) { /* neznámá měna: kód */ }
                const num = d ? "#,##0." + "0".repeat(d) : "#,##0";
                const q = '"' + String(sym).replace(/"/g, "") + '"';
                return `${num} ${q};[Red]-${num} ${q};"–"`;
            },
            // barvy čerpání jako v aplikaci (písmo): od warn % oranžová, 100 % zelená, nad 100 % červená; pruh modrý
            ratioRules(ref, warnPercent) {
                const w = Number(warnPercent) > 0 && Number(warnPercent) < 100 ? Number(warnPercent) / 100 : 0.9;
                return [
                    { type: "dataBar", min: 0, max: 1, color: P.barLight },
                    { formula: `AND(ISNUMBER(${ref}),${ref}>1.0000001)`, style: { font: { b: true, color: P.danger } }, stop: false },
                    { formula: `AND(ISNUMBER(${ref}),ABS(${ref}-1)<0.0000001)`, style: { font: { b: true, color: P.ok } }, stop: false },
                    { formula: `AND(ISNUMBER(${ref}),${ref}>=${w})`, style: { font: { b: true, color: P.warn } }, stop: false }
                ];
            },
            overspent: (spent, alloc) => ({ formula: `$${spent}>$${alloc}+0.004`, style: { font: { color: P.danger }, fill: P.dangerBg }, stop: false }),
            negative: ref => ({ formula: `${ref}<0`, style: { font: { b: true, color: P.danger } } })
        };
    })();

    function czDate(d) {
        d = d || new Date();
        return d.getDate() + ". " + (d.getMonth() + 1) + ". " + d.getFullYear();
    }

    /** „11. 12. 2026 9:05“ */
    function czDateTime(d) {
        d = d || new Date();
        return czDate(d) + " " + d.getHours() + ":" + String(d.getMinutes()).padStart(2, "0");
    }

    /** Razítko exportu a tisku: „11. 12. 2026 9:05 · Jan Novák“ (bez jména jen datum a čas). */
    function exportStamp(date, author) {
        const who = String(author || "").trim();
        return czDateTime(date || new Date()) + (who ? " · " + who : "");
    }

    /** Záhlaví tisku listu Excelu (vpravo): „Vytvořeno 11. 12. 2026 9:05 · Jan Novák“; & se v záhlaví zdvojuje. */
    function sheetHeader(opts) {
        return "Vytvořeno " + exportStamp(opts.date, opts.author).replace(/&/g, "&&");
    }

    const ratio = (a, b) => b ? a / b : "";

    /** Písmena sloupce pro index od 0 (A, …, Z, AA, …). */
    function XlsxCol(i) {
        let s = "";
        for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s;
        return s;
    }

    /**
     * Pomocník pro list ve vzhledu aplikace: řádky s okrajovým sloupcem A, karty s rámečkem, souhrnné karty
     * (KPI) a světlé záhlaví s nadpisem. Sloupec 0 je okraj, obsah je ve sloupcích first..last.
     */
    function sheetCanvas(first, last) {
        const P = XL.P;
        const rows = [], heights = {}, merges = [], conditional = [];
        const push = (cells, h) => { rows.push(cells || []); const n = rows.length; if (h) heights[n] = h; return n; };
        const line = { style: "thin", color: P.rowLine };
        const edge = { style: "thin", color: P.chapBorder };
        return {
            rows, heights, merges, conditional, push,
            /** Prázdný řádek (mezera mezi kartami, barva podkladu). */
            gap(h) { return push([], h || 12); },
            /** Světlé záhlaví přes celou šířku (jako skleněná lišta aplikace): vlevo nadpis, vpravo podtitul. */
            band(title, subtitle) {
                const under = { bottom: { style: "thin", color: P.bandEdge } };
                const cells = [];
                for (let c = 0; c <= last + 1; c++) cells.push({ v: null, s: { fill: P.band, border: under } });
                cells[first] = { v: title, s: Object.assign(XL.st({ sz: 20, b: true, color: P.text, fill: P.band }), { border: under }) };
                cells[last] = { v: subtitle, s: Object.assign(XL.st({ sz: 10, color: P.muted, fill: P.band, h: "right" }), { border: under }) };
                return push(cells, 48);
            },
            /** Ohraničí řádky from..to jako kartu (rámeček, linky mezi řádky). */
            card(from, to) {
                for (let r = from; r <= to; r++) {
                    const row = rows[r - 1];
                    for (let c = first; c <= last; c++) {
                        if (!row[c]) row[c] = { v: null, s: XL.st({ fill: P.surface }) };
                        const s = row[c].s;
                        s.border = {
                            left: c === first ? edge : undefined,
                            right: c === last ? edge : undefined,
                            top: r === from ? edge : undefined,
                            bottom: r === to ? edge : line
                        };
                    }
                }
            },
            /**
             * Souhrnné karty jako nahoře v aplikaci: segments = [[c0, c1], …] sloupce každé karty, cards = [{ label,
             * value: { f, v }, sub: { f, v, numFmt }, bar: { f, v } (podíl 0–1 jako pruh), negative }]. Vrací čísla řádků { value, sub }.
             */
            kpi(segments, cards) {
                const mk = () => { const r = []; for (let c = first; c <= last; c++) r[c] = { v: null, s: XL.st({ fill: P.surface }) }; return r; };
                const lab = mk(), val = mk(), sub = mk(), bar = mk(), pad = mk();
                const top = push(lab, 24), mid = push(val, 30), low = push(sub, 18), line = push(bar, 7), bot = push(pad, 10);
                const edge2 = { style: "thin", color: P.chapBorder };
                segments.forEach(([c0, c1], i) => {
                    const k = cards[i];
                    lab[c0] = { v: k.label, s: XL.st({ sz: 10, color: P.muted, fill: P.surface, indent: 1 }) };
                    val[c0] = Object.assign({}, k.value, { s: XL.st({ sz: 18, b: true, color: P.text, fill: P.surface, numFmt: XL.MONEY, h: "left", indent: 1 }) });
                    sub[c0] = Object.assign({}, k.sub, { s: XL.st({ sz: 9, color: P.muted, fill: P.surface, numFmt: k.sub.numFmt, h: "left", indent: 1 }) });
                    // pruh jako v aplikaci: tenký datový pruh na šedé dráze, hodnota skrytá formátem ;;;
                    if (k.bar) bar[c0] = Object.assign({}, k.bar, { s: XL.st({ sz: 5, fill: P.track, numFmt: ";;;" }) });
                    if (k.bar) for (let c = c0 + 1; c <= c1; c++) bar[c] = { v: null, s: XL.st({ fill: P.track }) };
                    [top, mid, low, line, bot].forEach(r => {
                        if (c1 > c0) merges.push(XlsxCol(c0) + r + ":" + XlsxCol(c1) + r);
                        for (let c = c0; c <= c1; c++) {
                            const cell = rows[r - 1][c];
                            cell.s.border = { left: c === c0 ? edge2 : undefined, right: c === c1 ? edge2 : undefined, top: r === top ? edge2 : undefined, bottom: r === bot ? edge2 : undefined };
                        }
                    });
                    if (k.bar) conditional.push({ ref: XlsxCol(c0) + line, rules: [{ type: "dataBar", min: 0, max: 1, color: P.accent }] });
                    if (k.negative) conditional.push({ ref: XlsxCol(c0) + mid, rules: [XL.negative(XlsxCol(c0) + mid)] });
                });
                return { value: mid, sub: line };
            }
        };
    }

    /**
     * List sešitu Excel za rozpočet (pro XlsxWriter) ve vzhledu aplikace: pruh s názvem, souhrnné karty (zdroje,
     * k rozdělení, vyčerpáno, zbývá dočerpat), sekce Výdaje a Zdroje s hlavními kapitolami jako kartami (každá má
     * vlastní záhlaví a své vlastní sloupce jako v aplikaci). Součty kapitol a podkapitol jsou vzorce SUBTOTAL
     * (vnořené součty se nezapočtou dvakrát), Zbývá a % vyčerpání jsou vzorce, souhrn nahoře odkazuje na součty sekcí.
     * Skryté částky (hiddenOf) zůstanou prázdné; součty, ve kterých by chyběly, jsou pevná čísla.
     *   opts: { date, author (jméno toho, kdo export vytvořil), warnPercent, title, mutedIncome: sekce Zdroje zašedlá (uživatel není správce rozpočtu) }
     */
    function budgetToSheet(budget, year, hiddenOf, opts) {
        opts = opts || {};
        const P = XL.P;
        const names = csvColumnNames(budget).map(n => n.toLowerCase());
        const roots = {};
        [KIND.EXPENSE, KIND.INCOME].forEach(k => budget[k].forEach(r => { roots[r.id] = r; }));
        // vlastní sloupce: každá hlavní kapitola má svoje (jako v aplikaci), na listu sdílejí „sloty“ mezi Názvem a částkami
        const slots = Object.keys(roots).reduce((m, id) => Math.max(m, (roots[id].columns || []).length), 0);
        const C = { num: 1, name: 2 };
        C.alloc = 3 + slots; C.spent = C.alloc + 1; C.pct = C.alloc + 2; C.rem = C.alloc + 3; C.note = C.alloc + 4;
        const L = XlsxCol;
        const cv = sheetCanvas(C.num, C.note);
        const { rows, push, conditional } = cv;

        cv.band((budget.name || budget.code) + (budget.asOf ? " – stav k " + formatAsOf(budget.asOf) : ""), [opts.title, year ? "rozpočet " + year : "", "exportováno " + exportStamp(opts.date, opts.author)].filter(Boolean).join("  ·  "));
        cv.gap(16);
        const kpiSegs = [[C.num, C.name], [C.name + 1, C.alloc], [C.spent, C.pct], [C.rem, C.note]];
        const kpiAt = rows.length + 1; // řádky souhrnu (5) doplníme, až budou známé řádky součtů
        push([]); push([]); push([]); push([]); push([]);
        cv.gap(20);

        const all = flattenBudget(budget);
        const summary = budgetSummary(budget);
        const totals = {};
        [KIND.EXPENSE, KIND.INCOME].forEach(kind => {
            const income = kind === KIND.INCOME;
            const muted = income && !!opts.mutedIncome;
            const list = all.filter(r => r.kind === kind);
            const title = [];
            title[C.num] = { v: income ? "Zdroje" : "Výdaje", s: XL.st({ sz: 16, b: true, color: muted ? P.muted : P.text, fill: P.bg }) };
            if (muted) title[C.note] = { v: "jen ke čtení", s: XL.st({ sz: 9, i: true, color: P.muted, fill: P.bg, h: "right" }) };
            push(title, 30);
            const sectionFirst = rows.length + 1;
            const hiddenAny = { allocated: false, spent: false };
            // hlavní kapitoly = karty
            const starts = [];
            list.forEach((r, k) => { if (r.type === "chapter" && r.depth === 1) starts.push(k); });
            starts.forEach((s0, ci) => {
                const s1 = ci + 1 < starts.length ? starts[ci + 1] : list.length; // položky karty: list[s0..s1)
                const root = roots[list[s0].root];
                const rootCols = root.columns || [];
                const hidden = (hiddenOf && hiddenOf(root.id)) || new Set();
                if (hidden.has("allocated")) hiddenAny.allocated = true;
                if (hidden.has("spent")) hiddenAny.spent = true;
                const surface = muted ? P.bg : P.surface;
                const hs = h => XL.st({ sz: 9.5, b: true, color: P.muted, fill: surface, h });
                const head = [];
                for (let c = C.num; c <= C.note; c++) head[c] = { v: null, s: hs() };
                head[C.num] = { v: "Číslo", s: hs("left") };
                head[C.name] = { v: "Název", s: hs("left") };
                rootCols.forEach((c, i) => { head[C.name + 1 + i] = { v: String(c.name), s: hs("center") }; });
                head[C.alloc] = { v: "Alokováno (Kč)", s: hs("center") };
                head[C.spent] = { v: "Vyčerpáno (Kč)", s: hs("center") };
                head[C.pct] = { v: "%", s: hs("center") };
                head[C.rem] = { v: "Zbývá (Kč)", s: hs("center") };
                head[C.note] = { v: "Poznámka", s: hs("left") };
                const hr = push(head, 22);
                const start = hr + 1;
                const showA = !hidden.has("allocated"), showS = !hidden.has("spent");
                let run = null; // souvislý úsek položek (pro červené přečerpání)
                const runs = [];
                for (let k = s0; k < s1; k++) {
                    const r = list[k];
                    const n = start + (k - s0);
                    const ch = r.type === "chapter";
                    let lastK = k;
                    if (ch) while (lastK + 1 < s1 && list[lastK + 1].depth > r.depth) lastK++;
                    const last = start + (lastK - s0);
                    // vlastní barva kapitoly (i zděděná) ve světlém vzhledu, jinak výchozí modrá
                    const hp = ch && r.hue !== null && r.hue !== undefined ? chapterPalette(r.hue).light : null;
                    const hx = k => hp[k].slice(1).toUpperCase();
                    const fill = muted ? (ch ? P.surface2 : P.bg)
                        : ch ? (hp ? hx(r.depth === 1 ? "head1" : r.depth === 2 ? "head2" : r.depth === 3 ? "head3" : "head4")
                            : (r.depth === 1 ? P.head1 : r.depth === 2 ? P.head2 : r.depth === 3 ? P.head3 : P.head4))
                            : (r.final ? P.surface2 : P.surface);
                    const color = muted ? P.muted : ch ? (hp ? hx(r.depth === 1 ? "chap" : "sub") : (r.depth === 1 ? P.chapText : P.subText)) : P.text;
                    const amtFill = ch || muted || r.final ? fill : P.amtTint;
                    const base = { fill, color, b: ch, sz: 11 };
                    const indent = r.depth - 1;
                    const s = (o) => XL.st(Object.assign({}, base, o));
                    const money = () => s({ fill: amtFill, numFmt: XL.AMT, h: "right" });
                    const sum = (col, value) => ch && last > n
                        ? { f: `SUBTOTAL(9,${col}${n + 1}:${col}${last})`, v: value, s: money() }
                        : { v: value, s: money() };
                    const cells = [];
                    for (let c = C.num; c <= C.note; c++) cells[c] = { v: null, s: s({}) };
                    cells[C.num] = { v: r.number, s: s({ color: ch ? color : P.muted, indent }) };
                    cells[C.name] = { v: r.name || "", s: s({ indent }) };
                    rootCols.forEach((c, i) => {
                        const col = C.name + 1 + i;
                        const idx = names.indexOf(String(c.name).toLowerCase());
                        const v = idx >= 0 ? r.extra[idx] : "";
                        const cur = idx >= 0 && r.extraCur ? r.extraCur[idx] : "";
                        if (typeof v === "number") {
                            const ns = s({ numFmt: cur ? XL.currencyFmt(cur) : XL.NUM, h: "right" });
                            cells[col] = ch && last > n ? { f: `SUBTOTAL(9,${L(col)}${n + 1}:${L(col)}${last})`, v, s: ns } : { v, s: ns };
                        } else cells[col] = { v: v === "" ? null : v, s: s({ h: "right" }) };
                    });
                    cells[C.alloc] = showA ? sum(L(C.alloc), r.allocated) : { v: null, s: money() };
                    cells[C.spent] = showS ? sum(L(C.spent), r.spent) : { v: null, s: money() };
                    cells[C.pct] = showA && showS
                        ? { f: `IF(${L(C.alloc)}${n}=0,"",${L(C.spent)}${n}/${L(C.alloc)}${n})`, v: ratio(r.spent, r.allocated), s: s({ fill: amtFill, numFmt: XL.PCT, h: "right", sz: 9, color: ch ? color : P.muted }) }
                        : { v: null, s: s({ fill: amtFill }) };
                    if (hidden.has("remaining")) cells[C.rem] = { v: null, s: money() };
                    else if (showA && showS) cells[C.rem] = { f: `${L(C.alloc)}${n}-${L(C.spent)}${n}`, v: r.remaining, s: money() };
                    else cells[C.rem] = { v: r.remaining, s: money() };
                    cells[C.note] = { v: r.note || null, s: s({ b: false, i: true, sz: 9, color: P.muted }) };
                    push(cells, ch ? (r.depth === 1 ? 28 : 24) : 21);
                    if (!ch && kind === KIND.EXPENSE && showA && showS) {
                        if (run && run[1] === n - 1) run[1] = n; else runs.push(run = [n, n]);
                    } else run = null;
                }
                const end = start + (s1 - s0) - 1;
                cv.card(hr, end);
                if (showA && showS && end >= start) {
                    conditional.push({ ref: `${L(C.pct)}${start}:${L(C.pct)}${end}`, rules: XL.ratioRules(`${L(C.pct)}${start}`, opts.warnPercent) });
                }
                runs.forEach(([a, b]) => conditional.push({
                    ref: `${L(C.num)}${a}:${L(C.note)}${b}`, rules: [XL.overspent(`${L(C.spent)}${a}`, `${L(C.alloc)}${a}`)]
                }));
                cv.gap(14);
            });
            const sectionLast = rows.length;
            // součet sekce: tmavá karta
            const k = kindTotals(budget, kind);
            const tr = rows.length + 1;
            const tfill = muted ? P.mutedTotal : P.primary;
            const ts = o => XL.st(Object.assign({ b: true, color: "FFFFFF", fill: tfill, sz: 11 }, o));
            const tot = (col, value, hid) => !hid && list.length
                ? { f: `SUBTOTAL(9,${col}${sectionFirst}:${col}${sectionLast})`, v: value, s: ts({ numFmt: XL.AMT, h: "right" }) }
                : { v: value, s: ts({ numFmt: XL.AMT, h: "right" }) };
            const t = [];
            for (let c = C.num; c <= C.note; c++) t[c] = { v: null, s: ts({}) };
            t[C.name] = { v: income ? "Zdroje celkem" : "Výdaje celkem", s: ts({}) };
            t[C.alloc] = tot(L(C.alloc), k.allocated, hiddenAny.allocated);
            t[C.spent] = tot(L(C.spent), k.spent, hiddenAny.spent);
            t[C.pct] = { f: `IF(${L(C.alloc)}${tr}=0,"",${L(C.spent)}${tr}/${L(C.alloc)}${tr})`, v: ratio(k.spent, k.allocated), s: ts({ numFmt: XL.PCT, h: "right", sz: 9 }) };
            t[C.rem] = { f: `${L(C.alloc)}${tr}-${L(C.spent)}${tr}`, v: round2(k.allocated - k.spent), s: ts({ numFmt: XL.AMT, h: "right" }) };
            push(t, 28);
            totals[kind] = { row: tr };
            cv.gap(26);
        });

        // souhrn nahoře (vzorce navázané na součty sekcí)
        const iA = L(C.alloc) + totals[KIND.INCOME].row, eA = L(C.alloc) + totals[KIND.EXPENSE].row, eS = L(C.spent) + totals[KIND.EXPENSE].row;
        const tail = rows.splice(kpiAt - 1).slice(5); // předem vložené prázdné řádky nahradí souhrn
        cv.kpi(kpiSegs, [
            { label: "Zdroje (rozpočet)", value: { f: iA, v: summary.income }, sub: { f: eA, v: summary.allocated, numFmt: '"z toho alokováno "#,##0.00" Kč"' }, bar: { f: `IF(${iA}=0,0,${eA}/${iA})`, v: ratio(summary.allocated, summary.income) || 0 } },
            { label: "K rozdělení", value: { f: `${iA}-${eA}`, v: summary.unassigned }, negative: true, sub: { f: iA, v: summary.income, numFmt: '"zbývá alokovat ze "#,##0.00" Kč"' } },
            { label: "Vyčerpáno", value: { f: eS, v: summary.spent }, sub: { f: `IF(${iA}=0,"",${eS}/${iA})`, v: ratio(summary.spent, summary.income), numFmt: '0 %" zdrojů"' }, bar: { f: `IF(${iA}=0,0,${eS}/${iA})`, v: ratio(summary.spent, summary.income) || 0 } },
            { label: "Zbývá dočerpat", value: { f: `${iA}-${eS}`, v: summary.remaining }, negative: true, sub: { f: `IF(${iA}=0,"",(${iA}-${eS})/${iA})`, v: ratio(summary.remaining, summary.income), numFmt: '0 %" zdrojů"' }, bar: { f: `IF(${iA}=0,0,(${iA}-${eS})/${iA})`, v: ratio(summary.remaining, summary.income) || 0 } }
        ]);
        tail.forEach(r => rows.push(r));

        push([null, null, { v: "Součty kapitol, zůstatky, procenta i souhrn nahoře jsou vzorce – po úpravě částek položek se přepočítají.", s: XL.st({ sz: 9, i: true, color: P.muted, fill: P.bg }) }]);

        const footerName = String(budget.name || budget.code || "").replace(/&/g, "&&");
        return {
            name: budget.name || budget.code,
            rows,
            widths: [2.5, 10, 44].concat(Array.from({ length: slots }, () => 14), [18, 18, 10, 18, 30, 2.5]),
            heights: cv.heights,
            merges: cv.merges,
            background: P.bg,
            gridLines: false,
            conditional,
            print: { landscape: true, fitWidth: true, header: sheetHeader(opts), footer: footerName + (year ? " – rozpočet " + year : "") + "   ·   strana &P z &N" },
            totals: {
                income: { ref: iA, value: summary.income },
                allocated: { ref: eA, value: summary.allocated },
                spent: { ref: eS, value: summary.spent }
            }
        };
    }

    /**
     * Úvodní list „Přehled“ sešitu roku: souhrn za všechny rozpočty a karta s řádkem za každý rozpočet (název je
     * odkaz na jeho list); čísla jsou vzorce navázané na součty listů rozpočtů.
     * entries: [{ sheet: název listu, title: název rozpočtu, totals }].   opts: { title, date, warnPercent, name }
     */
    function overviewSheet(entries, year, opts) {
        opts = opts || {};
        const P = XL.P;
        const ref = name => "'" + String(name).replace(/'/g, "''") + "'!";
        const cv = sheetCanvas(1, 7);
        const { rows, push, conditional } = cv;
        const count = entries.length;
        cv.band((opts.title || "Rozpočet") + (year ? " " + year : "") + " – přehled", "exportováno " + exportStamp(opts.date, opts.author) + "  ·  rozpočtů: " + count);
        cv.gap(16);
        const kpiAt = rows.length + 1;
        push([]); push([]); push([]); push([]); push([]);
        cv.gap(20);
        const title = [];
        title[1] = { v: "Rozpočty", s: XL.st({ sz: 16, b: true, fill: P.bg }) };
        push(title, 30);
        const hs = h => XL.st({ sz: 9.5, b: true, color: P.muted, fill: P.surface, h });
        const head = [null].concat(["Rozpočet", "Zdroje (Kč)", "Alokováno (Kč)", "Vyčerpáno (Kč)", "%", "Zbývá (Kč)", "K rozdělení (Kč)"].map((h, i) => ({ v: h, s: hs(i ? "center" : "left") })));
        const hr = push(head, 22);
        const money = () => XL.st({ fill: P.amtTint, numFmt: XL.AMT, h: "right" });
        const sum = { income: 0, allocated: 0, spent: 0 };
        entries.forEach(en => {
            const n = rows.length + 1;
            const q = ref(en.sheet), t = en.totals;
            sum.income += t.income.value; sum.allocated += t.allocated.value; sum.spent += t.spent.value;
            const link = `HYPERLINK("#${q.replace(/"/g, '""')}A1","${String(en.title).replace(/"/g, '""')}")`;
            push([null,
                { f: link, v: en.title, s: XL.st({ b: true, u: true, color: P.primary, fill: P.surface }) },
                { f: q + t.income.ref, v: t.income.value, s: money() },
                { f: q + t.allocated.ref, v: t.allocated.value, s: money() },
                { f: q + t.spent.ref, v: t.spent.value, s: money() },
                { f: `IF(D${n}=0,"",E${n}/D${n})`, v: ratio(t.spent.value, t.allocated.value), s: XL.st({ fill: P.amtTint, numFmt: XL.PCT, h: "right", sz: 9, color: P.muted }) },
                { f: `D${n}-E${n}`, v: round2(t.allocated.value - t.spent.value), s: money() },
                { f: `C${n}-D${n}`, v: round2(t.income.value - t.allocated.value), s: money() }
            ], 24);
        });
        const first = hr + 1, last = rows.length;
        cv.card(hr, last);
        if (count) {
            conditional.push({ ref: `F${first}:F${last}`, rules: XL.ratioRules(`F${first}`, opts.warnPercent) });
            conditional.push({ ref: `H${first}:H${last}`, rules: [XL.negative(`H${first}`)] });
        }
        cv.gap(14);
        const tr = rows.length + 1;
        const ts = o => XL.st(Object.assign({ b: true, color: "FFFFFF", fill: P.primary }, o));
        const range = c => count ? { f: `SUM(${c}${first}:${c}${last})` } : {};
        push([null,
            { v: "Celkem", s: ts({}) },
            Object.assign(range("C"), { v: sum.income, s: ts({ numFmt: XL.AMT, h: "right" }) }),
            Object.assign(range("D"), { v: sum.allocated, s: ts({ numFmt: XL.AMT, h: "right" }) }),
            Object.assign(range("E"), { v: sum.spent, s: ts({ numFmt: XL.AMT, h: "right" }) }),
            { f: `IF(D${tr}=0,"",E${tr}/D${tr})`, v: ratio(sum.spent, sum.allocated), s: ts({ numFmt: XL.PCT, h: "right", sz: 9 }) },
            { f: `D${tr}-E${tr}`, v: round2(sum.allocated - sum.spent), s: ts({ numFmt: XL.AMT, h: "right" }) },
            { f: `C${tr}-D${tr}`, v: round2(sum.income - sum.allocated), s: ts({ numFmt: XL.AMT, h: "right" }) }
        ], 28);
        conditional.push({ ref: `H${tr}`, rules: [XL.negative(`H${tr}`)] });
        cv.gap(16);
        push([null, { v: "Rozpočty jsou na dalších listech, názvy výše jsou odkazy. Čísla jsou vzorce navázané na listy rozpočtů.", s: XL.st({ sz: 9, i: true, color: P.muted, fill: P.bg }) }]);

        // souhrn nahoře
        const tail = rows.splice(kpiAt - 1).slice(5);
        cv.kpi([[1, 1], [2, 3], [4, 5], [6, 7]], [
            { label: "Zdroje celkem", value: { f: `C${tr}`, v: sum.income }, sub: { f: `D${tr}`, v: sum.allocated, numFmt: '"z toho alokováno "#,##0.00" Kč"' }, bar: { f: `IF(C${tr}=0,0,D${tr}/C${tr})`, v: ratio(sum.allocated, sum.income) || 0 } },
            { label: "K rozdělení", value: { f: `H${tr}`, v: round2(sum.income - sum.allocated) }, negative: true, sub: { f: `C${tr}`, v: sum.income, numFmt: '"zbývá alokovat ze "#,##0.00" Kč"' } },
            { label: "Vyčerpáno", value: { f: `E${tr}`, v: sum.spent }, sub: { f: `IF(C${tr}=0,"",E${tr}/C${tr})`, v: ratio(sum.spent, sum.income), numFmt: '0 %" zdrojů"' }, bar: { f: `IF(C${tr}=0,0,E${tr}/C${tr})`, v: ratio(sum.spent, sum.income) || 0 } },
            { label: "Zbývá dočerpat", value: { f: `C${tr}-E${tr}`, v: round2(sum.income - sum.spent) }, negative: true, sub: { f: `IF(C${tr}=0,"",(C${tr}-E${tr})/C${tr})`, v: ratio(sum.income - sum.spent, sum.income), numFmt: '0 %" zdrojů"' }, bar: { f: `IF(C${tr}=0,0,(C${tr}-E${tr})/C${tr})`, v: ratio(sum.income - sum.spent, sum.income) || 0 } }
        ]);
        tail.forEach(r => rows.push(r));

        return {
            name: opts.name || "Přehled",
            rows,
            widths: [2.5, 30, 18, 18, 18, 10, 18, 18, 2.5],
            heights: cv.heights,
            merges: cv.merges,
            background: P.bg,
            gridLines: false,
            conditional,
            print: { landscape: true, fitWidth: true, header: sheetHeader(opts), footer: "strana &P z &N" }
        };
    }

    /**
     * Listy sešitu: u více rozpočtů nejdřív Přehled, pak list za každý rozpočet. views: [{ budget, hiddenOf, mutedIncome }];
     * sheetNames = XlsxWriter.sheetNames (jedinečné platné názvy listů, aby na ně vzorce v Přehledu sedily).
     *   opts: { title, date, warnPercent, overview: true|false (výchozí: víc než jeden rozpočet) }
     */
    function workbookSheets(views, year, sheetNames, opts) {
        opts = opts || {};
        const withOverview = opts.overview !== undefined ? opts.overview : views.length > 1;
        const sheets = views.map(v => budgetToSheet(v.budget, year, v.hiddenOf, Object.assign({}, opts, { mutedIncome: !!v.mutedIncome })));
        const names = sheetNames((withOverview ? ["Přehled"] : []).concat(sheets.map(s => s.name)));
        const own = withOverview ? names.slice(1) : names;
        sheets.forEach((s, i) => { s.name = own[i]; });
        if (!withOverview) return sheets;
        const ov = overviewSheet(sheets.map((s, i) => ({ sheet: s.name, title: views[i].budget.name || views[i].budget.code, totals: s.totals })), year,
            Object.assign({}, opts, { name: names[0] }));
        return [ov].concat(sheets);
    }

    // ------------------------------------------------------------ ukázková data

    /** Ukázková struktura (smyšlené částky) pro první spuštění. */
    function sampleState(year) {
        year = year || new Date().getFullYear();
        const state = createState();
        addYear(state, year);
        const defs = [["REPRE", "Reprezentace"], ["MLADEZ", "Mládež"], ["SVAZ", "Svaz"]];
        defs.forEach(([code, name]) => {
            const b = addBudget(state, year, code, name);
            // příjmy první: naplánované výdaje nesmí přesáhnout příjmy
            const i1 = addChapter(b, KIND.INCOME, null, { name: "Dotace" });
            const dot = addItem(b, i1.id, { name: "Státní dotace", allocated: 700000 }).id;
            const i2 = addChapter(b, KIND.INCOME, null, { name: "Ostatní zdroje" });
            const vl = addItem(b, i2.id, { name: "Startovné, příspěvky", allocated: 270000 }).id;
            const src = (d, v) => v ? { [dot]: d, [vl]: v } : { [dot]: d }; // čerpání po zdrojích
            const c1 = addChapter(b, KIND.EXPENSE, null, { name: "Výdaje na zaměstnance" });
            addItem(b, c1.id, { name: "Mzdy a dohody", allocated: 400000, spent: 120000, sources: src(120000) });
            addItem(b, c1.id, { name: "Povinné odvody zaměstnavatele", allocated: 120000, spent: 36000, sources: src(36000) });
            const c2 = addChapter(b, KIND.EXPENSE, null, { name: "Služby" });
            addItem(b, c2.id, { name: "Ubytování, stravování", allocated: 60000, spent: 15000, sources: src(5000, 10000) });
            addItem(b, c2.id, { name: "Cestovné, jízdní výdaje", allocated: 30000, spent: 28000, sources: src(18000, 10000), note: "Téměř vyčerpáno" });
            addItem(b, c2.id, { name: "Telefony, poštovné, internet", allocated: 20000, spent: 6000, sources: src(6000) });
            const c3 = addChapter(b, KIND.EXPENSE, null, { name: "Sportovní akce" });
            const term = addColumn(b, c3.id, { name: "Termín", type: "text" });
            const place = addColumn(b, c3.id, { name: "Místo", type: "text" });
            addItem(b, c3.id, { name: "Soustředění", allocated: 80000, spent: 0, extra: { [term.id]: "červen", [place.id]: "Praha" } });
            const c4 = addChapter(b, KIND.EXPENSE, c3.id, { name: "Mezinárodní závody" });
            addItem(b, c4.id, { name: "Mistrovství Evropy", allocated: 150000, spent: 40000, sources: src(20000, 20000), extra: { [term.id]: "září", [place.id]: "zahraničí" } });
            addItem(b, c4.id, { name: "Světový pohár", allocated: 90000, spent: 0, extra: { [term.id]: "listopad" } });
        });
        return state;
    }

    // ------------------------------------------------------------ historie změn (databázový režim)

    /** Sloupec tabulky, kterého se záznam historie týká ('allocated' | 'spent' | 'note' | id sloupce), nebo null. */
    function historyColumn(entry) {
        if (entry && entry.entity === "column") return entry.entity_id; // změna samotného sloupce
        const f = entry && entry.field;
        if (!f) return null;
        if (f === "allocated" || f === "spent" || f === "note") return f;
        if (f.startsWith("source:")) return "spent";
        if (f.startsWith("extra:")) return f.slice(6);
        return null;
    }

    /** Smí uživatel s danými právy hlavní kapitoly záznam vidět? (skryté sloupce, čerpání po zdrojích) */
    function historyVisible(entry, rights) {
        const r = rights || FULL_RIGHTS;
        const col = historyColumn(entry);
        if (col && r.hidden && r.hidden.has(col)) return false;
        if (entry.field && entry.field.startsWith("source:") && !canViewSpending(r)) return false;
        return true;
    }

    /** Filtry historie: částky (alokováno/vyčerpáno, čerpání ze zdrojů), kapitoly a položky (vznik, smazání, přesun, přejmenování), ostatní. */
    const HISTORY_FILTERS = ["amounts", "structure", "other"];
    const HISTORY_FILTER_TABS = ["new", "budget", "all"];

    /** Do kterého filtru historie záznam patří: "amounts" | "structure" | "other". */
    function historyCategory(entry) {
        const e = entry || {};
        const f = e.field || "";
        if (e.action === "export") return "other"; // tisk / PDF a export do Excelu
        if (e.entity === "item" && (f === "allocated" || f === "spent" || f.startsWith("source:"))) return "amounts";
        if (e.entity === "item" || e.entity === "chapter") {
            if (e.action === "insert" || e.action === "delete" || e.action === "move") return "structure";
            if (e.entity === "chapter" && e.action === "update" && (!f || f === "name")) return "structure";
            if (f === "name") return "structure";
        }
        return "other";
    }

    /**
     * Export celého roku zapíše do historie záznam ke každému rozpočtu (stejný čas, autor a druh). Pro výpis je sloučí
     * do jednoho záznamu s polem budgetNames (názvy rozpočtů) a count; ostatní záznamy nechá beze změny.
     */
    function groupHistoryExports(entries) {
        const out = [];
        (entries || []).forEach(e => {
            const prev = out[out.length - 1];
            const year = x => x && x.action === "export" && x.detail === "year";
            if (year(e) && year(prev) && prev.at === e.at && prev.field === e.field && prev.user_id === e.user_id) {
                prev.budgetNames.push(e.entity_name || "");
                prev.count++;
                return;
            }
            out.push(year(e) ? Object.assign({}, e, { budgetNames: [e.entity_name || ""], count: 1 }) : e);
        });
        return out;
    }

    /** Projde záznam zaškrtnutými filtry (pole kategorií)? */
    function historyMatches(entry, filters) {
        return !!filters && filters.indexOf(historyCategory(entry)) >= 0;
    }

    /** Pole formuláře položky, do kterého jde záznam vrátit (název pole), nebo null. */
    function historyFormField(entry) {
        if (!entry || entry.entity !== "item" || entry.action !== "update") return null;
        const f = entry.field || "";
        if (f === "name" || f === "allocated" || f === "spent" || f === "note") return f;
        if (f.startsWith("extra:")) return "x_" + f.slice(6);
        if (f.startsWith("source:")) return "src_" + f.slice(7);
        return null;
    }

    // ------------------------------------------------------------ nastavení aplikace (Administrace → Nastavení)

    const THEME_VALUES = ["system", "light", "dark"];
    const APP_SETTINGS_DEFAULTS = Object.freeze({
        orgName: "ČSMP", warnPercent: 90, adminContact: "", announcement: "", announcementAt: null,
        idleMinutes: 0, defaultTheme: "system", notifyBatchMinutes: 10, passwordReset: false, updatedAt: null, updatedBy: null
    });

    /** Řádek app_settings (nebo uložená kopie) → úplné a ověřené nastavení; chybějící/neplatné hodnoty = výchozí. */
    function normalizeAppSettings(raw) {
        const d = APP_SETTINGS_DEFAULTS;
        const r = raw && typeof raw === "object" ? raw : {};
        const pick = (a, b) => r[a] !== undefined ? r[a] : r[b];
        const str = (v, max, def) => typeof v === "string" ? v.trim().slice(0, max) : def;
        const int = (v, lo, hi, def) => { const n = Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : def; };
        const theme = pick("defaultTheme", "default_theme");
        return {
            orgName: str(pick("orgName", "org_name"), 60, d.orgName),
            warnPercent: int(pick("warnPercent", "warn_percent"), 1, 100, d.warnPercent),
            adminContact: str(pick("adminContact", "admin_contact"), 200, d.adminContact),
            announcement: str(pick("announcement", "announcement"), 1000, d.announcement),
            announcementAt: pick("announcementAt", "announcement_at") || null,
            idleMinutes: int(pick("idleMinutes", "idle_minutes"), 0, 1440, d.idleMinutes),
            defaultTheme: THEME_VALUES.indexOf(theme) >= 0 ? theme : d.defaultTheme,
            notifyBatchMinutes: int(pick("notifyBatchMinutes", "notify_batch_minutes"), 1, 1440, d.notifyBatchMinutes),
            passwordReset: pick("passwordReset", "password_reset") === true,
            updatedAt: pick("updatedAt", "updated_at") || null,
            updatedBy: pick("updatedBy", "updated_by") || null
        };
    }

    /** Název aplikace podle nastavení: „Rozpočet ČSMP“, bez názvu organizace jen „Rozpočet“. */
    function appTitle(settings) {
        const org = settings && settings.orgName ? String(settings.orgName).trim() : "";
        return org ? "Rozpočet " + org : "Rozpočet";
    }

    /**
     * Barva ukazatele čerpání: "over" (nad 100 %, červená), "full" (přesně 100 %, zelená),
     * "warn" (od warnPercent %, oranžová) nebo "" (běžná). Bez rozpočtu a s čerpáním = "over".
     */
    function ratioLevel(spent, allocated, warnPercent) {
        spent = Number(spent) || 0;
        allocated = Number(allocated) || 0;
        if (!allocated) return spent > 0 ? "over" : "";
        const ratio = spent / allocated;
        if (ratio > 1 + 1e-9) return "over";
        if (Math.abs(ratio - 1) < 1e-9) return "full";
        const warn = Number(warnPercent);
        if (warn > 0 && warn < 100 && ratio * 100 >= warn - 1e-9) return "warn";
        return "";
    }

    // ------------------------------------------------------------ osobní nastavení uživatele (migrace 023)

    // Hustota řádků: "normal" = Velké, "compact" = Normální, "dense" = Kompaktní (o třetinu nižší řádky).
    // Uložené hodnoty se po přejmenování voleb (2026-12) nezměnily, aby uživatelům zůstal stejný vzhled.
    const PREF_DENSITIES = ["normal", "compact", "dense"];
    const PREF_HIDDEN_KEYS = ["allocated", "spent", "remaining", "note"]; // + "col:<název sloupce>"
    const PREFS_DEFAULTS = Object.freeze({
        start: "overview", startV: 2, startYear: null, startBudget: null, lastYear: null, lastBudget: null,
        expand: "last", density: "normal", editMode: false, tourDone: false, collapsed: {}, hidden: {}, historyFilters: {}
    });
    const PREFS_MAX_BUDGETS = 60; // kolik rozpočtů si pamatuje sbalení kapitol (nejstarší se zapomínají)

    /**
     * Osobní nastavení (app_users.prefs nebo kopie v prohlížeči) → úplné a ověřené.
     * start: "overview" (Přehled aktuálního roku, výchozí), "last" (naposledy otevřený) nebo "fixed" (pevný rok a rozpočet);
     * startV: verze volby startu – do 2026-12 bylo výchozí "last" a ukládalo se všem, takže "last" bez startV = nikdo
     * nevolil a platí nový výchozí Přehled roku;
     * startYear: číslo roku nebo "current" (aktuální kalendářní rok); expand: "last" (pamatovat si z minula),
     * "all" nebo "main"; collapsed: { idRozpočtu: [id kapitol] } (ukládá se jen při "last");
     * hidden: { "rok:KÓD": [klíče skrytých sloupců] } – pro rozpočet v konkrétním roce;
     * historyFilters: { new|budget|all: [zaškrtnuté filtry historie] } – chybějící záložka = vše zaškrtnuté;
     * editMode: true = režim úprav (tlačítka přidání kapitol, podkapitol a položek), výchozí false = režim zobrazení.
     */
    function normalizePrefs(raw) {
        const d = PREFS_DEFAULTS;
        const r = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
        const year = v => v === "current" ? v : (Number.isInteger(v) && v >= 1900 && v <= 3000 ? v : null);
        const code = v => typeof v === "string" && /^[A-Z0-9_-]{1,20}$/.test(v) ? v : null;
        const ids = v => Array.isArray(v) ? v.filter(x => typeof x === "string" && x.length <= 64).slice(0, 2000) : [];
        const map = (v, keyOk, valOk) => {
            const out = {};
            if (v && typeof v === "object" && !Array.isArray(v)) Object.keys(v).forEach(k => { if (keyOk(k)) out[k] = valOk(v[k]); });
            return out;
        };
        const collapsed = map(r.collapsed, k => k.length <= 64, ids);
        const keys = Object.keys(collapsed);
        keys.slice(0, Math.max(0, keys.length - PREFS_MAX_BUDGETS)).forEach(k => { delete collapsed[k]; });
        const hidden = map(r.hidden, k => /^\d{4}:[A-Z0-9_-]{1,20}$/.test(k), v => ids(v).filter(k => PREF_HIDDEN_KEYS.indexOf(k) >= 0 || /^col:.{1,200}$/.test(k)));
        Object.keys(hidden).forEach(k => { if (!hidden[k].length) delete hidden[k]; });
        const historyFilters = map(r.historyFilters, k => HISTORY_FILTER_TABS.indexOf(k) >= 0 && Array.isArray(r.historyFilters[k]),
            v => HISTORY_FILTERS.filter(x => v.indexOf(x) >= 0));
        return {
            start: r.start === "fixed" ? "fixed" : (r.start === "last" && r.startV >= 2 ? "last" : d.start),
            startV: d.startV,
            startYear: year(r.startYear),
            startBudget: code(r.startBudget),
            lastYear: year(r.lastYear) === "current" ? null : year(r.lastYear),
            lastBudget: code(r.lastBudget),
            expand: r.expand === "main" || r.expand === "all" ? r.expand : d.expand,
            density: PREF_DENSITIES.indexOf(r.density) >= 0 ? r.density : d.density,
            editMode: r.editMode === true,
            tourDone: r.tourDone === true, // úvodní průvodce už proběhl (nebo ho uživatel přeskočil)
            collapsed, hidden, historyFilters
        };
    }

    // ------------------------------------------------------------ upozornění (Nastavení → Notifikace, migrace 037)

    const NOTIFY_EVENTS = [
        { key: "changes", label: "Změny ve sledovaných rozpočtech a kapitolách" },
        { key: "spending", label: "Čerpání položky nebo zdroje přes práh" },
        { key: "new", label: "Nový rok nebo rozpočet" },
        { key: "backup", label: "Neúspěšná noční záloha", admin: true },
        { key: "integrity", label: "Nový nález noční kontroly dat", admin: true }
    ];
    const NOTIFY_CHANNELS = ["email", "push"];
    const NOTIFY_DAYS = ["Po", "Út", "St", "Čt", "Pá", "So", "Ne"]; // 1 = pondělí (ISO)
    const NOTIFY_DEFAULT_THRESHOLDS = [80, 100];

    /** Prahy čerpání z textu („80, 100“): celá čísla 1–1000 %, nejvýš 5, vzestupně. */
    function parseThresholds(text) {
        const out = [];
        String(text || "").split(/[^0-9]+/).forEach(x => {
            const n = parseInt(x, 10);
            if (n >= 1 && n <= 1000 && out.indexOf(n) < 0) out.push(n);
        });
        return out.sort((a, b) => a - b).slice(0, 5);
    }

    /** Nastavení upozornění v bezpečném tvaru (ukládá se do app_users.notify). */
    function normalizeNotify(raw) {
        const r = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
        const ev = r.events && typeof r.events === "object" ? r.events : {};
        const events = {};
        NOTIFY_EVENTS.forEach(e => {
            const list = Array.isArray(ev[e.key]) ? NOTIFY_CHANNELS.filter(c => ev[e.key].indexOf(c) >= 0) : [];
            if (list.length) events[e.key] = list;
        });
        const f = r.follow && typeof r.follow === "object" ? r.follow : {};
        const strings = (v, re, max) => Array.isArray(v)
            ? v.filter((x, i) => typeof x === "string" && re.test(x) && v.indexOf(x) === i).slice(0, max) : [];
        const em = r.email && typeof r.email === "object" ? r.email : {};
        const days = Array.isArray(em.days) ? [1, 2, 3, 4, 5, 6, 7].filter(d => em.days.indexOf(d) >= 0) : [1, 2, 3, 4, 5];
        return {
            events,
            follow: {
                all: f.all === true,
                budgets: strings(f.budgets, /^[A-Z0-9_-]{1,20}$/, 200),
                chapters: strings(f.chapters, /^[0-9a-f-]{36}$/i, 500)
            },
            thresholds: Array.isArray(r.thresholds) ? parseThresholds(r.thresholds.join(",")) : NOTIFY_DEFAULT_THRESHOLDS.slice(),
            email: {
                mode: em.mode === "digest" ? "digest" : "instant",
                time: typeof em.time === "string" && /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(em.time) ? em.time : "07:00",
                days
            }
        };
    }

    /**
     * Co se otevře po přihlášení (bez odkazu v adrese): { view, year, budget } (null = nechat na aplikaci).
     * view "overview" = Přehled roku: aktuální kalendářní rok, a když ještě není založený, nejnovější rok (years = čísla
     * dostupných roků; bez nich nowYear a o náhradě rozhodne aplikace).
     */
    function startTarget(prefs, nowYear, years) {
        const p = normalizePrefs(prefs);
        if (p.start === "overview") {
            const list = Array.isArray(years) ? years.filter(Number.isInteger) : [];
            const year = !list.length || list.indexOf(nowYear) >= 0 ? nowYear : Math.max.apply(null, list);
            return { view: "overview", year, budget: p.lastBudget };
        }
        if (p.start === "fixed" && (p.startYear || p.startBudget)) {
            return { view: "budget", year: p.startYear === "current" ? nowYear : p.startYear, budget: p.startBudget };
        }
        return { view: null, year: p.lastYear, budget: p.lastBudget };
    }

    /** Výchozí sbalené kapitoly rozpočtu: "main" = sbalené hlavní kapitoly (vidět jen ony), jinak nic sbaleného. */
    function defaultCollapsed(budget, expand) {
        const out = [];
        if (budget && expand === "main") walkChapters(budget, (ch, info) => { if (info.depth === 1) out.push(ch.id); });
        return out;
    }

    /** Nastaví sbalení kapitoly v rozpočtu (klíč = id rozpočtu); první změna v rozpočtu vychází z výchozího rozbalení. Mění prefs. */
    function setChapterCollapsed(prefs, budget, chapterId, collapsed, key) {
        key = key || budget.id; // lokálně rozpočty id nemají – aplikace předá „rok:KÓD“
        const current = prefs.collapsed[key] || defaultCollapsed(budget, prefs.expand);
        const next = current.filter(id => id !== chapterId);
        if (collapsed && chapterId) next.push(chapterId);
        delete prefs.collapsed[key]; // naposledy změněný rozpočet na konec (zapomínají se nejstarší)
        prefs.collapsed[key] = next;
        const keys = Object.keys(prefs.collapsed);
        keys.slice(0, Math.max(0, keys.length - PREFS_MAX_BUDGETS)).forEach(k => { delete prefs.collapsed[k]; });
        return prefs;
    }

    // ------------------------------------------------------------ přehled celého roku

    /** Číslo změny proti minulému roku: { diff, pct } (pct = null, když loni nic nebylo). */
    function yearChange(cur, prev) {
        const diff = round2((cur || 0) - (prev || 0));
        return { diff, pct: prev ? Math.round(diff / Math.abs(prev) * 1000) / 10 : null };
    }

    function nameKey(s) { return String(s || "").trim().toLocaleLowerCase("cs"); }

    /** Součty jedné strany (výdaje/příjmy) rozpočtu: { allocated, spent } z hlavních kapitol. */
    function sideTotals(budget, kind) {
        const t = kindTotals(budget, kind);
        return { allocated: round2(t.allocated), spent: round2(t.spent) };
    }

    /**
     * Přehled celého roku: souhrn všech rozpočtů roku a srovnání s minulým rokem.
     * Rozpočty se párují podle (skrytého) kódu, který je napříč roky stejný; hlavní kapitoly podle druhu a názvu.
     * budgets / prevBudgets = rozpočty, ke kterým má uživatel přístup (prevBudgets null = bez srovnání).
     * Vrací { rows: [{ code, name, cur, prev, onlyPrev, chapters }], total: { cur, prev }, hasPrev }, kde
     * cur/prev = { income: {allocated, spent}, expense: {allocated, spent} } (prev null, když rozpočet loni nebyl).
     */
    function yearOverview(budgets, prevBudgets) {
        const hasPrev = Array.isArray(prevBudgets);
        const prevByCode = new Map((prevBudgets || []).map(b => [b.code, b]));
        const sides = b => b ? { income: sideTotals(b, KIND.INCOME), expense: sideTotals(b, KIND.EXPENSE) } : null;
        const chapterRows = (b, p) => {
            const out = [];
            [KIND.EXPENSE, KIND.INCOME].forEach(kind => {
                const prevRoots = new Map();
                (p ? p[kind] : []).forEach(ch => { const k = nameKey(ch.name); if (!prevRoots.has(k)) prevRoots.set(k, ch); });
                const used = new Set();
                (b ? b[kind] : []).forEach(ch => {
                    const k = nameKey(ch.name);
                    const pc = used.has(k) ? null : prevRoots.get(k) || null;
                    if (pc) used.add(k);
                    const t = chapterTotals(ch);
                    const pt = pc ? chapterTotals(pc) : null;
                    out.push({ kind, name: ch.name, cur: { allocated: round2(t.allocated), spent: round2(t.spent) },
                        prev: pt ? { allocated: round2(pt.allocated), spent: round2(pt.spent) } : null, onlyPrev: false });
                });
                prevRoots.forEach((pc, k) => {
                    if (used.has(k) || !b) return;
                    const pt = chapterTotals(pc);
                    out.push({ kind, name: pc.name, cur: { allocated: 0, spent: 0 },
                        prev: { allocated: round2(pt.allocated), spent: round2(pt.spent) }, onlyPrev: true });
                });
            });
            return out;
        };
        const rows = (budgets || []).map(b => {
            const p = prevByCode.get(b.code) || null;
            let overItems = 0;
            b[KIND.EXPENSE].forEach(root => forEachItem(root, it => { if (isOverspent(KIND.EXPENSE, it.allocated, it.spent)) overItems++; }));
            return { code: b.code, name: b.name, cur: sides(b), prev: sides(p), onlyPrev: false, chapters: chapterRows(b, p), overItems };
        });
        const curCodes = new Set((budgets || []).map(b => b.code));
        (prevBudgets || []).forEach(p => {
            if (curCodes.has(p.code)) return;
            const zero = { income: { allocated: 0, spent: 0 }, expense: { allocated: 0, spent: 0 } };
            rows.push({ code: p.code, name: p.name, cur: zero, prev: sides(p), onlyPrev: true, chapters: [] });
        });
        const sum = (list, pick) => {
            const t = { income: { allocated: 0, spent: 0 }, expense: { allocated: 0, spent: 0 } };
            list.forEach(r => {
                const v = pick(r);
                if (!v) return;
                ["income", "expense"].forEach(k => { t[k].allocated = round2(t[k].allocated + v[k].allocated); t[k].spent = round2(t[k].spent + v[k].spent); });
            });
            return t;
        };
        return { rows, hasPrev, total: { cur: sum(rows, r => r.cur), prev: hasPrev ? sum(rows, r => r.prev) : null } };
    }

    /**
     * Upozornění přehledu roku („Na co se podívat“), nejdřív závažná (level "over"), pak informace ("info"):
     *  overChapter – hlavní kapitola výdajů je přečerpaná (vyčerpáno > alokováno), amount = o kolik;
     *  overItems   – přečerpané položky v rozpočtu, kde žádná hlavní kapitola přečerpaná není (count);
     *  overPlan    – alokováno na výdaje víc, než jsou příjmy (amount = o kolik);
     *  unallocated – část příjmů ještě není alokovaná (amount);
     *  new / gone  – rozpočet loni nebyl / letos už není.
     */
    function overviewAlerts(o) {
        const over = [], info = [];
        o.rows.forEach(r => {
            if (r.onlyPrev) { if (o.hasPrev) info.push({ level: "info", type: "gone", code: r.code, budget: r.name }); return; }
            const chapters = r.chapters.filter(c => c.kind === KIND.EXPENSE && !c.onlyPrev && isOverspent(KIND.EXPENSE, c.cur.allocated, c.cur.spent));
            chapters.forEach(c => over.push({ level: "over", type: "overChapter", code: r.code, budget: r.name, chapter: c.name,
                allocated: c.cur.allocated, spent: c.cur.spent, amount: round2(c.cur.spent - c.cur.allocated) }));
            if (!chapters.length && r.overItems) over.push({ level: "over", type: "overItems", code: r.code, budget: r.name, count: r.overItems });
            const free = round2(r.cur.income.allocated - r.cur.expense.allocated);
            if (free < 0) over.push({ level: "over", type: "overPlan", code: r.code, budget: r.name, amount: -free });
            else if (free > 0) info.push({ level: "info", type: "unallocated", code: r.code, budget: r.name, amount: free });
            if (o.hasPrev && !r.prev) info.push({ level: "info", type: "new", code: r.code, budget: r.name });
        });
        return over.concat(info);
    }

    /** Rok pro srovnání: nejbližší dřívější rok, který v aplikaci existuje (null = žádný). */
    function previousYear(state, year) {
        const earlier = state.years.map(y => y.year).filter(y => y < year);
        return earlier.length ? Math.max.apply(null, earlier) : null;
    }

    // ------------------------------------------------------------ hledání napříč rozpočty („Hledat všude“)

    /**
     * Najde v rozpočtech položky (název, poznámka, vlastní sloupce) a kapitoly (název) podle textu.
     * budgets = rozpočty, které uživatel vidí (databáze jiné nevydá). opts.hiddenOf(budget, rootId) → Set
     * skrytých sloupců podle práv ("allocated", "spent", "note", id sloupce): ve skrytém se nehledá
     * a skrytá částka se ve výsledku nevrací. opts.limit = nejvýš tolik výsledků (total = kolik jich bylo).
     * Výsledek: { results: [{ budget, type: "item"|"chapter", id, kind, number, name, note, path,
     *   allocated, spent, over }], total }. allocated/spent = null, když je uživatel nevidí.
     */
    function searchBudgets(budgets, query, opts) {
        opts = opts || {};
        const q = String(query || "").trim().toLowerCase();
        const out = { results: [], total: 0 };
        if (!q) return out;
        const limit = opts.limit > 0 ? opts.limit : Infinity;
        const has = v => v !== null && v !== undefined && String(v).toLowerCase().indexOf(q) >= 0;
        // data a termíny se hledají i v zobrazené podobě („1. 3. 2026“), stejně jako v hledání v rozpočtu
        const shown = v => splitRange(v) ? formatRange(v) : /^\d{4}-\d{2}-\d{2}$/.test(String(v)) ? formatDate(v) : "";
        const push = r => { out.total++; if (out.results.length < limit) out.results.push(r); };
        (budgets || []).forEach(budget => {
            const paths = {};
            walkChapters(budget, (ch, info) => {
                const path = info.parent ? paths[info.parent.id].concat(info.parent.name) : [];
                paths[ch.id] = path;
                const hidden = (opts.hiddenOf && opts.hiddenOf(budget, info.root.id)) || new Set();
                const amounts = (a, s) => ({
                    allocated: hidden.has("allocated") ? null : a,
                    spent: hidden.has("spent") ? null : s,
                    over: !hidden.has("allocated") && !hidden.has("spent") && isOverspent(info.kind, a, s)
                });
                if (has(ch.name)) {
                    const t = chapterTotals(ch);
                    push(Object.assign({ budget, type: "chapter", id: ch.id, kind: info.kind, number: info.number,
                        name: ch.name, note: "", path }, amounts(t.allocated, t.spent)));
                }
                ch.items.forEach((it, index) => {
                    const extra = it.extra || {};
                    const hit = has(it.name) || (!hidden.has("note") && has(it.note))
                        || Object.keys(extra).some(k => !hidden.has(k) && (has(extra[k]) || has(shown(extra[k]))));
                    if (!hit) return;
                    push(Object.assign({ budget, type: "item", id: it.id, kind: info.kind, number: itemNumber(info, ch, index),
                        name: it.name, note: hidden.has("note") ? "" : it.note || "", path: path.concat(ch.name) },
                        amounts(Number(it.allocated) || 0, Number(it.spent) || 0)));
                });
            });
        });
        return out;
    }

    // ------------------------------------------------------------ odkazy (adresa stránky)

    /**
     * Adresa (část za #) pro to, co je otevřené. Rozpočet, kapitola a položka se zadávají stálým id
     * (v databázi uuid; lokálně kód rozpočtu), aby odkaz přežil přejmenování i přečíslování.
     * t = { view: "budget"|"overview"|"settings"|"admin", year, budget, item, chapter }.
     *   #/2026/<rozpočet>, #/2026/<rozpočet>/polozka/<id>, #/2026/<rozpočet>/kapitola/<id>,
     *   #/2026/prehled, #/2026 (jen rok), #/nastaveni, #/administrace
     * Stejný tvar skládá funkce notify-send pro odkazy v upozorněních.
     */
    function linkHash(t) {
        if (!t) return "";
        if (t.view === "settings") return "#/nastaveni";
        if (t.view === "admin") return "#/administrace";
        if (t.view === "help") return "#/napoveda";
        const year = t.year === null || t.year === undefined || t.year === "" ? NaN : Number(t.year);
        if (!Number.isInteger(year) || year < 1000 || year > 9999) return "";
        if (t.view === "overview") return "#/" + year + "/prehled";
        if (!t.budget) return "#/" + year;
        const at = "#/" + year + "/" + encodeURIComponent(String(t.budget));
        if (t.item) return at + "/polozka/" + encodeURIComponent(String(t.item));
        if (t.chapter) return at + "/kapitola/" + encodeURIComponent(String(t.chapter));
        return at;
    }

    /** Opak linkHash; null = adresa není odkaz aplikace (např. #access_token=… z obnovy hesla). */
    function parseLink(hash) {
        const h = String(hash || "");
        if (h.indexOf("#/") !== 0) return null;
        let parts;
        try {
            parts = h.slice(2).split(/[?#]/)[0].split("/").filter(x => x !== "").map(decodeURIComponent);
        } catch (e) {
            return null;
        }
        if (parts[0] === "nastaveni" && parts.length === 1) return { view: "settings" };
        if (parts[0] === "administrace" && parts.length === 1) return { view: "admin" };
        if (parts[0] === "napoveda" && parts.length === 1) return { view: "help" };
        if (!/^\d{4}$/.test(parts[0] || "")) return null;
        const year = Number(parts[0]);
        if (parts.length === 1) return { view: "budget", year, budget: null };
        if (parts[1] === "prehled" && parts.length === 2) return { view: "overview", year };
        const out = { view: "budget", year, budget: parts[1] };
        if (parts.length === 4 && parts[2] === "polozka") out.item = parts[3];
        else if (parts.length === 4 && parts[2] === "kapitola") out.chapter = parts[3];
        else if (parts.length !== 2) return null;
        return out;
    }

    // ------------------------------------------------------------ vývoj čerpání v průběhu roku

    /**
     * Vývoj čerpání výdajů po měsících, sestavený z historie změn (change_log).
     * budgets = rozpočty roku (aktuální stav), entries = záznamy historie výdajů těchto rozpočtů
     * ({ at, budget_id, entity, entity_id, chapter_id, root_id, action, field, old_value, new_value }),
     * year = rok rozpočtů, now = aktuální čas (Date; měsíce po něm se nekreslí).
     *
     * Postup: u každé položky se z historie pozná, kdy vznikla, kdy zanikla a jak se jí měnilo alokováno
     * a vyčerpáno. Hodnota k danému okamžiku = nová hodnota poslední změny do té doby; před první změnou
     * její stará hodnota; položka bez změn má celou dobu dnešní hodnotu. Smazaná položka (i se smazanou
     * kapitolou) se počítá jen do smazání. Změny po konci roku se připíšou prosinci (dočerpání a opravy),
     * takže konec grafu vždy odpovídá dnešnímu stavu.
     *
     * Vrací { start, months, byBudget: { id: { start, months } }, lastMonth }: start = stav k 1. lednu,
     * months = [{ month: 1–12, x (poloha 0–12), allocated, spent, pace } | null…] ke konci měsíce (aktuální měsíc = dnešní stav),
     * pace = rovnoměrné čerpání (alokováno × uplynulá část roku); null = měsíc, který ještě nenastal.
     */
    function spendingTimeline(budgets, entries, year, now) {
        const nowMs = (now instanceof Date ? now : new Date()).getTime();
        const ms = v => typeof v === "number" ? v : new Date(v).getTime();
        // konec měsíce m (1–12) v místním čase; prosinec bez omezení (změny po konci roku patří ještě do roku)
        const monthEnd = m => m === 12 ? Infinity : new Date(year, m, 1).getTime();
        const lastMonth = (() => {
            const startNext = new Date(year + 1, 0, 1).getTime();
            if (nowMs >= startNext) return 12;
            if (nowMs < new Date(year, 0, 1).getTime()) return 0;
            return new Date(nowMs).getMonth() + 1;
        })();
        // poloha bodu na ose (0 = 1. ledna, 12 = konec roku); aktuální měsíc končí dneškem
        const posOf = m => {
            if (m < lastMonth || nowMs >= new Date(year + 1, 0, 1).getTime()) return m;
            const a = new Date(year, m - 1, 1).getTime(), z = new Date(year, m, 1).getTime();
            return Math.round((m - 1 + Math.min(1, Math.max(0, (nowMs - a) / (z - a)))) * 1000) / 1000;
        };
        const byBudget = {};
        const byBudgetEntries = new Map();
        (entries || []).forEach(e => {
            if (!byBudgetEntries.has(e.budget_id)) byBudgetEntries.set(e.budget_id, []);
            byBudgetEntries.get(e.budget_id).push(e);
        });
        const totals = { start: { month: 0, x: 0, allocated: 0, spent: 0, pace: 0 }, months: [] };
        for (let m = 1; m <= 12; m++) totals.months.push(m <= lastMonth ? { month: m, allocated: 0, spent: 0, pace: 0 } : null);

        (budgets || []).forEach(b => {
            const list = (byBudgetEntries.get(b.id) || []).slice()
                .sort((x, y) => ms(x.at) - ms(y.at) || (Number(x.id) || 0) - (Number(y.id) || 0));
            // dnešní položky výdajů
            const current = new Map();
            const walk = ch => { ch.items.forEach(it => current.set(String(it.id), it)); ch.children.forEach(walk); };
            (b[KIND.EXPENSE] || []).forEach(walk);
            // kdy byla smazána která kapitola
            const chapterGone = new Map();
            list.forEach(e => { if (e.entity === "chapter" && e.action === "delete") chapterGone.set(String(e.entity_id), ms(e.at)); });
            // záznamy položek
            const logs = new Map();
            list.forEach(e => {
                if (e.entity !== "item") return;
                const id = String(e.entity_id);
                if (!logs.has(id)) logs.set(id, []);
                logs.get(id).push(e);
            });
            const ids = new Set([...current.keys(), ...logs.keys()]);
            const lives = [];
            ids.forEach(id => {
                const log = logs.get(id) || [];
                const cur = current.get(id) || null;
                const ins = log.find(e => e.action === "insert");
                const del = cur ? null : log.slice().reverse().find(e => e.action === "delete");
                let end = Infinity;
                if (!cur) {
                    if (del) end = ms(del.at);
                    else {
                        // smazána s kapitolou: čas smazání její kapitoly (nebo hlavní kapitoly), jinak poslední záznam
                        const last = log[log.length - 1];
                        const gone = last && (chapterGone.get(String(last.chapter_id)) || chapterGone.get(String(last.root_id)));
                        end = gone || (last ? ms(last.at) : -Infinity);
                    }
                }
                const field = f => log.filter(e => e.field === f && e.action === "update")
                    .map(e => ({ at: ms(e.at), old: toNumber(e.old_value), val: toNumber(e.new_value) }));
                lives.push({
                    cur: !!cur, start: ins ? ms(ins.at) : -Infinity, end,
                    allocated: { changes: field("allocated"), now: cur ? cur.allocated : 0 },
                    spent: { changes: field("spent"), now: cur ? cur.spent : 0 }
                });
            });
            // hodnota k okamžiku t; po poslední zaznamenané změně dnešní hodnota (u existující položky)
            const valueAt = (f, t, cur) => {
                const n = f.changes.length;
                if (!n || f.changes[n - 1].at < t) return cur || !n ? f.now : f.changes[n - 1].val;
                let v = f.changes[0].old;
                for (const c of f.changes) { if (c.at < t) v = c.val; else break; }
                return v;
            };
            const stateAt = t => {
                let allocated = 0, spent = 0;
                lives.forEach(l => {
                    if (!(l.start < t && t <= l.end)) return; // položka v tu dobu neexistovala
                    allocated += valueAt(l.allocated, t, l.cur);
                    spent += valueAt(l.spent, t, l.cur);
                });
                return { allocated: round2(allocated), spent: round2(spent) };
            };
            const months = [];
            const start = lastMonth ? Object.assign({ month: 0, x: 0, pace: 0 }, stateAt(new Date(year, 0, 1).getTime())) : null;
            if (start) { totals.start.allocated = round2(totals.start.allocated + start.allocated); totals.start.spent = round2(totals.start.spent + start.spent); }
            for (let m = 1; m <= 12; m++) {
                if (m > lastMonth) { months.push(null); continue; }
                const { allocated, spent } = stateAt(monthEnd(m));
                const pt = { month: m, x: posOf(m), allocated, spent, pace: round2(allocated * posOf(m) / 12) };
                months.push(pt);
                const tot = totals.months[m - 1];
                tot.allocated = round2(tot.allocated + allocated);
                tot.spent = round2(tot.spent + spent);
                tot.x = pt.x;
                tot.pace = round2(tot.allocated * pt.x / 12);
            }
            byBudget[b.id] = { start, months };
        });
        return { start: lastMonth ? totals.start : null, months: totals.months, byBudget, lastMonth };
    }

    // ------------------------------------------------------------ stav rozpočtu k datu

    /** Konec zvoleného dne (místní čas) = začátek dne následujícího; date = "RRRR-MM-DD". */
    function asOfLimit(date) {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ""));
        if (!m) return NaN;
        return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + 1).getTime();
    }

    /** „30. 6. 2026“ z "2026-06-30". */
    function formatAsOf(date) {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ""));
        return m ? Number(m[3]) + ". " + Number(m[2]) + ". " + m[1] : "";
    }

    /**
     * Stav rozpočtu ke konci dne date ("RRRR-MM-DD"), dopočtený z historie změn (migrace 015, zálohy 055).
     * budget = dnešní stav (nemění se), history = { entries (od nejstaršího), shift, created_at } z budget_history_state().
     * Od dnešního stavu se v opačném pořadí vrátí každá změna provedená po zvoleném dni: hodnoty položek
     * (stará hodnota), přidání (odebere se), smazání (vrátí se ze zálohy, bez zálohy s posledními známými
     * hodnotami), přesuny, kapitoly, sloupce a zamčení. Vyčerpáno zdrojů = dnešní − posun čerpání (history.shift).
     * Pořadí se v historii nezaznamenává – položky stojí v dnešním pořadí, vrácené na svém původním místě.
     *
     * Vrací kopii rozpočtu s údaji asOf = date a asOfInfo = { changes (počet vrácených změn), approx (položky
     * a kapitoly bez úplných údajů), notYet (rozpočet k tomu dni ještě neexistoval), from (první záznam historie) }.
     */
    function budgetAsOf(budget, history, date) {
        const limit = asOfLimit(date);
        if (isNaN(limit)) throw new Error("Neplatné datum.");
        const ms = v => typeof v === "number" ? v : new Date(v).getTime();
        const b = deepClone(budget);
        const info = { changes: 0, approx: 0, notYet: false, from: null };
        const all = ((history && history.entries) || []).slice()
            .sort((x, y) => (Number(x.id) || 0) - (Number(y.id) || 0) || ms(x.at) - ms(y.at));
        if (all.length) info.from = all[0].at;
        if (history && history.created_at && ms(history.created_at) >= limit) info.notYet = true;
        const later = all.filter(e => ms(e.at) >= limit);
        const S = v => (v === null || v === undefined ? "" : String(v));
        const num = v => round2(toNumber(v));

        // poslední známé hodnoty položek (pro smazané položky bez zálohy)
        const known = new Map();
        const remember = (id, key, v) => { if (!known.has(id)) known.set(id, {}); known.get(id)[key] = v; };
        const findCh = id => id ? findChapter(b, String(id)) : null;
        const rootOf = id => { const f = findCh(id); return f ? f.root : null; };
        const removeChapterById = id => {
            const f = findCh(id);
            if (f) f.siblings.splice(f.index, 1);
            return f ? f.chapter : null;
        };
        const placeChapter = (ch, parentId, kind, position) => {
            const p = findCh(parentId);
            if (p) {
                if (typeof position === "number") {
                    const list = entries(p.chapter);
                    list.splice(Math.max(0, Math.min(position, list.length)), 0, { type: "chapter", chapter: ch });
                    setEntries(p.chapter, list);
                } else { delete ch.at; p.chapter.children.push(ch); }
                return true;
            }
            const k = kind === KIND.INCOME ? KIND.INCOME : KIND.EXPENSE;
            if (parentId) return false;
            const list = b[k] || (b[k] = []);
            list.splice(typeof position === "number" ? Math.max(0, Math.min(position, list.length)) : list.length, 0, ch);
            delete ch.at;
            return true;
        };
        const placeItem = (it, chapterId, position) => {
            const f = findCh(chapterId);
            if (!f) return false;
            if (typeof position === "number") insertItem(f.chapter, it, null, position);
            else insertItem(f.chapter, it);
            return true;
        };
        const itemFromSnap = s => {
            const it = {
                id: String(s.id), name: S(s.name), allocated: num(s.allocated), spent: num(s.spent),
                note: S(s.note), extra: Object.assign({}, s.extra || {})
            };
            if (s.final) it.final = true;
            return it;
        };
        const chapterFromSnap = (snap, topId) => {
            const rows = snap.chapters || [];
            const byId = new Map();
            rows.forEach(r => {
                const ch = { id: String(r.id), name: S(r.name), columns: [], amountOrder: isAmountOrder(r.amount_order) ? r.amount_order.slice() : AMOUNT_COLUMNS.slice(), items: [], children: [] };
                if (r.final) ch.final = true;
                if (normalizeHue(r.hue) !== null) ch.hue = normalizeHue(r.hue);
                byId.set(ch.id, { ch, row: r });
            });
            const mixed = new Map(); // id kapitoly → [{ pos, type, obj }]
            const add = (parentId, pos, type, obj) => {
                const k = String(parentId);
                if (!mixed.has(k)) mixed.set(k, []);
                mixed.get(k).push({ pos: Number(pos) || 0, type, obj });
            };
            rows.forEach(r => { if (String(r.id) !== String(topId) && r.parent_id && byId.has(String(r.parent_id))) add(r.parent_id, r.position, "chapter", byId.get(String(r.id)).ch); });
            (snap.items || []).forEach(s => { if (byId.has(String(s.chapter_id))) add(s.chapter_id, s.position, "item", itemFromSnap(s)); });
            mixed.forEach((list, id) => {
                list.sort((x, y) => x.pos - y.pos);
                setEntries(byId.get(id).ch, list.map(e => e.type === "item" ? { type: "item", item: e.obj } : { type: "chapter", chapter: e.obj }));
            });
            (snap.columns || []).forEach(c => {
                const t = byId.get(String(c.chapter_id));
                if (t) t.ch.columns.push(c.width ? { id: String(c.id), name: S(c.name), type: c.type || "text", width: c.width } : { id: String(c.id), name: S(c.name), type: c.type || "text" });
            });
            const top = byId.get(String(topId));
            return top ? { ch: top.ch, row: top.row } : null;
        };

        // poslední známé hodnoty do okamžiku smazání (stačí záznamy, které se vracet nebudou, i ty pozdější)
        all.forEach(e => {
            if (e.entity !== "item") return;
            const id = String(e.entity_id);
            if (e.action === "update" && e.field) remember(id, e.field, e.new_value);
            if (e.action === "insert") remember(id, "name", e.new_value);
        });

        const approxIncome = new Set();
        for (let i = later.length - 1; i >= 0; i--) {
            const e = later[i];
            const id = String(e.entity_id);
            if (e.action === "export" || e.entity === "budget") continue;
            info.changes++;
            if (e.entity === "item") {
                const f = findItem(b, id);
                if (e.action === "insert") { if (f) removeItem(f.chapter, f.index); continue; }
                if (e.action === "delete") {
                    if (f) continue;
                    let it, pos = null;
                    if (e.snapshot && e.snapshot.id) { it = itemFromSnap(e.snapshot); pos = Number(e.snapshot.position); }
                    else {
                        const k = known.get(id) || {};
                        it = { id, name: S(e.old_value !== undefined && e.old_value !== null ? e.old_value : k.name), allocated: num(k.allocated), spent: num(k.spent), note: S(k.note), extra: {} };
                        Object.keys(k).forEach(key => { if (key.indexOf("extra:") === 0 && S(k[key]) !== "") it.extra[key.slice(6)] = S(k[key]); });
                        if (k.final === true) it.final = true;
                        if (!("allocated" in k) || (e.kind !== KIND.INCOME && !("spent" in k))) { it.asOfApprox = true; info.approx++; }
                        if (e.kind === KIND.INCOME) approxIncome.add(id);
                    }
                    if (!placeItem(it, e.chapter_id, isNaN(pos) ? null : pos)) info.approx++;
                    continue;
                }
                if (!f) continue;
                const it = f.item;
                if (e.action === "move") {
                    const from = e.old_value && e.old_value.id;
                    if (from && findCh(from)) { removeItem(f.chapter, f.index); placeItem(it, from); }
                    continue;
                }
                if (e.action !== "update" || !e.field) continue;
                const field = String(e.field);
                if (field === "name" || field === "note") it[field] = S(e.old_value);
                else if (field === "allocated" || field === "spent") it[field] = num(e.old_value);
                else if (field === "final") { if (e.old_value === true) it.final = true; else delete it.final; }
                else if (field.indexOf("extra:") === 0) {
                    const col = field.slice(6);
                    it.extra = it.extra || {};
                    if (S(e.old_value) === "") delete it.extra[col]; else it.extra[col] = S(e.old_value);
                } else if (field.indexOf("source:") === 0 && it.sources) {
                    const src = field.slice(7), v = num(e.old_value);
                    if (v) it.sources[src] = v; else delete it.sources[src];
                }
                continue;
            }
            if (e.entity === "chapter") {
                const f = findCh(id);
                if (e.action === "insert") { if (f) f.siblings.splice(f.index, 1); continue; }
                if (e.action === "delete") {
                    if (f) continue;
                    const snap = e.snapshot && e.snapshot.chapters ? chapterFromSnap(e.snapshot, id) : null;
                    if (snap) {
                        const r = snap.row;
                        if (!placeChapter(snap.ch, r.parent_id, r.kind || e.kind, Number(r.position) || 0)) info.approx++;
                    } else {
                        const ch = { id, name: S(e.old_value), columns: [], amountOrder: AMOUNT_COLUMNS.slice(), items: [], children: [], asOfApprox: true };
                        info.approx++;
                        const parent = e.root_id && String(e.root_id) !== id ? e.root_id : null;
                        placeChapter(ch, parent, e.kind, null);
                    }
                    continue;
                }
                if (!f) continue;
                if (e.action === "move") {
                    const o = e.old_value || {};
                    if (o.id && !findCh(o.id)) continue;
                    if (o.id && isInSubtree(f.chapter, String(o.id))) continue;
                    const ch = removeChapterById(id);
                    if (!o.id && f.depth > 1 && f.root && f.root.columns && !ch.columns.length) ch.columns = deepClone(f.root.columns);
                    placeChapter(ch, o.id || null, o.kind || f.kind, null);
                    continue;
                }
                if (e.action === "update" && e.field === "name") f.chapter.name = S(e.old_value);
                else if (e.action === "update" && e.field === "final") { if (e.old_value === true) f.chapter.final = true; else delete f.chapter.final; }
                continue;
            }
            if (e.entity === "column") {
                const root = rootOf(e.chapter_id);
                if (!root) continue;
                root.columns = root.columns || [];
                const k = root.columns.findIndex(c => String(c.id) === id);
                if (e.action === "insert") { if (k >= 0) root.columns.splice(k, 1); }
                else if (e.action === "delete") { if (k < 0) root.columns.push({ id, name: S(e.old_value), type: "text" }); }
                else if (e.action === "update" && k >= 0 && (e.field === "name" || e.field === "type")) root.columns[k][e.field] = S(e.old_value);
            }
        }

        // Vyčerpáno zdrojů = dnešní hodnota − změny čerpání po zvoleném dni
        const shift = (history && history.shift) || {};
        walkChapters(b, (ch, inf) => {
            if (inf.kind !== KIND.INCOME) return;
            ch.items.forEach(it => {
                if (approxIncome.has(String(it.id))) return;
                const d = toNumber(shift[it.id]);
                if (d) it.spent = round2(it.spent - d);
            });
        });
        b.asOf = String(date);
        b.asOfInfo = info;
        return b;
    }


    /**
     * Srozumitelný popis zařízení z hlavičky User-Agent přihlášení (seznam přihlášených zařízení):
     * „Safari · iPhone“, „Chrome · Windows“, „Edge · Mac“ … Neznámé části vynechá, prázdný UA = „Neznámé zařízení“.
     */
    function deviceName(ua) {
        const s = String(ua || "");
        if (!s.trim()) return "Neznámé zařízení";
        let device = "";
        if (/iPhone/.test(s)) device = "iPhone";
        else if (/iPad/.test(s) || /Macintosh/.test(s) && /Mobile\//.test(s)) device = "iPad";
        else if (/Android/.test(s)) device = /Mobile/.test(s) ? "telefon s Androidem" : "tablet s Androidem";
        else if (/Windows/.test(s)) device = "Windows";
        else if (/CrOS/.test(s)) device = "Chromebook";
        else if (/Macintosh|Mac OS X/.test(s)) device = "Mac";
        else if (/Linux/.test(s)) device = "Linux";
        let browser = "";
        if (/Edg(e|A|iOS)?\//.test(s)) browser = "Edge";
        else if (/OPR\/|Opera/.test(s)) browser = "Opera";
        else if (/SamsungBrowser\//.test(s)) browser = "Samsung Internet";
        else if (/Firefox\/|FxiOS\//.test(s)) browser = "Firefox";
        else if (/Chrome\/|CriOS\//.test(s)) browser = "Chrome";
        else if (/Safari\//.test(s) && /Version\//.test(s)) browser = "Safari";
        else if (/AppleWebKit/.test(s) && /iPhone|iPad/.test(s)) browser = "aplikace na ploše";
        const out = [browser, device].filter(Boolean).join(" · ");
        return out || (s.length > 60 ? s.slice(0, 57) + "…" : s);
    }

    const api = {
        searchBudgets, deviceName,
        SCHEMA_VERSION, KIND, COLUMN_TYPES, CURRENCIES, columnType, columnKind, isNoYearRange, columnCurrency, isSumColumn,
        parseDate, formatDate, parseRange, splitRange, formatRange, formatRangeShort, checkRangeYear, formatCurrency, formatColumnValue, normalizeColumnValue,
        AMOUNT_COLUMNS, RIGHT_KEYS, SPENDING_LEVELS, FULL_RIGHTS, NO_RIGHTS, canEditAnyField, canViewSpending,
        setYearLocked, isYearLocked, isBudgetLocked, readOnlyRights,
        cleanSources, sourcesSum, sourceList, sourceUsage,
        uid, deepClone, toNumber, toAmount, isValidNumber, XL,
        createState, createBudget, createChapter, createItem,
        getYear, getBudget, walkChapters, findChapter, findItem, itemNumber, isInSubtree, countSubtree,
        slots, entries, entryPos, itemEntryIndex, childEntryIndex,
        chapterTotals, kindTotals, budgetSummary, isOverspent, isFinal, isChapterFinal, chapterLocks, chapterLock, subtreeLock, isItemLocked, setChapterFinal, settleDiff, settleTargets, settleItem, setItemFinal, checkPlan, checkPlanMove, chapterColumnSum,
        COLUMN_WIDTH, COLUMN_WIDTH_MIN, COLUMN_WIDTH_MAX, columnWidth, widthOf,
        columnsOf, findColumn, addColumn, updateColumn, deleteColumn, moveColumn, shiftColumn, setAmountOrder, isAmountOrder, amountOrderOf,
        addYear, deleteYear, renameYear, copyBudgetStructure, addBudget, newBudgetCode, moveBudget, renameBudget, duplicateBudget, deleteBudget,
        addChapter, updateChapter, deleteChapter, DEFAULT_HUE, HUE_PRESETS, normalizeHue, chapterPalette, chapterHue, hueName, addItem, updateItem, deleteItem,
        shiftItem, shiftChapter, moveItem, moveChapter, chapterMoveTargets, sameColumns, moveItemLostColumns, moveChapterLostColumns,
        czDateTime, exportStamp, historyColumn, historyVisible, historyFormField, HISTORY_FILTERS, historyCategory, historyMatches, groupHistoryExports,
        THEME_VALUES, APP_SETTINGS_DEFAULTS, normalizeAppSettings, appTitle, ratioLevel,
        NOTIFY_EVENTS, NOTIFY_CHANNELS, NOTIFY_DAYS, parseThresholds, normalizeNotify,
        PREF_HIDDEN_KEYS, PREFS_DEFAULTS, normalizePrefs, startTarget, defaultCollapsed, setChapterCollapsed,
        yearOverview, overviewAlerts, spendingTimeline, asOfLimit, formatAsOf, budgetAsOf, yearChange, previousYear, linkHash, parseLink,
        normalizeState, flattenBudget, budgetToCsv, budgetToSheet, overviewSheet, workbookSheets, csvColumnNames, maskBudget, sampleState
    };

    if (typeof module !== "undefined" && module.exports) module.exports = api;
    else global.BudgetModel = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
