// Testy stavu rozpočtu k datu (M.budgetAsOf) dopočteného z historie změn.
const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../js/model.js");

function fixture() {
    const s = M.createState();
    M.addYear(s, 2026);
    const b = M.addBudget(s, 2026, "SVAZ", "Svaz");
    const ch = M.addChapter(b, "expense", null, { name: "Služby" });
    const inc = M.addChapter(b, "income", null, { name: "Dotace" });
    const src = M.addItem(b, inc.id, { name: "Stát", allocated: 5000, spent: 900 });
    const a = M.addItem(b, ch.id, { name: "Nájem", allocated: 1200, spent: 900, note: "nová" });
    const c = M.addItem(b, ch.id, { name: "Bez změn", allocated: 100, spent: 50 });
    return { s, b, ch, inc, src, a, c };
}
let seq = 0;
const at = (m, d) => new Date(2026, m - 1, d || 15, 12).toISOString();
const log = (o) => Object.assign({ id: ++seq, kind: "expense" }, o);
const upd = (item, field, old, val, when, extra) => log(Object.assign({ entity: "item", entity_id: item.id || item, action: "update", field, old_value: old, new_value: val, at: when }, extra || {}));
const total = (b, kind) => M.kindTotals ? M.kindTotals(b, kind) : null;

test("hodnoty položek se vrátí na stav ke konci zvoleného dne, originál se nemění", () => {
    const { b, a, c } = fixture();
    const hist = { entries: [
        upd(a, "spent", 0, 300, at(2)),
        upd(a, "spent", 300, 900, at(6, 30)), // 30. 6. v poledne = ještě do stavu k 30. 6.
        upd(a, "allocated", 1000, 1200, at(7, 1)),
        upd(a, "note", "stará", "nová", at(8)),
        upd(c, "name", "Původní", "Bez změn", at(9))
    ], shift: {} };
    const r = M.budgetAsOf(b, hist, "2026-06-30");
    const it = M.findItem(r, a.id).item;
    assert.equal(it.spent, 900);
    assert.equal(it.allocated, 1000);
    assert.equal(it.note, "stará");
    assert.equal(M.findItem(r, c.id).item.name, "Původní");
    assert.equal(r.asOf, "2026-06-30");
    assert.equal(r.asOfInfo.changes, 3);
    assert.equal(M.findItem(b, a.id).item.allocated, 1200, "dnešní stav beze změny");
    const r2 = M.budgetAsOf(b, hist, "2026-06-29");
    assert.equal(M.findItem(r2, a.id).item.spent, 300);
});

test("přidaná položka zmizí, smazaná se vrátí ze zálohy na své místo, bez zálohy s posledními známými hodnotami", () => {
    const { b, ch, a, c } = fixture();
    const hist = { entries: [
        log({ entity: "item", entity_id: "old1", action: "insert", new_value: "Stará", chapter_id: ch.id, at: at(1) }),
        upd("old1", "allocated", 0, 70, at(2)),
        log({ entity: "item", entity_id: "old1", action: "delete", old_value: "Stará", chapter_id: ch.id, at: at(8) }),
        log({ entity: "item", entity_id: "snap1", action: "delete", old_value: "Záloha", chapter_id: ch.id, at: at(8),
            snapshot: { id: "snap1", chapter_id: ch.id, name: "Záloha", allocated: 40, spent: 10, note: "n", extra: {}, position: 1, final: true } }),
        log({ entity: "item", entity_id: c.id, action: "insert", new_value: "Bez změn", chapter_id: ch.id, at: at(9) })
    ], shift: {} };
    const r = M.budgetAsOf(b, hist, "2026-06-30");
    const names = M.findChapter(r, ch.id).chapter.items.map(i => i.name);
    assert.deepEqual(names, ["Nájem", "Záloha", "Stará"]);
    const s = M.findItem(r, "snap1").item;
    assert.equal(s.allocated, 40);
    assert.equal(s.final, true);
    const o = M.findItem(r, "old1").item;
    assert.equal(o.allocated, 70);
    assert.equal(o.asOfApprox, true, "vyčerpáno neznámé");
    assert.equal(r.asOfInfo.approx, 1);
    assert.equal(M.findItem(r, c.id), null);
});

