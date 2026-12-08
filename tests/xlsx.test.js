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
const findRow = (sheet, name) => sheet.rows.find(r => r && r[1] && val(r[1]) === name);
const headRow = sheet => sheet.rows.find(r => r && r[0] && val(r[0]) === "Číslo");

test("sešit roku: Přehled + list na rozpočet, platný ZIP", () => {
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
    assert.match(text, /<f>SUBTOTAL\(9,C\d+:C\d+\)<\/f>/);
    assert.match(text, /<conditionalFormatting sqref="F\d+:F\d+">/);
    assert.match(text, /_xlnm.Print_Titles/);
    assert.match(text, /fullCalcOnLoad="1"/);
    assert.doesNotMatch(text, /vbaProject|macro/i, "bez maker");
    assert.throws(() => X.build([]), /aspoň jeden list/);
});

test("jeden rozpočet: bez přehledu; součty jsou vzorce s vypočtenou hodnotou", () => {
    const s = M.sampleState(2026);
    const b = M.getBudget(s, 2026, "REPRE");
    const [sheet] = M.workbookSheets([{ budget: b, hiddenOf: () => new Set() }], 2026, X.sheetNames, {});
    assert.equal(sheet.name, "Reprezentace");
    const ch = findRow(sheet, "Sportovní akce");
    assert.match(ch[2].f, /^SUBTOTAL\(9,C\d+:C\d+\)$/);
    assert.equal(ch[2].v, 320000);
    const sub = findRow(sheet, "Mezinárodní závody");
    assert.equal(sub[2].v, 240000);
    const item = findRow(sheet, "Cestovné, jízdní výdaje");
    assert.equal(item[2].v, 30000);
    assert.match(item[4].f, /^C\d+-D\d+$/);
    assert.match(item[5].f, /^IF\(C\d+=0,"",D\d+\/C\d+\)$/);
    const total = findRow(sheet, "Výdaje celkem");
    assert.equal(total[2].v, 950000);
    const bil = findRow(sheet, "K rozdělení (zdroje − naplánované výdaje)");
    assert.equal(bil[2].v, 20000);
    assert.equal(sheet.totals.allocated.value, 950000);
    assert.equal(sheet.totals.allocated.ref, "C" + (sheet.rows.indexOf(total) + 1));
});

test("Přehled odkazuje na součty listů a název listu s apostrofem", () => {
    const s = M.sampleState(2026);
    const b = M.getBudget(s, 2026, "REPRE");
    b.name = "Rozpočet O'Brien";
    const sheets = M.workbookSheets([{ budget: b, hiddenOf: () => new Set() }], 2026, X.sheetNames, { overview: true });
    const ov = sheets[0];
    const r = ov.rows.find(x => x && x[0] && x[0].v === "Rozpočet O'Brien");
    assert.equal(r[0].f, `HYPERLINK("#'Rozpočet O''Brien'!A1","Rozpočet O'Brien")`);
    assert.equal(r[2].f, "'Rozpočet O''Brien'!" + sheets[1].totals.allocated.ref);
    assert.equal(r[2].v, 950000);
});

test("export respektuje skryté sloupce a částky", () => {
    const s = M.sampleState(2026);
    const b = M.getBudget(s, 2026, "REPRE");
    const root = b.expense[2]; // Sportovní akce – má vlastní sloupce
    const col = root.columns[0];
    const hidden = new Set([col.id, "spent", "note"]);
    const hiddenOf = id => id === root.id ? hidden : new Set();
    const sheet = M.budgetToSheet(M.maskBudget(b, hiddenOf), 2026, hiddenOf);
    assert.ok(!headRow(sheet).some(c => c && c.v === col.name), "skrytý sloupec chybí v záhlaví");
    const row = findRow(sheet, root.name);
    assert.equal(row[3].v, null, "čerpáno skryto");
    assert.equal(row[5].v, null, "ani procento čerpání");
    assert.ok(row[2] && typeof row[2].v === "number", "naplánováno zůstává");
    const other = findRow(sheet, b.expense[0].name);
    assert.ok(other[3] && typeof other[3].v === "number", "jiná kapitola beze změny");
    const total = findRow(sheet, "Výdaje celkem");
    assert.equal(total[3].f, undefined, "součet čerpání se skrytými částmi je pevné číslo");
    assert.equal(total[3].v, M.budgetSummary(b).spent, "a zahrnuje i skryté částky jako dosud");
    assert.ok(b.expense[2].columns.some(c => c.id === col.id), "originál nezměněn");
});
