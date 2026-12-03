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
    assert.match(text, /<sheet name="REPRE" sheetId="1"/);
    assert.match(text, /<sheet name="SVAZ" sheetId="3"/);
    assert.match(text, /Výdaje na zaměstnance/);
    assert.throws(() => X.build([]), /aspoň jeden list/);
});
