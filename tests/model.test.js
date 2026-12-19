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
    const d = M.addItem(b, i1.id, { name: "Stát", allocated: 2000, spent: 1000 });
    const a = M.addItem(b, c1.id, { name: "Mzdy", allocated: 1000, spent: 400 });
    const bb = M.addItem(b, c1.id, { name: "Odvody", allocated: 300, spent: 100 });
    const c = M.addItem(b, c2.id, { name: "Nájem", allocated: 500, spent: 450 });
    return { s, b, c1, c2, i1, a, bb, c, d };
}

test("kód rozpočtu se normalizuje a nesmí být duplicitní", () => {
    const { s, b } = fixture();
    assert.equal(b.code, "SVAZ");
    assert.throws(() => M.addBudget(s, 2026, "SVAZ"), /už v roce 2026 existuje/);
    assert.throws(() => M.addBudget(s, 2026, "a b"), /smí obsahovat/);
});

test("pořadí rozpočtů v roce", () => {
    const { s } = fixture();
    M.addBudget(s, 2026, "REPRE");
    M.addBudget(s, 2026, "MLADEZ");
    const codes = () => M.getYear(s, 2026).budgets.map(b => b.code);
    M.moveBudget(s, 2026, "MLADEZ", 0);
    assert.deepEqual(codes(), ["MLADEZ", "SVAZ", "REPRE"]);
    M.moveBudget(s, 2026, "MLADEZ", 99);
    assert.deepEqual(codes(), ["SVAZ", "REPRE", "MLADEZ"]);
    assert.throws(() => M.moveBudget(s, 2026, "XX", 0), /neexistuje/);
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
    assert.deepEqual(sum, { income: 2000, received: 0, allocated: 1800, spent: 950, remaining: 1050, unassigned: 200 }); // zbývá = příjmy − vyčerpáno
});

