// Testy vývoje čerpání po měsících (M.spendingTimeline) sestaveného z historie změn.
const test = require("node:test");
const assert = require("node:assert/strict");
const M = require("../js/model.js");

function fixture() {
    const s = M.createState();
    M.addYear(s, 2026);
    const b = M.addBudget(s, 2026, "SVAZ", "Svaz");
    const ch = M.addChapter(b, "expense", null, { name: "Služby" });
    const inc = M.addChapter(b, "income", null, { name: "Dotace" });
    M.addItem(b, inc.id, { name: "Stát", allocated: 5000, spent: 0 });
    const a = M.addItem(b, ch.id, { name: "Nájem", allocated: 1200, spent: 900 });
    const c = M.addItem(b, ch.id, { name: "Bez změn", allocated: 100, spent: 50 });
    return { s, b, ch, a, c };
}
const at = (m, d) => new Date(2026, m - 1, d || 15, 12).toISOString();
const upd = (b, item, field, old, val, when, extra) => Object.assign({ budget_id: b.id, entity: "item", entity_id: item.id || item,
    chapter_id: extra && extra.chapter, action: "update", field, old_value: old, new_value: val, at: when }, extra || {});

test("vyčerpáno roste podle změn v historii, položka bez změn má celou dobu dnešní hodnotu", () => {
    const { b, a } = fixture();
    const log = [
        upd(b, a, "spent", 0, 300, at(2)),
        upd(b, a, "spent", 300, 600, at(4)),
        upd(b, a, "spent", 600, 900, at(5)),
        upd(b, a, "allocated", 1000, 1200, at(3))
    ];
    const t = M.spendingTimeline([b], log, 2026, new Date(2026, 5, 10)); // 10. 6. 2026
    assert.equal(t.lastMonth, 6);
    assert.deepEqual(t.months.slice(0, 6).map(p => p.spent), [50, 350, 350, 650, 950, 950]);
    assert.deepEqual(t.months.slice(0, 6).map(p => p.allocated), [1100, 1100, 1300, 1300, 1300, 1300]);
    assert.ok(t.months.slice(6).every(p => p === null), "budoucí měsíce se nekreslí");
    // aktuální měsíc končí dneškem: 10. 6. = 5 + 9/30 měsíce
    assert.equal(t.months[5].x, 5.3);
    assert.equal(t.months[4].x, 5);
    assert.equal(t.months[5].pace, Math.round(1300 * 5.3 / 12 * 100) / 100);
    assert.deepEqual(t.byBudget[b.id].months.slice(0, 2).map(p => p.spent), [50, 350]);
});

test("nová položka se počítá od vzniku, smazaná do smazání (i se smazanou kapitolou)", () => {
    const { b, ch } = fixture();
    const nova = M.addItem(b, ch.id, { name: "Nová", allocated: 400, spent: 0 });
    const log = [
        { budget_id: b.id, entity: "item", entity_id: nova.id, action: "insert", at: at(3) },
        { budget_id: b.id, entity: "item", entity_id: "gone-1", action: "insert", at: at(1, 5) },
        upd(b, "gone-1", "spent", 0, 200, at(1, 20)),
        { budget_id: b.id, entity: "item", entity_id: "gone-1", action: "delete", at: at(4) },
        upd(b, "gone-2", "spent", 0, 1000, at(2), { chapter_id: "sub-x", root_id: "root-x" }),
        { budget_id: b.id, entity: "chapter", entity_id: "root-x", action: "delete", at: at(5) }
    ];
    const t = M.spendingTimeline([b], log, 2026, new Date(2027, 1, 1));
    assert.equal(t.lastMonth, 12);
    // leden: nájem 900 + bez změn 50 + smazaná 200
    assert.deepEqual(t.months.slice(0, 6).map(p => p.spent), [1150, 2150, 2150, 1950, 950, 950]);
    assert.deepEqual(t.months.slice(0, 4).map(p => p.allocated), [1300, 1300, 1700, 1700]);
    assert.equal(t.months[11].spent, 950); // konec roku = dnešní stav
});

test("změny po konci roku patří ještě do prosince, rok, který nezačal, nemá body", () => {
    const { b, a } = fixture();
    const log = [upd(b, a, "spent", 800, 900, new Date(2027, 0, 10).toISOString())];
    const t = M.spendingTimeline([b], log, 2026, new Date(2027, 2, 1));
    assert.equal(t.months[10].spent, 850);
    assert.equal(t.months[11].spent, 950);
    const future = M.spendingTimeline([b], log, 2026, new Date(2025, 11, 1));
    assert.equal(future.lastMonth, 0);
    assert.ok(future.months.every(p => p === null));
});

test("souhrn sčítá rozpočty", () => {
    const f1 = fixture(), f2 = fixture();
    const t = M.spendingTimeline([f1.b, f2.b], [], 2027, new Date(2028, 0, 20));
    assert.equal(t.lastMonth, 12);
    assert.deepEqual(t.months[0], { month: 1, x: 1, allocated: 2600, spent: 1900, pace: 216.67 });
});

test("stav k 1. lednu je výchozí bod grafu", () => {
    const { b, a } = fixture();
    const log = [upd(b, a, "spent", 0, 900, at(3))];
    const t = M.spendingTimeline([b], log, 2026, new Date(2026, 3, 1));
    assert.deepEqual(t.start, { month: 0, x: 0, allocated: 1300, spent: 50, pace: 0 });
    assert.deepEqual(t.byBudget[b.id].start, { month: 0, x: 0, pace: 0, allocated: 1300, spent: 50 });
});