test("smazaná kapitola se vrátí i s obsahem, přidaná zmizí, přesuny a přejmenování se vrátí", () => {
    const { b, ch, a } = fixture();
    const nova = M.addChapter(b, "expense", null, { name: "Nová" });
    const sub = M.addChapter(b, "expense", ch.id, { name: "Podkapitola" });
    const hist = { entries: [
        log({ entity: "chapter", entity_id: nova.id, action: "insert", new_value: "Nová", chapter_id: nova.id, root_id: nova.id, at: at(8) }),
        log({ entity: "chapter", entity_id: ch.id, action: "update", field: "name", old_value: "Služby staré", new_value: "Služby", at: at(8) }),
        log({ entity: "chapter", entity_id: sub.id, action: "move", field: "chapter", old_value: { id: null, kind: "expense" }, new_value: { id: ch.id, kind: "expense" }, at: at(8) }),
        log({ entity: "item", entity_id: a.id, action: "move", field: "chapter", old_value: { id: "del2" }, new_value: { id: ch.id }, at: at(9) }),
        log({ entity: "chapter", entity_id: "del1", action: "delete", old_value: "Akce", chapter_id: "del1", root_id: "del1", at: at(10),
            snapshot: {
                chapters: [{ id: "del1", parent_id: null, name: "Akce", kind: "expense", position: 1 }, { id: "del2", parent_id: "del1", name: "Tábor", kind: "expense", position: 1 }],
                items: [{ id: "x1", chapter_id: "del1", name: "Plakáty", allocated: 10, spent: 0, position: 0 }, { id: "x2", chapter_id: "del2", name: "Strava", allocated: 20, spent: 5, position: 0 }],
                columns: [{ id: "k1", chapter_id: "del1", name: "Garant", type: "text", position: 0 }]
            } })
    ], shift: {} };
    const r = M.budgetAsOf(b, hist, "2026-06-30");
    assert.deepEqual(r.expense.map(c => c.name), ["Služby staré", "Akce", "Podkapitola"]);
    const akce = M.findChapter(r, "del1").chapter;
    assert.equal(akce.columns[0].name, "Garant");
    assert.equal(akce.items[0].name, "Plakáty");
    assert.deepEqual(M.findChapter(r, "del2").chapter.items.map(i => i.name), ["Strava", "Nájem"]);
    assert.equal(M.findChapter(r, nova.id), null);
});

test("vyčerpáno zdrojů podle posunu čerpání, rozpad čerpání u výdaje se vrátí", () => {
    const { b, src, a } = fixture();
    M.findItem(b, a.id).item.sources = { [src.id]: 900 };
    M.findItem(b, src.id).item.spent = 900;
    const hist = { entries: [upd(a, "source:" + src.id, 200, 900, at(9))], shift: { [src.id]: 700 } };
    const r = M.budgetAsOf(b, hist, "2026-06-30");
    assert.equal(M.findItem(r, src.id).item.spent, 200);
    assert.deepEqual(M.findItem(r, a.id).item.sources, { [src.id]: 200 });
});

test("rozpočet založený po zvoleném dni, sloupce a zamčení", () => {
    const { b, ch, a } = fixture();
    M.addColumn(b, ch.id, { name: "Termín", type: "text" });
    const col = ch.columns[0];
    a.extra = { [col.id]: "nově" };
    const hist = { created_at: at(7), entries: [
        upd(a, "extra:" + col.id, "", "nově", at(8)),
        upd(a, "final", false, true, at(8)),
        log({ entity: "column", entity_id: col.id, action: "update", field: "name", old_value: "Kdy", new_value: "Termín", chapter_id: ch.id, at: at(8) })
    ], shift: {} };
    a.final = true;
    const r = M.budgetAsOf(b, hist, "2026-06-30");
    assert.equal(r.asOfInfo.notYet, true);
    const it = M.findItem(r, a.id).item;
    assert.equal(it.final, undefined);
    assert.equal(it.extra[col.id], undefined);
    assert.equal(M.findChapter(r, ch.id).chapter.columns[0].name, "Kdy");
    assert.throws(() => M.budgetAsOf(b, hist, "30.6.2026"));
    assert.equal(M.formatAsOf("2026-06-30"), "30. 6. 2026");
});

test("stav k datu je jen pro čtení (isBudgetLocked)", () => {
    const { s, b } = fixture();
    const r = M.budgetAsOf(b, { entries: [], shift: {} }, "2026-06-30");
    assert.equal(M.isBudgetLocked(s, r), true);
    assert.equal(M.isBudgetLocked(s, b), false);
    void total;
});

test("export do Excelu má v záhlaví listu datum stavu", () => {
    const { b } = fixture();
    const r = M.budgetAsOf(b, { entries: [], shift: {} }, "2026-06-30");
    const sheet = M.budgetToSheet(r, 2026, () => new Set(), { date: new Date(2026, 11, 19) });
    assert.match(JSON.stringify(sheet), /Svaz – stav k 30\. 6\. 2026/);
});