test("smazání kapitoly maže podstrom; poslední kořenovou nelze smazat", () => {
    const { b, c1, c2, i1 } = fixture();
    M.addChapter(b, null, c1.id, { name: "Pod" });
    assert.deepEqual(M.countSubtree(c1), { chapters: 2, items: 2 });
    M.deleteChapter(b, c1.id);
    assert.equal(b.expense.length, 1);
    assert.throws(() => M.deleteChapter(b, c2.id), /poslední výdajovou/);
    assert.throws(() => M.deleteChapter(b, i1.id), /poslední (kořenovou )?kapitolu zdrojů/);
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
    assert.throws(() => M.moveChapter(b, i1.id, { parentId: c1.id }), /poslední (kořenovou )?kapitolu zdrojů/);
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

test("duplikace rozpočtu: nové id, nový kód, volba částek, pořadí", () => {
    const { s, a } = fixture();
    M.addBudget(s, 2026, "MLADEZ", "Mládež");
    const copy = M.duplicateBudget(s, 2026, "SVAZ", 2026, " svaz2 ", "Kopie", "allocated");
    assert.deepEqual(M.getYear(s, 2026).budgets.map(b => b.code), ["SVAZ", "SVAZ2", "MLADEZ"]);
    assert.equal(copy.name, "Kopie");
    const it = copy.expense[0].items[0];
    assert.notEqual(it.id, a.id);
    assert.equal(it.allocated, 1000);
    assert.equal(it.spent, 0);
    assert.equal(M.duplicateBudget(s, 2026, "SVAZ", 2026, "S3", "", "all").expense[0].items[0].spent, a.spent);
    assert.equal(M.duplicateBudget(s, 2026, "SVAZ", 2026, "S4", "", "none").expense[0].items[0].allocated, 0);
    // zdroj zůstal beze změny
    assert.equal(M.getBudget(s, 2026, "SVAZ").expense[0].items[0].id, a.id);
    assert.throws(() => M.duplicateBudget(s, 2026, "SVAZ", 2026, "MLADEZ"), /už v roce 2026 existuje/);
    assert.throws(() => M.duplicateBudget(s, 2026, "SVAZ", 2026, "špatně"), /Kód rozpočtu/);
    assert.throws(() => M.duplicateBudget(s, 2026, "SVAZ", 2030, "X"), /Cílový rok/);
    M.addYear(s, 2027);
    M.duplicateBudget(s, 2026, "SVAZ", 2027, "SVAZ", "");
    assert.equal(M.getBudget(s, 2027, "SVAZ").name, "SVAZ");
});

test("přejmenování rozpočtu může změnit i kód", () => {
    const { s } = fixture();
    M.addBudget(s, 2026, "MLADEZ", "Mládež");
    assert.equal(M.renameBudget(s, 2026, "SVAZ", "Svaz nový"), "SVAZ");
    assert.equal(M.renameBudget(s, 2026, "SVAZ", "Svaz", "svaz_x"), "SVAZ_X");
    assert.equal(M.getBudget(s, 2026, "SVAZ_X").name, "Svaz");
    assert.throws(() => M.renameBudget(s, 2026, "SVAZ_X", "x", "MLADEZ"), /už v roce/);
    assert.throws(() => M.renameBudget(s, 2026, "SVAZ_X", "x", "a b"), /Kód rozpočtu/);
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
    M.updateItem(b, a.id, { name: "=HYPERLINK(1)", allocated: "1000,5" });
    const csv = M.budgetToCsv(b).split("\r\n");
    assert.match(csv[0], /^Typ;Číslo;Název/);
    assert.ok(csv.some(l => l.startsWith("Položka;1.1;'=HYPERLINK(1);1000,5;")));
    assert.equal(csv[1].split(";")[0], "Kapitola");
});

test("ukázková data mají tři rozpočty", () => {
    const s = M.sampleState(2026);
    assert.deepEqual(M.getYear(s, 2026).budgets.map(b => b.code), ["REPRE", "MLADEZ", "SVAZ"]);
});

test("u výdajů smí skutečnost přesáhnout plán, položka je pak přečerpaná", () => {
    const { b, c1, c2, i1, a, d } = fixture();
    assert.equal(M.isOverspent("expense", a.allocated, a.spent), false);
    M.updateItem(b, a.id, { spent: 1001 });
    assert.equal(a.spent, 1001);
    assert.equal(M.isOverspent("expense", a.allocated, a.spent), true);
    M.updateItem(b, a.id, { allocated: 1200 }); // plán zvýšen → už není přečerpaná
    assert.equal(M.isOverspent("expense", a.allocated, a.spent), false);
    M.updateItem(b, a.id, { allocated: 399 }); // snížení plánu pod skutečnost je povolené
    assert.equal(M.isOverspent("expense", a.allocated, a.spent), true);
    assert.equal(M.addItem(b, c1.id, { name: "X", allocated: 1, spent: 2 }).spent, 2);
    M.updateItem(b, a.id, { allocated: 1000, spent: 1000 }); // rovno není přečerpání
    assert.equal(M.isOverspent("expense", a.allocated, a.spent), false);
    assert.equal(M.isOverspent("income", 0, 100), false, "u příjmů se nezvýrazňuje");
    // příjmy: čerpáno se ručně nezadává (je to součet čerpání výdajů z tohoto zdroje)
    M.updateItem(b, d.id, { spent: 5000 });
    assert.equal(d.spent, 0);
    assert.equal(M.addItem(b, i1.id, { name: "Dar", allocated: 0, spent: 100 }).spent, 0);
});

test("volitelné sloupce u hlavní kapitoly: přidání, hodnoty, součet, pořadí, smazání", () => {
    const { b, c1, c2, a, bb } = fixture();
    const sub = M.addChapter(b, null, c1.id, { name: "Pod" });
    const t = M.addColumn(b, c1.id, { name: "Smlouva" });
    const n = M.addColumn(b, sub.id, { name: "Počet osob", type: "number" }); // podkapitola → hlavní kapitola
    assert.deepEqual(c1.columns.map(c => c.name), ["Smlouva", "Počet osob"]);
    assert.deepEqual(sub.columns, []);
    assert.equal(M.columnsOf(b, sub.id), c1.columns);
    assert.deepEqual(M.columnsOf(b, c2.id), [], "jiná kapitola má vlastní sloupce");
    M.addColumn(b, c2.id, { name: "Smlouva" }); // stejný název v jiné kapitole smí
    assert.throws(() => M.addColumn(b, c1.id, { name: "smlouva" }), /už v kapitole existuje/);
    assert.throws(() => M.addColumn(b, c1.id, { name: " " }), /název/);
    M.updateItem(b, a.id, { extra: { [t.id]: "S-1", [n.id]: "3" } });
    M.updateItem(b, bb.id, { extra: { [n.id]: "2,5", [t.id]: "" } });
    assert.deepEqual(bb.extra, { [n.id]: "2,5" }, "prázdné se neukládá");
    assert.equal(M.chapterColumnSum(c1, n.id), 5.5);
    M.moveColumn(b, n.id, 0);
    assert.deepEqual(c1.columns.map(c => c.name), ["Počet osob", "Smlouva"]);
    const x = M.addColumn(b, c1.id, { name: "Vložený" }, 1);
    assert.deepEqual(c1.columns.map(c => c.name), ["Počet osob", "Vložený", "Smlouva"]);
    M.deleteColumn(b, x.id);
    M.setAmountOrder(b, sub.id, ["remaining", "allocated", "spent"]);
    assert.deepEqual(c1.amountOrder, ["remaining", "allocated", "spent"]);
    M.walkChapters(b, (ch, info) => { if (info.depth === 1) assert.deepEqual(ch.amountOrder, ["remaining", "allocated", "spent"], "pořadí částek je společné pro celý rozpočet"); });
    assert.deepEqual(M.addChapter(b, "expense", null, { name: "Nová" }).amountOrder, ["remaining", "allocated", "spent"], "nová kapitola převezme pořadí");
    M.deleteChapter(b, b.expense[b.expense.length - 1].id);
    assert.throws(() => M.setAmountOrder(b, c1.id, ["allocated", "allocated", "spent"]), /Neplatné/);
    const csv = M.budgetToCsv(b).split("\r\n");
    assert.match(csv[0], /Poznámka;Počet osob;Smlouva$/);
    assert.ok(csv[1].endsWith(";5,5;"), csv[1]);
    M.updateColumn(b, t.id, { name: "Číslo smlouvy" });
    M.deleteColumn(b, n.id);
    assert.deepEqual(a.extra, { [t.id]: "S-1" });
});

test("přesun položky: jiné sloupce cíle → prázdné hodnoty, stejné sloupce → hodnoty zachovány", () => {
    const { b, c1, c2, a, bb } = fixture();
    const t1 = M.addColumn(b, c1.id, { name: "Termín" });
    const p1 = M.addColumn(b, c1.id, { name: "Místo" });
    const t2 = M.addColumn(b, c2.id, { name: "termín" });
    M.updateItem(b, a.id, { extra: { [t1.id]: "červen", [p1.id]: "Praha" } });
    assert.deepEqual(M.moveItemLostColumns(b, a.id, c2.id).map(c => c.name), ["Termín", "Místo"]);
    assert.deepEqual(M.moveItemLostColumns(b, bb.id, c2.id), [], "bez hodnot se nic neztratí");
    assert.deepEqual(M.moveItemLostColumns(b, a.id, c1.id), [], "stejná kapitola");
    M.moveItem(b, a.id, c2.id);
    assert.deepEqual(a.extra, {}, "jiné sloupce: hodnoty prázdné");
    // stejné sloupce (velikost písmen ani pořadí nehrají roli)
    const p2 = M.addColumn(b, c2.id, { name: "MÍSTO" });
    assert.ok(M.sameColumns(c1.columns, c2.columns));
    assert.ok(!M.sameColumns(c1.columns, [{ name: "Termín" }, { name: "Místo", type: "number" }]), "jiný typ");
    M.updateItem(b, a.id, { extra: { [t2.id]: "září", [p2.id]: "Brno" } });
    assert.deepEqual(M.moveItemLostColumns(b, a.id, c1.id), []);
    M.moveItem(b, a.id, c1.id, 0);
    assert.deepEqual(a.extra, { [t1.id]: "září", [p1.id]: "Brno" });
    assert.equal(c1.items[0], a);
});

test("přesun podkapitoly: stejné sloupce cíle hodnoty zachovají, jiné je vyprázdní", () => {
    const { b, c1, c2 } = fixture();
    const t1 = M.addColumn(b, c1.id, { name: "Termín" });
    const m1 = M.addColumn(b, c1.id, { name: "Místo" });
    const t2 = M.addColumn(b, c2.id, { name: "termín" });
    const sub = M.addChapter(b, null, c1.id, { name: "Pod" });
    const it = M.addItem(b, sub.id, { name: "X", allocated: 1, extra: { [t1.id]: "září" } });
    M.moveChapter(b, sub.id, { parentId: null, kind: "expense" });
    assert.deepEqual(sub.columns.map(c => c.name), ["Termín", "Místo"]);
    assert.notEqual(sub.columns[0].id, t1.id);
    assert.deepEqual(it.extra, { [sub.columns[0].id]: "září" });
    // zpět pod Zaměstnance: stejné sloupce → hodnoty zůstanou
    assert.deepEqual(M.moveChapterLostColumns(b, sub.id, { parentId: c1.id }), []);
    M.moveChapter(b, sub.id, { parentId: c1.id });
    assert.deepEqual(sub.columns, []);
    assert.deepEqual(it.extra, { [t1.id]: "září" });
    // pod Služby (jen „termín“): jiné sloupce → ztratí se vyplněný „Termín“, ne prázdné „Místo“
    assert.deepEqual(M.moveChapterLostColumns(b, sub.id, { parentId: c2.id }).map(c => c.id), [t1.id]);
    assert.deepEqual(M.moveChapterLostColumns(b, sub.id, { parentId: null, kind: "expense" }), []);
    M.moveChapter(b, sub.id, { parentId: c2.id });
    assert.deepEqual(it.extra, {});
    assert.ok(m1 && t2);
});

test("přesun kapitoly na zadanou pozici a vnoření do sourozence", () => {
    const { b, c1 } = fixture();
    const p1 = M.addChapter(b, null, c1.id, { name: "P1" });
    const p2 = M.addChapter(b, null, c1.id, { name: "P2" });
    const p3 = M.addChapter(b, null, c1.id, { name: "P3" });
    M.moveChapter(b, p3.id, { parentId: c1.id, index: 0 });
    assert.deepEqual(c1.children.map(c => c.name), ["P3", "P1", "P2"]);
    M.moveChapter(b, p3.id, { parentId: c1.id, index: 2 });
    assert.deepEqual(c1.children.map(c => c.name), ["P1", "P2", "P3"]);
    // vnoření: P2 puštěná na P1 = poslední podkapitola P1, o úroveň níž
    M.moveChapter(b, p2.id, { parentId: p1.id });
    assert.equal(M.findChapter(b, p2.id).number, "1.3.1");
    assert.equal(M.findChapter(b, p2.id).depth, 3);
});

test("převod starších dat: sloupce rozpočtu (verze 2) se zkopírují do hlavních kapitol", () => {
    const old = { version: 2, years: [{ year: 2026, budgets: [{ code: "SVAZ", name: "Svaz", columns: [{ id: "c1", name: "Termín", type: "text" }],
        expense: [{ id: "k1", name: "A", items: [{ id: "p1", name: "A", extra: { c1: "červen", zz: "x" } }], children: [{ id: "k2", name: "Pod", items: [{ id: "p2", extra: { c1: "září" } }], children: [] }] },
                  { id: "k3", name: "B", items: [{ id: "p3", extra: { c1: "říjen" } }], children: [] }],
        income: [{ id: "k4", name: "P", items: [], children: [] }] }] }] };
    const b = M.getBudget(M.normalizeState(old), 2026, "SVAZ");
    const k1 = b.expense[0], k3 = b.expense[1];
    assert.equal(b.columns, undefined);
    assert.deepEqual(k1.columns.map(c => c.name), ["Termín"]);
    assert.deepEqual(k3.columns.map(c => c.name), ["Termín"]);
    assert.notEqual(k1.columns[0].id, k3.columns[0].id, "každá kapitola má vlastní sloupec");
    assert.deepEqual(M.findItem(b, "p1").item.extra, { [k1.columns[0].id]: "červen" });
    assert.deepEqual(M.findItem(b, "p2").item.extra, { [k1.columns[0].id]: "září" });
    assert.deepEqual(M.findItem(b, "p3").item.extra, { [k3.columns[0].id]: "říjen" });
    assert.deepEqual(k1.amountOrder, ["allocated", "spent", "remaining"]);
    assert.deepEqual(b.expense[0].children[0].columns, []);
});

test("převod starých dat: Údaj 1/2 se stanou sloupci", () => {
    const old = { version: 1, years: [{ year: 2026, budgets: [{ code: "SVAZ", name: "Svaz", expense: [
        { id: "k1", name: "Akce", field1Label: "Termín", field2Label: "", items: [{ id: "p1", name: "A", allocated: 10, spent: 0, field1: "červen", field2: "bez názvu" }], children: [
            { id: "k2", name: "Pod", field1Label: "termín", items: [{ id: "p2", name: "B", field1: "září" }], children: [] }] },
        { id: "k3", name: "Jiné", field1Label: "Místo", items: [{ id: "p3", name: "C", field1: "Praha" }], children: [] }
    ], income: [] }] }] };
    const s = M.normalizeState(old);
    const b = M.getBudget(s, 2026, "SVAZ");
    assert.deepEqual(b.expense[0].columns.map(c => c.name), ["Termín", "Údaj 2", "Místo"]);
    const [term, u2] = b.expense[0].columns.map(c => c.id);
    const place = b.expense[1].columns[2].id;
    const it = id => M.findItem(b, id).item;
    assert.deepEqual(it("p1").extra, { [term]: "červen", [u2]: "bez názvu" });
    assert.deepEqual(it("p2").extra, { [term]: "září" });
    assert.deepEqual(it("p3").extra, { [place]: "Praha" });
    assert.equal(b.expense[0].field1Label, undefined);
    assert.equal(it("p1").field1, undefined);
});

test("naplánované výdaje nesmí přesáhnout příjmy", () => {
    const { b, c1, c2, i1, a, d } = fixture(); // příjmy 2000, výdaje 1800
    assert.throws(() => M.addItem(b, c1.id, { name: "X", allocated: 201 }), /vyšší než zdroje/);
    M.addItem(b, c1.id, { name: "X", allocated: 200 }); // přesně na hraně
    assert.throws(() => M.updateItem(b, a.id, { allocated: 1001 }), /vyšší než zdroje/);
    assert.equal(a.allocated, 1000, "nic se nezměnilo");
    assert.throws(() => M.updateItem(b, d.id, { allocated: 1999 }), /vyšší než zdroje/);
    assert.throws(() => M.deleteItem(b, d.id), /vyšší než zdroje/);
    assert.throws(() => M.deleteChapter(b, i1.id), /poslední (kořenovou )?kapitolu zdrojů|vyšší než zdroje/);
    const i2 = M.addChapter(b, "income", null, { name: "Dary" });
    const dar = M.addItem(b, i2.id, { name: "Dar", allocated: 100 });
    M.addItem(b, c2.id, { name: "Y", allocated: 100 }); // výdaje 2100 = příjmy 2100
    assert.throws(() => M.deleteChapter(b, i2.id), /vyšší než zdroje/);
    assert.throws(() => M.moveItem(b, dar.id, c2.id), /vyšší než zdroje/); // z příjmů do výdajů
    assert.throws(() => M.moveChapter(b, i2.id, { parentId: c1.id }), /vyšší než zdroje/);
    M.updateItem(b, d.id, { allocated: 3000 }); // navýšení příjmů jde vždy
    M.moveItem(b, dar.id, c2.id);
    M.deleteItem(b, a.id); // snížení výdajů jde vždy
});

test("rozpočet, který pravidlo porušuje, jde postupně opravit", () => {
    const { b, a, bb, d } = fixture();
    a.allocated = 5000; // např. starší data: výdaje 5800 > příjmy 2000
    M.updateItem(b, a.id, { allocated: 4000 }); // zlepšení projde, i když stále přes
    M.updateItem(b, d.id, { allocated: 2500 });
    assert.throws(() => M.updateItem(b, bb.id, { allocated: 301 }), /vyšší než zdroje/);
    M.updateItem(b, a.id, { name: "Mzdy 2" }); // úprava bez změny částky
});

test("šířka volitelného sloupce: výchozí, nastavení, kontrola rozsahu, kopie", () => {
    const { s, b, c1 } = fixture();
    const sub = M.addChapter(b, null, c1.id, { name: "Pod" });
    const t = M.addColumn(b, c1.id, { name: "Smlouva", width: "150" });
    const n = M.addColumn(b, c1.id, { name: "Počet", type: "number" });
    assert.equal(t.width, 150);
    assert.equal(n.width, undefined, "bez šířky = výchozí");
    assert.equal(M.widthOf(n), M.COLUMN_WIDTH);
    M.updateColumn(b, t.id, { name: "Smlouva č." }); // šířku nemění
    assert.equal(t.width, 150);
    M.updateColumn(b, t.id, { name: "Smlouva č.", width: "" });
    assert.equal(t.width, undefined, "prázdná = výchozí");
    M.updateColumn(b, n.id, { name: "Počet", width: 80 });
    assert.equal(n.width, 80);
    assert.throws(() => M.updateColumn(b, n.id, { name: "Počet", width: 30 }), /40 až 600/);
    assert.throws(() => M.addColumn(b, c1.id, { name: "X", width: "abc" }), /40 až 600/);
    assert.equal(n.width, 80, "po chybě beze změny");
    // podkapitola se stane hlavní: kopie sloupců i se šířkou
    M.moveChapter(b, sub.id, { parentId: null, kind: "expense" });
    assert.deepEqual(sub.columns.map(c => [c.name, c.width]), [["Smlouva č.", undefined], ["Počet", 80]]);
    // uložení a načtení: šířka se zachová, nesmysl se zahodí
    const raw = JSON.parse(JSON.stringify(s));
    raw.years[0].budgets[0].expense[0].columns[0].width = 9999;
    const back = M.normalizeState(raw);
    assert.deepEqual(back.years[0].budgets[0].expense[0].columns.map(c => c.width), [undefined, 80]);
});

test("čerpání po zdrojích: součet u výdaje i u zdroje (příjmové položky)", () => {
    const { s, b, i1, c2, a, c, d } = fixture();
    const d2 = M.addItem(b, i1.id, { name: "Kraj", allocated: 500 });
    assert.deepEqual(M.sourceList(b).map(x => x.number + " " + x.name), ["1.1 Stát", "1.2 Kraj"]);
    // Mzdy: dosud 400 bez určení zdroje; nově 300 ze Státu a 100 z Kraje
    M.updateItem(b, a.id, { spent: 400, sources: { [d.id]: 300, [d2.id]: "100" } });
    assert.equal(a.spent, 400);
    assert.equal(d.spent, 300, "čerpáno zdroje = součet čerpání výdajů z něj");
    assert.equal(d2.spent, 100);
    // bez zadaného celku zůstává část bez určení zdroje (0) stejná
    M.updateItem(b, a.id, { sources: { [d.id]: 350 } });
    assert.equal(a.spent, 350);
    assert.equal(d.spent, 350);
    assert.equal(d2.spent, 0);
    assert.deepEqual(M.sourceUsage(b), { [d.id]: 350 });
    assert.equal(M.budgetSummary(b).spent, 350 + 100 + 450, "dashboard počítá se součtem");
    // kontroly
    assert.throws(() => M.updateItem(b, a.id, { spent: 100, sources: { [d.id]: 350 } }), /menší než součet/);
    assert.throws(() => M.updateItem(b, a.id, { sources: { [d.id]: 2500 } }), /víc než alokováno/); // zdroj se přečerpat nesmí
    assert.throws(() => M.updateItem(b, a.id, { sources: { [c.id]: 10 } }), /neexistuje/, "zdrojem je jen příjmová položka");
    assert.equal(d.spent, 350, "neúspěšná změna nic nezměnila");
    // příjem, ze kterého se čerpá, nejde smazat ani přesunout do výdajů
    assert.throws(() => M.deleteItem(b, d.id), /se čerpá u 1 výdajové položky/);
    const i2 = M.addChapter(b, "income", null, { name: "Další" });
    M.moveItem(b, d2.id, i2.id);
    M.updateItem(b, a.id, { sources: { [d.id]: 300, [d2.id]: 50 } });
    assert.throws(() => M.deleteChapter(b, i2.id), /se čerpá/);
    assert.throws(() => M.moveChapter(b, i2.id, { parentId: c2.id }), /se čerpá/);
    M.updateItem(b, a.id, { sources: { [d.id]: 350 } });
    assert.throws(() => M.moveItem(b, a.id, i1.id), /čerpání po zdrojích/);
    // smazání výdaje vrátí čerpání zdroje
    M.deleteItem(b, a.id);
    assert.equal(d.spent, 0);
    // kopie rozpočtu se zachováním částek převede zdroje na nová id
    const x = M.addItem(b, c2.id, { name: "Xerox", allocated: 50, spent: 20, sources: { [d.id]: 20 } });
    assert.equal(d.spent, 20);
    const copy = M.duplicateBudget(s, 2026, "SVAZ", 2026, "KOPIE", "Kopie", "all");
    const cd = M.sourceList(copy)[0];
    const cx = copy.expense[1].items.find(it => it.name === "Xerox");
    assert.deepEqual(cx.sources, { [cd.id]: 20 });
    assert.notEqual(cd.id, d.id);
    assert.equal(cd.item.spent, 20);
    const reset = M.duplicateBudget(s, 2026, "SVAZ", 2026, "NULA", "Nula", "allocated");
    assert.deepEqual(reset.expense[1].items.find(it => it.name === "Xerox").sources, {});
    // import: neplatné zdroje se zahodí
    const raw = JSON.parse(JSON.stringify(s));
    raw.years[0].budgets[0].expense[1].items.find(it => it.name === "Xerox").sources = { neexistuje: 5, [d.id]: 20 };
    const n = M.normalizeState(raw);
    assert.deepEqual(n.years[0].budgets[0].expense[1].items.find(it => it.name === "Xerox").sources, { [d.id]: 20 });
    assert.equal(x.spent, 20);
});

test("práva k čerpání po zdrojích", () => {
    assert.equal(M.canViewSpending(M.FULL_RIGHTS), true);
    assert.equal(M.canViewSpending(M.NO_RIGHTS), false);
    assert.equal(M.canViewSpending(Object.assign({}, M.NO_RIGHTS, { spending: "view" })), true);
    assert.equal(M.canEditAnyField(Object.assign({}, M.NO_RIGHTS, { spending: "view" })), false);
    assert.equal(M.canEditAnyField(Object.assign({}, M.NO_RIGHTS, { spending: "edit" })), true);
});

test("čerpání ze zdroje nesmí přesáhnout přiděleno zdroje", () => {
    const { b, c2, i1, a, bb, d } = fixture(); // d: přiděleno 2000
    M.addItem(b, i1.id, { name: "Rezerva", allocated: 1000 }); // aby šlo d snížit (výdaje ≤ příjmy)
    M.updateItem(b, a.id, { spent: 999, sources: { [d.id]: 999 } });
    M.updateItem(b, bb.id, { spent: 300, sources: { [d.id]: 300 } });
    assert.equal(d.spent, 1299);
    M.updateItem(b, d.id, { allocated: 1299 }); // rovno je v pořádku
    assert.throws(() => M.updateItem(b, a.id, { spent: 1000, sources: { [d.id]: 1000 } }), /by bylo 1\s?300,00\sKč, víc než alokováno/);
    assert.throws(() => M.addItem(b, c2.id, { name: "X", allocated: 10, spent: 10, sources: { [d.id]: 10 } }), /víc než alokováno/);
    assert.throws(() => M.updateItem(b, d.id, { allocated: 1298 }), /nesmí být nižší než čerpání/);
    assert.equal(d.allocated, 1299, "nic se nezměnilo");
    M.updateItem(b, bb.id, { spent: 200, sources: { [d.id]: 200 } }); // snížení projde vždy
    assert.equal(d.spent, 1199);
});

test("historie změn: viditelnost podle skrytých sloupců a práva k čerpání po zdrojích", () => {
    const rights = (hidden, spending) => Object.assign({}, M.NO_RIGHTS, { hidden: new Set(hidden), spending });
    const e = field => ({ entity: "item", action: "update", field });
    assert.equal(M.historyVisible(e("allocated"), rights([], "none")), true);
    assert.equal(M.historyVisible(e("allocated"), rights(["allocated"], "none")), false);
    assert.equal(M.historyVisible(e("note"), rights(["note"], "none")), false);
    assert.equal(M.historyVisible(e("spent"), rights(["spent"], "edit")), false);
    assert.equal(M.historyVisible(e("source:abc"), rights([], "none")), false, "rozpad čerpání bez práva nevidí");
    assert.equal(M.historyVisible(e("source:abc"), rights([], "view")), true);
    assert.equal(M.historyVisible(e("source:abc"), rights(["spent"], "edit")), false, "skryté čerpáno skryje i zdroje");
    assert.equal(M.historyVisible(e("extra:col1"), rights(["col1"], "none")), false);
    assert.equal(M.historyVisible(e("extra:col2"), rights(["col1"], "none")), true);
    assert.equal(M.historyVisible({ entity: "item", action: "insert" }, rights(["allocated", "spent", "note"], "none")), true);
    assert.equal(M.historyVisible(e("allocated"), null), true, "bez práv (správce) vidí vše");
    assert.equal(M.historyVisible({ entity: "column", entity_id: "col1", action: "insert" }, rights(["col1"], "none")), false, "skrytý sloupec ani jeho změny");
});

test("historie změn: pole formuláře, do kterého jde hodnotu vrátit", () => {
    const e = (field, action) => ({ entity: "item", action: action || "update", field });
    assert.equal(M.historyFormField(e("allocated")), "allocated");
    assert.equal(M.historyFormField(e("name")), "name");
    assert.equal(M.historyFormField(e("extra:abc")), "x_abc");
    assert.equal(M.historyFormField(e("source:src1")), "src_src1");
    assert.equal(M.historyFormField(e("chapter", "move")), null, "přesun se nevrací");
    assert.equal(M.historyFormField(e(null, "delete")), null);
    assert.equal(M.historyFormField({ entity: "chapter", action: "update", field: "name" }), null);
});

test("rok lze přejmenovat a smazat", () => {
    const { s } = fixture();
    M.addYear(s, 2027, 2026);
    assert.throws(() => M.renameYear(s, 2026, 2027), /už existuje/);
    assert.throws(() => M.renameYear(s, 2026, 3500), /Neplatný rok/);
    M.renameYear(s, 2026, 2030);
    assert.deepEqual(s.years.map(y => y.year), [2027, 2030]);
    assert.equal(M.getYear(s, 2030).budgets[0].code, "SVAZ");
    M.deleteYear(s, 2030);
    assert.deepEqual(s.years.map(y => y.year), [2027]);
});

test("uzavřený rok: jen ke čtení, nejde přejmenovat ani smazat, zámek přežije uložení", () => {
    const { s } = fixture();
    const b = M.getYear(s, 2026).budgets[0];
    assert.equal(M.isBudgetLocked(s, b), false);
    M.setYearLocked(s, 2026, true);
    assert.equal(M.isYearLocked(s, 2026), true);
    assert.equal(M.isBudgetLocked(s, b), true);
    assert.throws(() => M.renameYear(s, 2026, 2030), /uzavřený/);
    assert.throws(() => M.deleteYear(s, 2026), /uzavřený/);
    const r = M.readOnlyRights(M.FULL_RIGHTS);
    assert.equal(r.structure || r.allocated || r.spent || r.extra || r.note || r.columns, false);
    assert.equal(r.spending, "view");
    assert.equal(M.normalizeState(JSON.parse(JSON.stringify(s))).years[0].locked, true);
    M.setYearLocked(s, 2026, false);
    assert.equal(M.isYearLocked(s, 2026), false);
    M.renameYear(s, 2026, 2030);
});

test("nový rok: výběr rozpočtů a kopie bez struktury", () => {
    const { s } = fixture();
    M.addBudget(s, 2026, "MLADEZ", "Mládež");
    M.addYear(s, 2027, 2026, { codes: ["MLADEZ"] });
    assert.deepEqual(M.getYear(s, 2027).budgets.map(b => b.code), ["MLADEZ"]);
    M.addYear(s, 2028, 2026, { structure: false });
    const b28 = M.getBudget(s, 2028, "SVAZ");
    assert.deepEqual(M.getYear(s, 2028).budgets.map(b => b.code), ["SVAZ", "MLADEZ"]);
    assert.equal(b28.name, "Svaz");
    assert.equal(b28.expense.length + b28.income.length, 0);
    M.addYear(s, 2029, 2026, { codes: [] });
    assert.equal(M.getYear(s, 2029).budgets.length, 0);
});

test("nastavení aplikace: výchozí hodnoty a ověření", () => {
    assert.deepEqual(M.normalizeAppSettings(null), Object.assign({}, M.APP_SETTINGS_DEFAULTS));
    const n = M.normalizeAppSettings({ org_name: "  Svaz ", warn_percent: 80, idle_minutes: 30, default_theme: "dark", admin_contact: "a@b.cz" });
    assert.equal(n.orgName, "Svaz");
    assert.equal(n.warnPercent, 80);
    assert.equal(n.idleMinutes, 30);
    assert.equal(n.defaultTheme, "dark");
    assert.equal(n.adminContact, "a@b.cz");
    const bad = M.normalizeAppSettings({ warnPercent: 0, idleMinutes: -5, defaultTheme: "modry" });
    assert.equal(bad.warnPercent, 90);
    assert.equal(bad.idleMinutes, 0);
    assert.equal(bad.defaultTheme, "system");
    assert.equal(M.appTitle(n), "Rozpočet Svaz");
    assert.equal(M.appTitle({ orgName: "" }), "Rozpočet");
});

test("barva ukazatele čerpání podle hranice", () => {
    assert.equal(M.ratioLevel(0, 1000, 90), "");
    assert.equal(M.ratioLevel(899, 1000, 90), "");
    assert.equal(M.ratioLevel(900, 1000, 90), "warn");
    assert.equal(M.ratioLevel(1000, 1000, 90), "full");
    assert.equal(M.ratioLevel(1001, 1000, 90), "over");
    assert.equal(M.ratioLevel(50, 0, 90), "over");
    assert.equal(M.ratioLevel(0, 0, 90), "");
    assert.equal(M.ratioLevel(990, 1000, 100), "", "hranice 100 % = bez oranžové");
});

test("osobní nastavení: normalizace, start, výchozí sbalení", () => {
    assert.deepEqual(M.normalizePrefs(null), JSON.parse(JSON.stringify(M.PREFS_DEFAULTS)));
    const p = M.normalizePrefs({
        start: "fixed", startYear: "current", startBudget: "SVAZ", lastYear: 2026, lastBudget: "repre",
        expand: "main", density: "compact", collapsed: { b1: ["c1", 5] }, hidden: { "2026:SVAZ": ["spent", "col:Faktura", "zlo"], "2026:REPRE": [], SVAZ: ["spent"] }
    });
    assert.equal(p.start, "fixed");
    assert.equal(p.startYear, "current");
    assert.equal(p.lastBudget, null, "kód rozpočtu jen velkými písmeny");
    assert.deepEqual(p.collapsed, { b1: ["c1"] });
    assert.deepEqual(p.hidden, { "2026:SVAZ": ["spent", "col:Faktura"] }, "skryté sloupce pro rok a rozpočet");
    assert.equal(M.normalizePrefs({}).expand, "last", "výchozí: pamatovat si z minula");
    assert.equal(M.normalizePrefs({ expand: "all" }).expand, "all");
    assert.equal(p.density, "compact");
    // hustota: uložené "normal" = Velké, "compact" = Normální (dřívější volby beze změny vzhledu), "dense" = Kompaktní
    assert.equal(M.normalizePrefs({ density: "dense" }).density, "dense");
    assert.equal(M.normalizePrefs({ density: "normal" }).density, "normal");
    assert.equal(M.normalizePrefs({ density: "obri" }).density, "normal", "neznámá hodnota = výchozí");
    assert.equal(M.normalizePrefs({}).density, "normal", "výchozí zůstává Velké (dřívější Běžné)");
    // režim zobrazení / úprav: výchozí zobrazení, úpravy jen při výslovném true
    assert.equal(M.normalizePrefs({}).editMode, false);
    assert.equal(M.normalizePrefs({ editMode: true }).editMode, true);
    assert.equal(M.normalizePrefs({}).tourDone, false, "úvodní průvodce zatím neproběhl");
    assert.equal(M.normalizePrefs({ tourDone: true }).tourDone, true);
    assert.equal(M.normalizePrefs({ tourDone: "ano" }).tourDone, false);
    assert.equal(M.normalizePrefs({ editMode: "ano" }).editMode, false);
    assert.deepEqual(M.startTarget(p, 2027), { view: "budget", year: 2027, budget: "SVAZ" });
    // výchozí start = Přehled aktuálního roku; když rok ještě není, nejnovější
    assert.equal(M.normalizePrefs({}).start, "overview");
    assert.deepEqual(M.startTarget({ lastYear: 2025, lastBudget: "MLADEZ" }, 2027, [2025, 2026, 2027]), { view: "overview", year: 2027, budget: "MLADEZ" });
    assert.deepEqual(M.startTarget({}, 2027, [2024, 2026, 2025]), { view: "overview", year: 2026, budget: null }, "bez aktuálního roku nejnovější");
    assert.deepEqual(M.startTarget({}, 2027, []), { view: "overview", year: 2027, budget: null });
    // "last" uložené dřív (bez startV) byl jen starý výchozí → nový výchozí; vědomá volba (startV 2) zůstává
    assert.equal(M.normalizePrefs({ start: "last" }).start, "overview");
    assert.equal(M.normalizePrefs({ start: "last", startV: 2 }).start, "last");
    assert.equal(M.normalizePrefs(M.normalizePrefs({ start: "last", startV: 2 })).start, "last", "uložení a načtení volbu nemění");
    assert.deepEqual(M.startTarget({ start: "last", startV: 2, lastYear: 2025, lastBudget: "MLADEZ" }, 2027), { view: null, year: 2025, budget: "MLADEZ" });
    assert.deepEqual(M.startTarget({ start: "fixed" }, 2027), { view: null, year: null, budget: null }, "pevný bez volby = poslední");

    const { b, c1, c2 } = fixture();
    const sub = M.addChapter(b, "expense", c1.id, { name: "Podkapitola" });
    assert.deepEqual(M.defaultCollapsed(b, "all"), []);
    assert.deepEqual(M.defaultCollapsed(b, "last"), []);
    const main = M.defaultCollapsed(b, "main");
    assert.ok(main.includes(c1.id) && main.includes(c2.id) && !main.includes(sub.id), "jen hlavní kapitoly");
    const prefs = M.normalizePrefs({ expand: "main" });
    M.setChapterCollapsed(prefs, b, c1.id, false);
    assert.ok(!prefs.collapsed[b.id].includes(c1.id) && prefs.collapsed[b.id].includes(c2.id), "první změna vychází z výchozího");
    for (let i = 0; i < 70; i++) M.setChapterCollapsed(prefs, { id: "x" + i, expense: [], income: [] }, "c", true);
    assert.equal(Object.keys(prefs.collapsed).length, 60, "pamatuje si jen posledních 60 rozpočtů");
    assert.ok(!(b.id in prefs.collapsed), "nejstarší zapomenut");
});

test("rozpočet bez kódu: skrytý kód se vygeneruje, kopie do jiného roku ho zachová", () => {
    const s = M.createState();
    M.addYear(s, 2026);
    M.addYear(s, 2027);
    const a = M.addBudget(s, 2026, "", "Svaz");
    assert.match(a.code, /^R[0-9A-F]{10}$/);
    assert.notEqual(M.addBudget(s, 2026, null, "Mládež").code, a.code);
    const same = M.duplicateBudget(s, 2026, a.code, 2026, "", "Svaz (kopie)");
    assert.notEqual(same.code, a.code, "stejný rok = nový kód");
    const next = M.duplicateBudget(s, 2026, a.code, 2027, "", "");
    assert.equal(next.code, a.code, "jiný rok = pokračuje stejný rozpočet");
    assert.equal(next.name, "Svaz", "prázdný název = název zdroje");
    assert.notEqual(M.duplicateBudget(s, 2026, a.code, 2027, "", "Druhý").code, a.code, "obsazený kód = nový");
});

test("typy sloupců: měna, datum a termín", () => {
    const { b, c1, a } = fixture();
    const eur = M.addColumn(b, c1.id, { name: "Cena EUR", type: "currency:EUR" });
    const kc = M.addColumn(b, c1.id, { name: "Koruny", type: "currency" });
    const d = M.addColumn(b, c1.id, { name: "Datum", type: "date" });
    const r = M.addColumn(b, c1.id, { name: "Termín", type: "range" });
    const x = M.addColumn(b, c1.id, { name: "Jiné", type: "currency:eur" });
    assert.equal(eur.type, "currency:EUR");
    assert.equal(kc.type, "currency:CZK", "měna bez kódu = koruny");
    assert.equal(x.type, "text", "neplatný typ = text");
    assert.equal(M.columnKind(eur), "currency");
    assert.equal(M.columnCurrency(eur), "EUR");
    assert.ok(M.isSumColumn(eur) && !M.isSumColumn(d) && !M.isSumColumn(r));

    // data: ruční zápis i ISO, neplatné datum, rok podle rozpočtu
    assert.equal(M.parseDate("1. 3. 2026"), "2026-03-01");
    assert.equal(M.parseDate("1.3.26"), "2026-03-01");
    assert.equal(M.parseDate("2026-03-01"), "2026-03-01");
    assert.equal(M.parseDate("1. 3.", 2027), "2027-03-01");
    assert.equal(M.parseDate("31. 2. 2026"), null);
    assert.equal(M.parseDate("zítra"), null);
    assert.equal(M.parseDate(""), "");
    assert.equal(M.formatDate("2026-03-01"), "1. 3. 2026");

    // termín
    assert.equal(M.parseRange("1.3.2026", "5.3.2026"), "2026-03-01/2026-03-05");
    assert.equal(M.parseRange("1.3.2026", ""), "2026-03-01/2026-03-01", "jen začátek = jednodenní");
    assert.equal(M.parseRange("", ""), "");
    assert.throws(() => M.parseRange("5.3.2026", "1.3.2026"), /dřív/);
    assert.equal(M.formatRange("2026-03-01/2026-03-05"), "1. 3. – 5. 3. 2026");
    assert.equal(M.formatRange("2025-12-30/2026-01-02"), "30. 12. 2025 – 2. 1. 2026");
    assert.equal(M.formatRange("2026-03-01/2026-03-01"), "1. 3. 2026");

    // termín bez roku: stejná uložená hodnota, v tabulce a exportu jen den a měsíc
    const ny = M.addColumn(b, c1.id, { name: "Kdy", type: "range-noyear" });
    assert.equal(ny.type, "range-noyear");
    assert.equal(M.columnKind(ny), "range");
    assert.ok(M.isNoYearRange(ny) && !M.isNoYearRange(r));
    assert.equal(M.widthOf(ny), 130);
    assert.equal(M.formatRangeShort("2026-05-03/2026-05-10"), "3. 5. – 10. 5.");
    assert.equal(M.formatRangeShort("2025-12-30/2026-01-02"), "30. 12. – 2. 1.");
    assert.equal(M.formatRangeShort("2026-05-03/2026-05-03"), "3. 5.");
    assert.equal(M.formatColumnValue(ny, "2026-05-03/2026-05-10"), "3. 5. – 10. 5.");
    assert.equal(M.formatColumnValue(ny, "2026-05-03/2026-05-10", true), "3. 5. – 10. 5. 2026");
    assert.equal(M.formatColumnValue(r, "2026-05-03/2026-05-10"), "3. 5. – 10. 5. 2026", "běžný termín beze změny");
    assert.equal(M.normalizeColumnValue(ny, "3. 5. – 10. 5.", 2026), "2026-05-03/2026-05-10");
    // jen rok rozpočtu
    assert.throws(() => M.normalizeColumnValue(ny, "28. 12. 2026 – 3. 1. 2027", 2026), /v roce 2026/);
    assert.throws(() => M.checkRangeYear(ny, "2025-05-03/2025-05-04", 2026), /v roce 2026/);
    assert.equal(M.checkRangeYear(ny, "2026-05-03/2026-05-04", 2026), "2026-05-03/2026-05-04");
    assert.equal(M.checkRangeYear(r, "2025-05-03/2025-05-04", 2026), "2025-05-03/2025-05-04", "běžný termín bez omezení");
    assert.equal(M.normalizeColumnValue(r, "28. 12. 2026 – 3. 1. 2027", 2026), "2026-12-28/2027-01-03");
    M.deleteColumn(b, ny.id);

    // ukládání a zobrazení hodnot
    assert.equal(M.normalizeColumnValue(d, "1.3.2026"), "2026-03-01");
    assert.throws(() => M.normalizeColumnValue(d, "1.13.2026"), /datum/);
    assert.equal(M.normalizeColumnValue(r, "1. 3. 2026 – 5. 3. 2026"), "2026-03-01/2026-03-05");
    assert.throws(() => M.normalizeColumnValue(eur, "abc"), /číslo/);
    assert.equal(M.formatColumnValue(d, "2026-03-01"), "1. 3. 2026");
    assert.equal(M.formatColumnValue(d, "nějaký text"), "nějaký text", "starší hodnota zůstane");
    assert.match(M.formatColumnValue(eur, "1234,5").replace(/\s/g, " "), /^1 234,50 €$/);
    assert.match(M.formatColumnValue(kc, "100"), /100,00\sKč/);

    // součet měny v kapitole, export: měna číslem, datum a termín čitelně
    a.extra[eur.id] = "10,5"; a.extra[d.id] = "2026-03-01"; a.extra[r.id] = "2026-03-01/2026-03-05";
    assert.equal(M.chapterColumnSum(c1, eur.id), 10.5);
    const rows = M.flattenBudget(b);
    const names = M.csvColumnNames(b);
    const ch = rows.find(row => row.type === "chapter" && row.name === c1.name);
    const it = rows.find(row => row.type === "item" && row.name === a.name);
    assert.equal(ch.extra[names.indexOf("Cena EUR")], 10.5);
    assert.equal(it.extra[names.indexOf("Datum")], "1. 3. 2026");
    assert.equal(it.extra[names.indexOf("Termín")], "1. 3. – 5. 3. 2026");

    // jiná měna = jiné sloupce (hodnoty se přesunem nepřevádějí)
    assert.ok(!M.sameColumns([{ name: "Cena", type: "currency:EUR" }], [{ name: "Cena", type: "currency:USD" }]));
    // změna měny i načtení dat zachová typ
    M.updateColumn(b, eur.id, { name: eur.name, type: "currency:USD" });
    assert.equal(eur.type, "currency:USD");
    const s2 = M.normalizeState(JSON.parse(JSON.stringify({ version: M.SCHEMA_VERSION, years: [{ year: 2026, budgets: [b] }] })));
    const root = s2.years[0].budgets[0].expense.find(c => c.id === c1.id);
    assert.deepEqual(root.columns.map(c => c.type), ["currency:USD", "currency:CZK", "date", "range", "text"]);
});

test("částky s haléři: zaokrouhlení na haléře, součty bez chyb plovoucí čárky, formát Excelu", () => {
    assert.equal(M.toAmount("1 234,567 Kč"), 1234.57);
    assert.equal(M.toAmount("0,1"), 0.1);
    assert.ok(isNaN(M.toAmount("abc")));
    const s = M.createState();
    M.addYear(s, 2026);
    const b = M.addBudget(s, 2026, "h", "Haléře");
    const ch = M.addChapter(b, "expense", null, { name: "K" });
    const inc = M.addChapter(b, "income", null, { name: "P" });
    M.addItem(b, inc.id, { name: "Dotace", allocated: "100" });
    const x = M.addItem(b, ch.id, { name: "A", allocated: "0,1", spent: "0,005" });
    M.addItem(b, ch.id, { name: "B", allocated: "0,2" });
    assert.equal(x.spent, 0.01, "uloží se na haléře jako v databázi");
    const t = M.chapterTotals(ch);
    assert.equal(t.allocated, 0.3);
    assert.equal(t.remaining, 0.29);
    M.updateItem(b, x.id, { allocated: "12,345" });
    assert.equal(x.allocated, 12.35);
    assert.match(M.XL.MONEY, /#,##0\.00" Kč"/);
    assert.match(M.XL.currencyFmt("EUR"), /^#,##0\.00 "€"/);
    assert.match(M.formatCurrency(5, "CZK").replace(/\s/g, " "), /^5,00 Kč$/);
});

test("vyrovnání přečerpané položky z kterékoli výdajové položky rozpočtu, zdroje jen v kapitole", () => {
    const { b, c1, a } = fixture();
    const c2 = b.expense[1];
    const sub = M.addChapter(b, "expense", c2.id, { name: "Podkapitola" });
    const x = M.addItem(b, sub.id, { name: "Strava", allocated: 100, spent: 0 });
    const fin = M.addItem(b, c2.id, { name: "Hotovo", allocated: 0, spent: 0 });
    M.setItemFinal(b, fin.id, true);
    const o = M.addItem(b, c1.id, { name: "Přečerpaná", allocated: 100, spent: 160 });
    const t = M.settleTargets(b, o.id);
    assert.ok(t.some(z => z.item.id === x.id && z.ok && z.take === 60 && z.root.id === c2.id && !z.same), "nabízí položku z jiné kapitoly");
    assert.ok(!t.some(z => z.item.id === fin.id), "konečnou ne");
    assert.ok(t.some(z => z.item.id === a.id && z.same));
    assert.ok(!t.some(z => b.income.some(r => r.items.includes(z.item))), "zdroje ne");
    M.settleItem(b, o.id, x.id);
    assert.equal(o.allocated, 160);
    assert.equal(x.allocated, 40);
    // zamčená kapitola cíle se nenabízí ani nemění
    const o2 = M.addItem(b, c1.id, { name: "Přečerpaná 2", allocated: 0, spent: 10 });
    M.setChapterFinal(b, sub.id, true);
    assert.ok(!M.settleTargets(b, o2.id).some(z => z.item.id === x.id));
    assert.throws(() => M.settleItem(b, o2.id, x.id), /uzamčen|zamčen/);
});

test("konečná položka je jen pro čtení, vyrovnání alokace v kapitole", () => {
    const { s, b, c1, a, bb } = fixture();
    // Mzdy 1000/400, Odvody 300/100; konečné Mzdy → přebytek 600 do Odvodů
    assert.equal(M.settleDiff("expense", a), 0, "nekonečná a nepřečerpaná se nevyrovnává");
    M.setItemFinal(b, a.id, true);
    assert.ok(M.isFinal(a));
    assert.throws(() => M.updateItem(b, a.id, { name: "x" }), /konečná/);
    assert.throws(() => M.deleteItem(b, a.id), /konečná/);
    const c2 = b.expense[1];
    M.moveItem(b, a.id, c2.id); // konečnou položku lze přesouvat
    M.moveItem(b, a.id, c1.id, 0);
    assert.ok(M.isFinal(a));
    M.shiftItem(b, a.id, 1);
    assert.equal(M.settleDiff("expense", a), 600);
    assert.deepEqual(M.settleTargets(b, a.id).filter(t => t.same).map(t => [t.item.id, t.ok]), [[bb.id, true]]);
    M.settleItem(b, a.id, bb.id);
    assert.equal(a.allocated, 400);
    assert.equal(bb.allocated, 900);
    assert.equal(M.settleDiff("expense", a), 0);
    assert.ok(M.isFinal(a), "zůstává konečná");
    // přečerpaná položka: chybějící částka jen z nevyčerpané alokace, ne z konečné položky
    const o = M.addItem(b, c1.id, { name: "Dohody", allocated: 100, spent: 1000 });
    assert.equal(M.settleDiff("expense", o), -900);
    assert.throws(() => M.updateItem(b, o.id, { allocated: 50 }), /jen zvýšit/); // přečerpaná: alokace jen nahoru
    assert.throws(() => M.settleItem(b, o.id, a.id), /konečná/);
    assert.deepEqual(M.settleTargets(b, o.id).filter(t => t.same).map(t => [t.ok, t.take]), [[true, 800]]); // Odvody: volné jen 800 z 900
    M.settleItem(b, o.id, bb.id); // převede se jen 800, deficit se zmenší na 100
    assert.equal(o.allocated, 900);
    assert.equal(bb.allocated, 100);
    assert.equal(M.settleDiff("expense", o), -100);
    assert.deepEqual(M.settleTargets(b, o.id).filter(t => t.same).map(t => t.ok), [false]);
    assert.throws(() => M.settleItem(b, o.id, bb.id), /nevyčerpan/);
    const z = M.addItem(b, c1.id, { name: "Rezerva", allocated: 100, spent: 0 });
    M.settleItem(b, o.id, z.id);
    assert.equal(o.allocated, 1000);
    assert.equal(z.allocated, 0);
    // odemčení
    M.setItemFinal(b, a.id, false);
    M.updateItem(b, a.id, { name: "Mzdy 2" });
    // uložení a načtení zachová označení, kopie roku ho nepřenese
    M.setItemFinal(b, a.id, true);
    const back = M.normalizeState(JSON.parse(JSON.stringify(s)));
    assert.ok(M.isFinal(M.findItem(back.years[0].budgets[0], a.id).item));
    M.addYear(s, 2027, 2026, { keepAmounts: true });
    const copy = s.years.find(y => y.year === 2027).budgets[0];
    let anyFinal = false;
    M.walkChapters(copy, ch => ch.items.forEach(it => { if (M.isFinal(it)) anyFinal = true; }));
    assert.equal(anyFinal, false);
});

test("historie změn: filtry částky / kapitoly a položky / ostatní", () => {
    const e = (entity, action, field) => ({ entity, action, field });
    assert.equal(M.historyCategory(e("item", "update", "allocated")), "amounts");
    assert.equal(M.historyCategory(e("item", "update", "spent")), "amounts");
    assert.equal(M.historyCategory(e("item", "update", "source:abc")), "amounts");
    assert.equal(M.historyCategory(e("item", "insert", null)), "structure");
    assert.equal(M.historyCategory(e("item", "delete", null)), "structure");
    assert.equal(M.historyCategory(e("item", "move", null)), "structure");
    assert.equal(M.historyCategory(e("item", "update", "name")), "structure");
    assert.equal(M.historyCategory(e("chapter", "update", "name")), "structure");
    assert.equal(M.historyCategory(e("chapter", "insert", null)), "structure");
    assert.equal(M.historyCategory(e("item", "update", "note")), "other");
    assert.equal(M.historyCategory(e("item", "update", "extra:x")), "other");
    assert.equal(M.historyCategory(e("item", "update", "final")), "other");
    assert.equal(M.historyCategory(e("column", "insert", null)), "other");
    assert.equal(M.historyMatches(e("item", "update", "spent"), ["amounts", "other"]), true);
    assert.equal(M.historyMatches(e("item", "move", null), ["amounts", "other"]), false);
    assert.equal(M.historyMatches(e("item", "move", null), []), false);
});

test("osobní nastavení: filtry historie per záložka", () => {
    const p = M.normalizePrefs({ historyFilters: { new: ["amounts", "bad"], all: [], budget: "x", users: ["other"], evil: ["amounts"] } });
    assert.deepEqual(p.historyFilters, { new: ["amounts"], all: [] });
    assert.deepEqual(M.normalizePrefs(null).historyFilters, {});
});

test("podkapitola může stát mezi položkami (společné pořadí a číslování)", () => {
    const { b, c1, a, bb } = fixture();
    const sub = M.addChapter(b, "expense", c1.id, { name: "Sub" });
    const kind = ch => M.entries(ch).map(e => e.type === "item" ? e.item.name : "#" + e.chapter.name);
    assert.deepEqual(kind(c1), ["Mzdy", "Odvody", "#Sub"]);
    // přesun podkapitoly mezi položky (pořadí 1 = za první položku)
    M.moveChapter(b, sub.id, { parentId: c1.id, mixed: 1 });
    assert.deepEqual(kind(c1), ["Mzdy", "#Sub", "Odvody"]);
    assert.equal(M.findChapter(b, sub.id).number, "1.2");
    const fo = M.findItem(b, bb.id);
    assert.equal(M.itemNumber(fo.chapterInfo, fo.chapter, fo.index), "1.3");
    assert.deepEqual(M.flattenBudget(b).filter(r => r.root === c1.id).map(r => r.number), ["1", "1.1", "1.2", "1.3"]);
    // nová položka „pod Mzdy“ jde hned za ni (před podkapitolu), bez pozice za poslední položku
    M.addItem(b, c1.id, { name: "Nová" }, 1);
    M.addItem(b, c1.id, { name: "Konec" });
    assert.deepEqual(kind(c1), ["Mzdy", "Nová", "#Sub", "Odvody", "Konec"]);
    // smazání položky před podkapitolou ji posune o místo výš
    M.deleteItem(b, a.id);
    assert.deepEqual(kind(c1), ["Nová", "#Sub", "Odvody", "Konec"]);
    // posun o jedno místo mezi položkami a podkapitolami
    M.shiftItem(b, bb.id, -1);
    assert.deepEqual(kind(c1), ["Nová", "Odvody", "#Sub", "Konec"]);
    M.shiftChapter(b, sub.id, 1);
    assert.deepEqual(kind(c1), ["Nová", "Odvody", "Konec", "#Sub"]);
    assert.equal(M.entryPos(b, sub.id).index, 3);
    // přesun položky na konkrétní místo mezi položkami a podkapitolami
    M.moveItem(b, bb.id, c1.id, undefined, 3);
    assert.deepEqual(kind(c1), ["Nová", "Konec", "#Sub", "Odvody"]);
    // místo se zachová i přes uložení (normalizace)
    const again = M.normalizeState(JSON.parse(JSON.stringify(M.createState ? { version: 1, years: [{ year: 2026, budgets: [b] }] } : {})));
    const b2 = again.years[0].budgets[0];
    assert.deepEqual(kind(M.findChapter(b2, c1.id).chapter), ["Nová", "Konec", "#Sub", "Odvody"]);
});

test("upozornění: prahy a normalizace nastavení", () => {
    assert.deepEqual(M.parseThresholds("100, 80 %; 80, 0, 5000, 50"), [50, 80, 100]);
    assert.deepEqual(M.parseThresholds(""), []);
    const d = M.normalizeNotify(null);
    assert.deepEqual(d.events, {});
    assert.deepEqual(d.thresholds, [80, 100]);
    assert.deepEqual(d.email, { mode: "instant", time: "07:00", days: [1, 2, 3, 4, 5] });
    assert.deepEqual(d.follow, { all: false, budgets: [], chapters: [] });
    const n = M.normalizeNotify({
        events: { changes: ["push", "email", "sms"], spending: [], bad: ["email"], backup: "email" },
        follow: { all: "ano", budgets: ["REPRE", "repre", "REPRE"], chapters: ["0b0e1f7e-9d8b-4c55-a2a7-0f0a1b2c3d4e", "x"] },
        thresholds: [100, 90, 90],
        email: { mode: "digest", time: "25:00", days: [7, 1, 9] }
    });
    assert.deepEqual(n.events, { changes: ["email", "push"] });
    assert.deepEqual(n.follow, { all: false, budgets: ["REPRE"], chapters: ["0b0e1f7e-9d8b-4c55-a2a7-0f0a1b2c3d4e"] });
    assert.deepEqual(n.thresholds, [90, 100]);
    assert.deepEqual(n.email, { mode: "digest", time: "07:00", days: [1, 7] });
    assert.deepEqual(M.normalizeNotify(n), n, "idempotentní");
});

test("tisk a export: razítko, filtr Ostatní a sloučení exportu celého roku", () => {
    const d = new Date(2026, 11, 11, 9, 5);
    assert.equal(M.exportStamp(d, "Jan Novák"), "11. 12. 2026 9:05 · Jan Novák");
    assert.equal(M.exportStamp(d, ""), "11. 12. 2026 9:05");
    assert.equal(M.historyCategory({ entity: "budget", action: "export", field: "export:print" }), "other");
    const ex = (id, name, at, detail, user) => ({ id, entity: "budget", action: "export", field: "export:xlsx", detail, at, user_id: user || "u1", entity_name: name });
    const list = M.groupHistoryExports([
        ex(5, "A", "t1", "year"), ex(4, "B", "t1", "year"), ex(3, "C", "t1", "year", "u2"),
        ex(2, "A", "t0", "budget"), { id: 1, entity: "item", action: "update", field: "note" }
    ]);
    assert.equal(list.length, 4);
    assert.deepEqual(list[0].budgetNames, ["A", "B"]);
    assert.equal(list[0].count, 2);
    assert.equal(list[1].count, 1);
    assert.equal(list[2].budgetNames, undefined);
});

test("export do Excelu: autor a čas v pruhu listu i v záhlaví tisku", () => {
    const s = M.sampleState(2026);
    const b = s.years[0].budgets[0];
    const sheet = M.budgetToSheet(b, 2026, null, { date: new Date(2026, 11, 11, 14, 30), author: "Eva & Petr" });
    const texts = JSON.stringify(sheet.rows);
    assert.ok(texts.includes("exportováno 11. 12. 2026 14:30 · Eva & Petr"));
    assert.equal(sheet.print.header, "Vytvořeno 11. 12. 2026 14:30 · Eva && Petr");
});

test("odkaz v adrese: rok, rozpočet, položka, kapitola a zpět", () => {
    const B = "11111111-2222-4333-8444-555555555555", I = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const cases = [
        [{ view: "budget", year: 2026, budget: B }, `#/2026/${B}`],
        [{ view: "budget", year: 2026, budget: B, item: I }, `#/2026/${B}/polozka/${I}`],
        [{ view: "budget", year: 2026, budget: B, chapter: I }, `#/2026/${B}/kapitola/${I}`],
        [{ view: "overview", year: 2026 }, "#/2026/prehled"],
        [{ view: "budget", year: 2026, budget: null }, "#/2026"],
        [{ view: "settings" }, "#/nastaveni"],
        [{ view: "admin" }, "#/administrace"],
        [{ view: "help" }, "#/napoveda"],
        [{ view: "budget", year: 2026, budget: "a b/č" }, "#/2026/a%20b%2F%C4%8D"]
    ];
    cases.forEach(([t, h]) => {
        assert.equal(M.linkHash(t), h);
        assert.deepEqual(M.parseLink(h), t, h);
    });
    assert.equal(M.parseLink("#access_token=x&type=recovery"), null, "obnova hesla není odkaz");
    assert.equal(M.parseLink(""), null);
    assert.equal(M.parseLink("#/abc"), null);
    assert.equal(M.parseLink(`#/2026/${B}/neco/${I}`), null);
    assert.equal(M.parseLink("#/2026/%E0%A4%A"), null, "poškozené kódování");
    assert.deepEqual(M.parseLink(`#/2026/${B}/`), { view: "budget", year: 2026, budget: B });
    assert.deepEqual(M.parseLink("#/administrace/nastaveni"), { view: "admin", tab: "app" }, "odkaz z upozornění na limity");
    assert.equal(M.parseLink("#/administrace/jine"), null);
    assert.equal(M.linkHash({ view: "budget", year: null, budget: B }), "");
});

test("zamčená kapitola zamyká vše pod sebou, vlastní zámek položky zůstává", () => {
    const { b, c1, c2, a, bb, c } = fixture();
    const sub = M.addChapter(b, "expense", c1.id, { name: "Brigády" });
    const x = M.addItem(b, sub.id, { name: "Léto", allocated: 100 });
    M.setChapterFinal(b, c1.id, true);
    assert.ok(M.isChapterFinal(c1));
    assert.equal(M.chapterLock(b, sub.id), c1, "zámek se dědí do podkapitol");
    assert.equal(M.chapterLock(b, c2.id), null);
    assert.ok(M.isItemLocked(b, x.id) && M.isItemLocked(b, a.id) && !M.isItemLocked(b, c.id));
    assert.throws(() => M.updateItem(b, x.id, { name: "Zima" }), /je uzamčená/);
    assert.throws(() => M.deleteItem(b, a.id), /je uzamčená/);
    assert.throws(() => M.addItem(b, sub.id, { name: "Nová" }), /je uzamčená/);
    assert.throws(() => M.addChapter(b, "expense", c1.id, { name: "Nová" }), /je uzamčená/);
    assert.throws(() => M.updateChapter(b, sub.id, { name: "Jiný" }), /je uzamčená/);
    M.updateChapter(b, sub.id, { name: "Brigády" }); // beze změny názvu projde
    assert.throws(() => M.deleteChapter(b, sub.id), /je uzamčená/);
    assert.throws(() => M.moveItem(b, c.id, c1.id), /je uzamčená/, "do zamčené nic");
    assert.throws(() => M.moveItem(b, a.id, c2.id), /je uzamčená/, "ze zamčené nic");
    assert.throws(() => M.moveChapter(b, sub.id, { parentId: c2.id }), /je uzamčená/);
    assert.throws(() => M.settleItem(b, a.id, bb.id), /je uzamčená/);
    M.shiftItem(b, a.id, 1); // pořadí v kapitole smí
    M.updateItem(b, c.id, { name: "Nájem 2" });
    // zamčená podkapitola: nadřazenou nelze smazat, ji samu lze přesunout jako celek
    M.setChapterFinal(b, c1.id, false);
    M.setChapterFinal(b, sub.id, true);
    assert.equal(M.subtreeLock(c1), sub);
    assert.throws(() => M.deleteChapter(b, c1.id), /je uzamčená/);
    M.moveChapter(b, sub.id, { parentId: c2.id });
    assert.equal(M.findChapter(b, sub.id).parent, c2);
    M.updateItem(b, a.id, { name: "Mzdy 2" });
    // vlastní zámek položky platí dál i po odemčení kapitoly
    M.setItemFinal(b, x.id, true);
    M.setChapterFinal(b, sub.id, false);
    assert.throws(() => M.updateItem(b, x.id, { name: "Zima" }), /konečná/);
    // kopie začíná odemčená, import zámek zachová
    M.setChapterFinal(b, c2.id, true);
    const copy = M.copyBudgetStructure(b);
    assert.ok(copy.expense.every(ch => !ch.final));
    const json = JSON.parse(JSON.stringify(b));
    const norm = M.normalizeState({ version: 3, years: [{ year: 2026, budgets: [json] }] });
    assert.ok(norm.years[0].budgets[0].expense[1].final);
});

test("barva kapitoly: stejná světlost jako výchozí modrá, dědí se do podkapitol, přenáší se kopií a do Excelu", () => {
    const { s, b, c1 } = fixture();
    const sub = M.addChapter(b, null, c1.id, { name: "Pod" });
    assert.equal(M.chapterHue(b, sub.id), null);
    M.updateChapter(b, c1.id, { hue: 155 });
    assert.equal(c1.hue, 155);
    assert.equal(M.chapterHue(b, sub.id), 155, "podkapitola bez vlastní barvy přebírá barvu nadřazené");
    M.updateChapter(b, sub.id, { hue: "25" });
    assert.equal(M.chapterHue(b, sub.id), 25);
    M.updateChapter(b, sub.id, { hue: null });
    assert.equal("hue" in sub, false);
    // výchozí modrá přesně podle css/app.css, ostatní odstíny se stejnou světlostí
    assert.equal(M.chapterPalette(null).light.head1, "#e8f0fb");
    assert.deepEqual(M.chapterPalette(M.DEFAULT_HUE), M.chapterPalette(null));
    M.HUE_PRESETS.forEach(p => {
        const pal = M.chapterPalette(p.hue);
        ["light", "dark"].forEach(mode => Object.values(pal[mode]).forEach(hex => assert.match(hex, /^#[0-9a-f]{6}$/)));
    });
    assert.notEqual(M.chapterPalette(155).light.head1, M.chapterPalette(null).light.head1);
    // zamčená kapitola barvu nemění
    M.setChapterFinal(b, c1.id, true);
    assert.throws(() => M.updateChapter(b, sub.id, { hue: 50 }));
    M.setChapterFinal(b, c1.id, false);
    // kopie rozpočtu, import (normalizace) i export
    const copy = M.duplicateBudget(s, 2026, b.code, 2026, "KOPIE", "Kopie");
    assert.equal(copy.expense[0].hue, 155);
    const norm = M.normalizeState(JSON.parse(JSON.stringify(s)));
    assert.equal(M.getBudget(norm, 2026, b.code).expense[0].hue, 155);
    const rows = M.flattenBudget(b);
    assert.equal(rows.find(r => r.name === "Pod").hue, 155);
    assert.equal(rows.find(r => r.name === "Služby").hue, null);
});

test("hledání napříč rozpočty: položky, kapitoly, poznámky a skryté sloupce", () => {
    const { s, b, c1, a } = fixture();
    a.note = "Smlouva s Novákem";
    const b2 = M.addBudget(s, 2026, "mladez", "Mládež");
    M.addItem(b2, M.addChapter(b2, "income", null, { name: "Dary" }).id, { name: "Sponzor", allocated: 1000 });
    const ch = M.addChapter(b2, "expense", null, { name: "Tábory" });
    const sub = M.addChapter(b2, "expense", ch.id, { name: "Letní" });
    const t = M.addItem(b2, sub.id, { name: "Mzdy vedoucích", allocated: 100, spent: 150 });
    const budgets = M.getYear(s, 2026).budgets;

    const r = M.searchBudgets(budgets, "  MZDY ");
    assert.equal(r.total, 2);
    assert.deepEqual(r.results.map(x => [x.budget.code, x.type, x.number, x.name]), [
        ["SVAZ", "item", "1.1", "Mzdy"],
        ["MLADEZ", "item", "1.1.1", "Mzdy vedoucích"]
    ]);
    assert.deepEqual(r.results[1].path, ["Tábory", "Letní"]);
    assert.equal(r.results[1].over, true);
    assert.equal(r.results[1].id, t.id);

    // kapitola podle názvu, se součty
    const k = M.searchBudgets(budgets, "zaměst");
    assert.equal(k.results[0].type, "chapter");
    assert.equal(k.results[0].id, c1.id);
    assert.equal(k.results[0].allocated, 1300);

    // poznámka a skryté sloupce podle práv
    assert.equal(M.searchBudgets(budgets, "novák").total, 1);
    const hidden = new Set(["note", "allocated"]);
    assert.equal(M.searchBudgets(budgets, "novák", { hiddenOf: () => hidden }).total, 0);
    const h = M.searchBudgets(budgets, "mzdy", { hiddenOf: () => hidden });
    assert.equal(h.results[0].allocated, null);
    assert.equal(h.results[0].spent, 400);
    assert.equal(h.results[1].over, false);

    // limit a prázdný dotaz
    const l = M.searchBudgets(budgets, "m", { limit: 1 });
    assert.equal(l.results.length, 1);
    assert.ok(l.total > 1);
    assert.equal(M.searchBudgets(budgets, " ").total, 0);
    assert.equal(b.code, "SVAZ");
});
