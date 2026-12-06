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

test("sešit roku: jeden list na rozpočet, platný ZIP", () => {
    const s = M.sampleState(2026);
    const y = M.getYear(s, 2026);
    const bytes = X.build(y.budgets.map(b => M.budgetToSheet(b, 2026)));
    assert.equal(bytes[0], 0x50); assert.equal(bytes[1], 0x4b); // PK
    const text = new TextDecoder().decode(bytes);
    assert.match(text, /<sheet name="Reprezentace" sheetId="1"/);
    assert.match(text, /<sheet name="Svaz" sheetId="3"/);
    assert.match(text, /Výdaje na zaměstnance/);
    assert.throws(() => X.build([]), /aspoň jeden list/);
});

test("export respektuje skryté sloupce a částky", () => {
    const s = M.sampleState(2026);
    const b = M.getBudget(s, 2026, "REPRE");
    const root = b.expense[2]; // Sportovní akce – má vlastní sloupce
    const col = root.columns[0];
    const hidden = new Set([col.id, "spent", "note"]);
    const hiddenOf = id => id === root.id ? hidden : new Set();
    const sheet = M.budgetToSheet(M.maskBudget(b, hiddenOf), 2026, hiddenOf);
    assert.ok(!sheet.rows[1].some(c => c && c.v === col.name), "skrytý sloupec chybí v záhlaví");
    const row = sheet.rows.find(r => r[1] && r[1].v === root.name);
    assert.equal(row[3], null, "vyčerpáno skryto");
    assert.ok(row[2] && typeof row[2].v === "number", "naplánováno zůstává");
    const other = sheet.rows.find(r => r[1] && r[1].v === b.expense[0].name);
    assert.ok(other[3] && typeof other[3].v === "number", "jiná kapitola beze změny");
    assert.ok(b.expense[2].columns.some(c => c.id === col.id), "originál nezměněn");
});
