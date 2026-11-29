// Testy datového modelu. Spuštění: npm test (jen vestavěný node:test, žádné závislosti).
const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../js/model.js");

function fixture() {
    const s = M.createState();
    M.addYear(s, 2026);
    const b = M.addBudget(s, 2026, "svaz", "Svaz");
    const c1 = M.addChapter(b, "expense", null, { name: "Zaměstnanci" });
    const c2 = M.addChapter(b, "expense", null, { name: "Služby" });
    const i1 = M.addChapter(b, "income", null, { name: "Dotace" });
    const a = M.addItem(b, c1.id, { name: "Mzdy", allocated: 1000, spent: 400 });
    const bb = M.addItem(b, c1.id, { name: "Odvody", allocated: 300, spent: 100 });
    const c = M.addItem(b, c2.id, { name: "Nájem", allocated: 500, spent: 600 });
    const d = M.addItem(b, i1.id, { name: "Stát", allocated: 2000, spent: 1000 });
    return { s, b, c1, c2, i1, a, bb, c, d };
}

test("kód rozpočtu se normalizuje a nesmí být duplicitní", () => {
    const { s, b } = fixture();
    assert.equal(b.code, "SVAZ");
    assert.throws(() => M.addBudget(s, 2026, "SVAZ"), /už v roce 2026 existuje/);
    assert.throws(() => M.addBudget(s, 2026, "a b"), /smí obsahovat/);
});

test("převod částek z českého zápisu", () => {
    assert.equal(M.toNumber("1 234,50"), 1234.5);
    assert.equal(M.toNumber("1.234,50"), 1234.5);
    assert.equal(M.toNumber("12000 Kč"), 12000);
    assert.equal(M.toNumber(""), 0);
    assert.ok(isNaN(M.toNumber("abc")));
});

test("číslování kapitol a položek odpovídá původní tabulce", () => {
    const { b, c1, i1, a, bb, d } = fixture();
    const f = M.findChapter(b, c1.id);
    assert.equal(f.number, "1");
    assert.equal(M.findChapter(b, i1.id).number, "1"); // příjmy bez předpony „I“, vlastní řada
    const fa = M.findItem(b, a.id), fb = M.findItem(b, bb.id), fd = M.findItem(b, d.id);
    assert.equal(M.itemNumber(fa.chapterInfo, fa.chapter, fa.index), "1.1");
    assert.equal(M.itemNumber(fb.chapterInfo, fb.chapter, fb.index), "1.2");
    assert.equal(M.itemNumber(fd.chapterInfo, fd.chapter, fd.index), "1.1");
});

test("podkapitoly: položky i podkapitoly sdílejí pořadí, všechno je číslované", () => {
    const { b, c1, a, bb } = fixture();
    const sub = M.addChapter(b, null, c1.id, { name: "Mzdy hrubé" });
    const x = M.addItem(b, sub.id, { name: "Trenér", allocated: 50 });
    const sub2 = M.addChapter(b, null, sub.id, { name: "Hlubší" });
    assert.equal(M.findChapter(b, sub.id).number, "1.3"); // za položkami 1.1 a 1.2
    assert.equal(M.findChapter(b, sub2.id).number, "1.3.2"); // za položkou 1.3.1
    const num = id => { const f = M.findItem(b, id); return M.itemNumber(f.chapterInfo, f.chapter, f.index); };
    assert.equal(num(a.id), "1.1");
    assert.equal(num(bb.id), "1.2");
    assert.equal(num(x.id), "1.3.1");
    // součet kapitoly = přímé položky + podkapitoly
    assert.equal(M.chapterTotals(c1).allocated, 1350);
});

test("souhrn rozpočtu (dashboard)", () => {
    const { b } = fixture();
    const sum = M.budgetSummary(b);
    assert.deepEqual(sum, { income: 2000, received: 1000, allocated: 1800, spent: 1100, remaining: 700, unassigned: 200 });
});

