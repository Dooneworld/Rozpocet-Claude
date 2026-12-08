// Testy přehledu celého roku (M.yearOverview).
const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../js/model.js");

function budget(s, year, code, name, data) {
    const b = M.addBudget(s, year, code, name);
    data.forEach(([kind, chName, items]) => {
        const ch = M.addChapter(b, kind, null, { name: chName });
        items.forEach(([n, a, sp]) => M.addItem(b, ch.id, { name: n, allocated: a, spent: sp }));
    });
    return b;
}

function fixture() {
    const s = M.createState();
    M.addYear(s, 2025); M.addYear(s, 2026);
    budget(s, 2025, "SVAZ", "Svaz", [["income", "Dotace", [["Stát", 1000, 1000]]], ["expense", "Služby", [["Nájem", 800, 700]]], ["expense", "Cesty", [["Vlak", 100, 50]]]]);
    budget(s, 2025, "STARY", "Starý", [["income", "Dary", [["Dar", 50, 50]]], ["expense", "Ostatní", [["X", 40, 40]]]]);
    budget(s, 2026, "SVAZ", "Svaz nově", [["income", "Dotace", [["Stát", 1200, 600]]], ["expense", "služby ", [["Nájem", 900, 300]]], ["expense", "Mzdy", [["A", 200, 0]]]]);
    budget(s, 2026, "REPRE", "Repre", [["income", "Granty", [["G", 500, 0]]], ["expense", "Turnaje", [["T", 400, 100]]]]);
    return s;
}

test("přehled roku sčítá rozpočty a páruje je s minulým rokem podle kódu", () => {
    const s = fixture();
    const o = M.yearOverview(M.getYear(s, 2026).budgets, M.getYear(s, 2025).budgets);
    assert.equal(o.hasPrev, true);
    assert.deepEqual(o.rows.map(r => [r.code, r.onlyPrev]), [["SVAZ", false], ["REPRE", false], ["STARY", true]]);
    const svaz = o.rows[0];
    assert.equal(svaz.name, "Svaz nově");
    assert.deepEqual(svaz.cur, { income: { allocated: 1200, spent: 0 }, expense: { allocated: 1100, spent: 300 } });
    assert.deepEqual(svaz.prev, { income: { allocated: 1000, spent: 0 }, expense: { allocated: 900, spent: 750 } });
    assert.equal(o.rows[1].prev, null);
    assert.deepEqual(o.total.cur, { income: { allocated: 1700, spent: 0 }, expense: { allocated: 1500, spent: 400 } });
    assert.deepEqual(o.total.prev, { income: { allocated: 1050, spent: 0 }, expense: { allocated: 940, spent: 790 } });
});

test("hlavní kapitoly se párují podle druhu a názvu (bez ohledu na velikost písmen a mezery)", () => {
    const s = fixture();
    const o = M.yearOverview(M.getYear(s, 2026).budgets, M.getYear(s, 2025).budgets);
    const ch = o.rows[0].chapters.map(c => [c.kind, c.name, c.cur.allocated, c.prev && c.prev.allocated, c.onlyPrev]);
    assert.deepEqual(ch, [
        ["expense", "služby ", 900, 800, false],
        ["expense", "Mzdy", 200, null, false],
        ["expense", "Cesty", 0, 100, true],
        ["income", "Dotace", 1200, 1000, false]
    ]);
});

test("bez minulého roku přehled nesrovnává", () => {
    const s = fixture();
    const o = M.yearOverview(M.getYear(s, 2026).budgets, null);
    assert.equal(o.hasPrev, false);
    assert.equal(o.total.prev, null);
    assert.equal(o.rows.length, 2);
    assert.ok(o.rows.every(r => r.prev === null));
});

test("změna proti minulému roku a výběr roku pro srovnání", () => {
    assert.deepEqual(M.yearChange(1100, 1000), { diff: 100, pct: 10 });
    assert.deepEqual(M.yearChange(500, 0), { diff: 500, pct: null });
    assert.deepEqual(M.yearChange(0, 400), { diff: -400, pct: -100 });
    const s = fixture();
    M.addYear(s, 2023);
    assert.equal(M.previousYear(s, 2026), 2025);
    assert.equal(M.previousYear(s, 2025), 2023);
    assert.equal(M.previousYear(s, 2023), null);
});

test("upozornění přehledu: přečerpání, alokace nad příjmy, nealokované příjmy, nové a zrušené rozpočty", () => {
    const s = fixture();
    // SVAZ 2026: příjmy 1200, alokováno 1100 → nealokováno 100; přečerpaná položka v kapitole, která celkově přečerpaná není
    const svaz = M.getBudget(s, 2026, "SVAZ");
    M.addItem(svaz, svaz.expense[1].id, { name: "B", allocated: 0, spent: 50 }); // Mzdy: 200/50 – položka přečerpaná
    // REPRE: příjmy 500, alokováno 400 → přečerpaná kapitola Turnaje
    const repre = M.getBudget(s, 2026, "REPRE");
    M.addItem(repre, repre.expense[0].id, { name: "T2", allocated: 50, spent: 400 });
    const o = M.yearOverview(M.getYear(s, 2026).budgets, M.getYear(s, 2025).budgets);
    const a = M.overviewAlerts(o).map(x => [x.level, x.type, x.code, x.amount || x.count || null]);
    assert.deepEqual(a, [
        ["over", "overItems", "SVAZ", 1],
        ["over", "overChapter", "REPRE", 50],
        ["info", "unallocated", "SVAZ", 100],
        ["info", "unallocated", "REPRE", 50],
        ["info", "new", "REPRE", null],
        ["info", "gone", "STARY", null]
    ]);
});

test("upozornění přehledu: alokace nad příjmy a bez minulého roku žádné nové/zrušené", () => {
    const s = fixture();
    const repre = M.getBudget(s, 2026, "REPRE");
    repre.expense[0].items[0].allocated = 700; // starší data mohou pravidlo porušovat (model to při zápisu nedovolí)
    const o = M.yearOverview(M.getYear(s, 2026).budgets, null);
    const a = M.overviewAlerts(o).map(x => [x.type, x.code, x.amount || null]);
    assert.deepEqual(a, [["overPlan", "REPRE", 200], ["unallocated", "SVAZ", 100]]);
});
