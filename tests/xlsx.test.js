const test = require("node:test");
const assert = require("node:assert/strict");
const X = require("../js/xlsx.js");
const M = require("../js/model.js");

test("crc32 a názvy sloupců", () => {
    assert.equal(X.crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
    assert.deepEqual([0, 25, 26, 27, 701, 702].map(X.colName), ["A", "Z", "AA", "AB", "ZZ", "AAA"]);
});

test("názvy listů jsou platné a jedinečné", () => {
    assert.deepEqual(X.sheetNames(["A/B", "a_b", "", "x".repeat(40)]), ["A_B", "a_b_2", "List", "x".repeat(31)]);
});

const val = c => c && typeof c === "object" ? c.v : c;
// list ve vzhledu aplikace: sloupec A je okraj, B Číslo, C Název, pak vlastní sloupce a částky
const findRow = (sheet, name) => sheet.rows.find(r => r && r[2] && val(r[2]) === name);
const headRows = sheet => sheet.rows.filter(r => r && r[1] && val(r[1]) === "Číslo");
const colOf = (sheet, title) => headRows(sheet)[0].findIndex(c => c && c.v === title);

test("sešit roku: Přehled + list na rozpočet, platný ZIP bez maker", () => {
    const s = M.sampleState(2026);
    const y = M.getYear(s, 2026);
    const sheets = M.workbookSheets(y.budgets.map(b => ({ budget: b, hiddenOf: () => new Set() })), 2026, X.sheetNames, { title: "Rozpočet ČSMP" });
    assert.deepEqual(sheets.map(x => x.name), ["Přehled", "Reprezentace", "Mládež", "Svaz"]);
    const bytes = X.build(sheets);
    assert.equal(bytes[0], 0x50); assert.equal(bytes[1], 0x4b); // PK
    const text = new TextDecoder().decode(bytes);
    assert.match(text, /<sheet name="Přehled" sheetId="1"/);
    assert.match(text, /<sheet name="Svaz" sheetId="4"/);
    assert.match(text, /Výdaje na zaměstnance/);
    assert.match(text, /<f>SUBTOTAL\(9,[A-Z]+\d+:[A-Z]+\d+\)<\/f>/);
    assert.match(text, /<cfRule type="dataBar"/, "datové pruhy čerpání");
    assert.match(text, /<x14:dataBar [^>]*gradient="0"/, "plný pruh (Excel 2010+)");
    assert.match(text, /<mergeCell ref="B\d+:C\d+"\/>/, "souhrnné karty");
    assert.match(text, /<col min="\d+" max="16384"[^>]* style="\d+"\/>/, "podklad listu");
    assert.match(text, /fullCalcOnLoad="1"/);
    assert.doesNotMatch(text, /vbaProject|macro/i, "bez maker");
    assert.throws(() => X.build([]), /aspoň jeden list/);
});

test("jeden rozpočet: karty kapitol, součty a zůstatky jsou vzorce s vypočtenou hodnotou", () => {
    const s = M.sampleState(2026);
    const b = M.getBudget(s, 2026, "REPRE");
    const [sheet] = M.workbookSheets([{ budget: b, hiddenOf: () => new Set() }], 2026, X.sheetNames, {});
    assert.equal(sheet.name, "Reprezentace");
    assert.equal(headRows(sheet).length, b.expense.length + b.income.length, "každá hlavní kapitola má vlastní záhlaví");
    const A = colOf(sheet, "Alokováno (Kč)"), S = colOf(sheet, "Vyčerpáno (Kč)"), R = colOf(sheet, "Zbývá (Kč)"), PC = colOf(sheet, "%");
    const L = X.colName;
    const ch = findRow(sheet, "Sportovní akce");
    assert.match(ch[A].f, new RegExp(`^SUBTOTAL\\(9,${L(A)}\\d+:${L(A)}\\d+\\)$`));
    assert.equal(ch[A].v, 320000);
    assert.equal(ch[A].s.fill, M.XL.P.head1, "hlavní kapitola tmavší modrý pruh");
    const sub = findRow(sheet, "Mezinárodní závody");
    assert.equal(sub[A].v, 240000);
    assert.equal(sub[2].s.font.color, M.XL.P.subText, "podkapitola světlejší modrá");
    const item = findRow(sheet, "Cestovné, jízdní výdaje");
    assert.equal(item[A].v, 30000);
    assert.match(item[R].f, new RegExp(`^${L(A)}\\d+-${L(S)}\\d+$`));
    assert.match(item[PC].f, /^IF\([A-Z]+\d+=0,"",[A-Z]+\d+\/[A-Z]+\d+\)$/);
    assert.equal(item[A].s.numFmt, M.XL.AMT, "částky bez Kč, měna je v záhlaví");
    assert.doesNotMatch(M.XL.AMT, /Kč/);
    // vlastní sloupce jen v kartě své kapitoly
    const sport = headRows(sheet).find(r => r.some(c => c && c.v === "Termín"));
    assert.ok(sport && headRows(sheet).filter(r => r.some(c => c && c.v === "Termín")).length === 1);
    assert.equal(findRow(sheet, "Soustředění")[3].v, "červen");
    const total = findRow(sheet, "Výdaje celkem");
    assert.equal(total[A].v, 950000);
    assert.match(total[A].f, /^SUBTOTAL\(9,/);
    assert.equal(sheet.totals.allocated.value, 950000);
    assert.equal(sheet.totals.allocated.ref, L(A) + (sheet.rows.indexOf(total) + 1));
    // souhrn nahoře odkazuje na součty sekcí
    const kpi = sheet.rows.find(r => r && r[1] && r[1].f === sheet.totals.income.ref);
    assert.ok(kpi, "Zdroje (rozpočet) = vzorec na součet zdrojů");
    assert.equal(kpi[1].v, 970000);
    const unassigned = kpi.find(c => c && c.f === `${sheet.totals.income.ref}-${sheet.totals.allocated.ref}`);
    assert.equal(unassigned.v, 20000, "K rozdělení");
});

test("přečerpaná položka je celá červená, zdroje se zašedí jen bez správy", () => {
    const s = M.sampleState(2026);
    const b = M.getBudget(s, 2026, "REPRE");
    b.expense[1].items[1].spent = 35000; // nad plán
    const [plain] = M.workbookSheets([{ budget: b, hiddenOf: () => new Set() }], 2026, X.sheetNames, {});
    const n = plain.rows.indexOf(findRow(plain, "Cestovné, jízdní výdaje")) + 1;
    const rule = plain.conditional.find(c => new RegExp(`^B\\d+:[A-Z]+\\d+$`).test(c.ref) && c.rules.some(r => /\$[A-Z]+\d+>\$[A-Z]+\d+\+0\.004/.test(r.formula || ""))
        && +c.ref.match(/^B(\d+)/)[1] <= n && +c.ref.match(/:[A-Z]+(\d+)$/)[1] >= n);
    assert.ok(rule, "podmíněný formát přes celý řádek položky");
    assert.equal(rule.rules[0].style.fill, M.XL.P.dangerBg);
    assert.equal(findRow(plain, "Dotace")[2].s.font.color, M.XL.P.chapText);
    const [muted] = M.workbookSheets([{ budget: b, hiddenOf: () => new Set(), mutedIncome: true }], 2026, X.sheetNames, {});
    assert.equal(findRow(muted, "Dotace")[2].s.font.color, M.XL.P.muted, "Zdroje zašedlé");
    assert.equal(findRow(muted, "Služby")[2].s.font.color, M.XL.P.chapText, "výdaje beze změny");
});

test("Přehled odkazuje na součty listů a název listu s apostrofem", () => {
    const s = M.sampleState(2026);
    const b = M.getBudget(s, 2026, "REPRE");
    b.name = "Rozpočet O'Brien";
    const sheets = M.workbookSheets([{ budget: b, hiddenOf: () => new Set() }], 2026, X.sheetNames, { overview: true });
    const ov = sheets[0];
    const r = ov.rows.find(x => x && x[1] && x[1].v === "Rozpočet O'Brien");
    assert.equal(r[1].f, `HYPERLINK("#'Rozpočet O''Brien'!A1","Rozpočet O'Brien")`);
    assert.equal(r[3].f, "'Rozpočet O''Brien'!" + sheets[1].totals.allocated.ref);
    assert.equal(r[3].v, 950000);
});

test("export respektuje skryté sloupce a částky", () => {
    const s = M.sampleState(2026);
    const b = M.getBudget(s, 2026, "REPRE");
    const root = b.expense[2]; // Sportovní akce – má vlastní sloupce
    const col = root.columns[0];
    const hidden = new Set([col.id, "spent", "note"]);
    const hiddenOf = id => id === root.id ? hidden : new Set();
    const sheet = M.budgetToSheet(M.maskBudget(b, hiddenOf), 2026, hiddenOf);
    assert.ok(!headRows(sheet).some(r => r.some(c => c && c.v === col.name)), "skrytý sloupec chybí v záhlaví");
    const A = colOf(sheet, "Alokováno (Kč)"), S = colOf(sheet, "Vyčerpáno (Kč)"), PC = colOf(sheet, "%");
    const row = findRow(sheet, root.name);
    assert.equal(row[S].v, null, "čerpáno skryto");
    assert.equal(row[PC].v, null, "ani procento čerpání");
    assert.ok(row[A] && typeof row[A].v === "number", "alokováno zůstává");
    const other = findRow(sheet, b.expense[0].name);
    assert.ok(other[S] && typeof other[S].v === "number", "jiná kapitola beze změny");
    const total = findRow(sheet, "Výdaje celkem");
    assert.equal(total[S].f, undefined, "součet čerpání se skrytými částmi je pevné číslo");
    assert.equal(total[S].v, M.budgetSummary(b).spent, "a zahrnuje i skryté částky jako dosud");
    assert.ok(b.expense[2].columns.some(c => c.id === col.id), "originál nezměněn");
});