test("smazání kapitoly maže podstrom; poslední kořenovou nelze smazat", () => {
    const { b, c1, c2, i1 } = fixture();
    M.addChapter(b, null, c1.id, { name: "Pod" });
    assert.deepEqual(M.countSubtree(c1), { chapters: 2, items: 2 });
    M.deleteChapter(b, c1.id);
    assert.equal(b.expense.length, 1);
    assert.throws(() => M.deleteChapter(b, c2.id), /poslední výdajovou/);
    assert.throws(() => M.deleteChapter(b, i1.id), /poslední příjmovou/);
});

test("posun a přesun položek", () => {
    const { b, c1, c2, a, bb } = fixture();
    assert.equal(M.shiftItem(b, a.id, -1), false);
    assert.equal(M.shiftItem(b, a.id, 1), true);
    assert.deepEqual(c1.items.map(i => i.id), [bb.id, a.id]);
    M.moveItem(b, a.id, c2.id, 0);
    assert.equal(c2.items[0].id, a.id);
    assert.equal(c1.items.length, 1);
});

test("přesun kapitoly mění úroveň, do vlastního podstromu zakázán", () => {
    const { b, c1, c2 } = fixture();
    const sub = M.addChapter(b, null, c1.id, { name: "Pod" });
    assert.throws(() => M.moveChapter(b, c1.id, { parentId: sub.id }), /vlastního podstromu/);
    assert.throws(() => M.moveChapter(b, c1.id, { parentId: c1.id }), /vlastního podstromu/);
    M.moveChapter(b, c2.id, { parentId: c1.id });
    assert.equal(M.findChapter(b, c2.id).number, "1.4"); // 2 položky + podkapitola „Pod“
    M.moveChapter(b, sub.id, { parentId: null, kind: "expense" });
    assert.equal(M.findChapter(b, sub.id).number, "2");
    const targets = M.chapterMoveTargets(b, c1.id).map(t => t.parentId);
    assert.ok(!targets.includes(c1.id) && !targets.includes(c2.id));
});

test("nelze přesunout poslední kořenovou kapitolu druhu jinam", () => {
    const { b, i1, c1 } = fixture();
    assert.throws(() => M.moveChapter(b, i1.id, { parentId: c1.id }), /poslední příjmovou/);
});

test("nový rok zkopíruje strukturu s novými id a vynulovaným čerpáním", () => {
    const { s, a } = fixture();
    M.addYear(s, 2027, 2026);
    const b27 = M.getBudget(s, 2027, "SVAZ");
    const it = b27.expense[0].items[0];
    assert.notEqual(it.id, a.id);
    assert.equal(it.allocated, 1000);
    assert.equal(it.spent, 0);
    M.addYear(s, 2028, 2026, { resetAllocated: true });
    assert.equal(M.getBudget(s, 2028, "SVAZ").expense[0].items[0].allocated, 0);
    assert.throws(() => M.addYear(s, 2027), /už existuje/);
    assert.deepEqual(s.years.map(y => y.year), [2026, 2027, 2028]);
});

test("normalizeState odmítne nesmysly a zachová data", () => {
    const { s } = fixture();
    const round = M.normalizeState(JSON.parse(JSON.stringify(s)));
    assert.deepEqual(round, s);
    assert.throws(() => M.normalizeState({}), /neobsahuje/);
    assert.throws(() => M.normalizeState({ version: 99, years: [] }), /novější/);
    assert.throws(() => M.normalizeState({ years: [{ year: 2026 }, { year: 2026 }] }), /duplicitní/);
});

test("CSV export: hlavička, desetinná čárka, ochrana vzorců", () => {
    const { b, a } = fixture();
    M.updateItem(b, a.id, { name: "=HYPERLINK(1)", allocated: "10,5" });
    const csv = M.budgetToCsv(b).split("\r\n");
    assert.match(csv[0], /^Typ;Číslo;Název/);
    assert.ok(csv.some(l => l.startsWith("Položka;1.1;'=HYPERLINK(1);10,5;")));
    assert.equal(csv[1].split(";")[0], "Kapitola");
});

test("ukázková data mají tři rozpočty", () => {
    const s = M.sampleState(2026);
    assert.deepEqual(M.getYear(s, 2026).budgets.map(b => b.code), ["REPRE", "MLADEZ", "SVAZ"]);
});
