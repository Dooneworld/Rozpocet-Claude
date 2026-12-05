const test = require("node:test");
const assert = require("node:assert/strict");
const D = require("../js/drafts.js");

function memoryStorage() {
    const m = new Map();
    return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k), map: m };
}

test("klíč konceptu odděluje uživatele, rozpočet a položku", () => {
    assert.equal(D.draftKey("u1", "b1", "item:5"), "u1|b1|item:5");
    assert.equal(D.draftKey(null, "b1", "new-item:3"), "local|b1|new-item:3");
    assert.notEqual(D.draftKey("u1", "b1", "item:5"), D.draftKey("u2", "b1", "item:5"));
});

test("changed porovnává hodnoty formuláře", () => {
    assert.equal(D.changed({ name: "A", allocated: "100" }, { name: "A", allocated: "100" }), false);
    assert.equal(D.changed({ name: "A", allocated: "100" }, { name: "A", allocated: "120" }), true);
    assert.equal(D.changed({ name: "A" }, { name: "A", note: "" }), false);
    assert.equal(D.changed({ name: "A" }, { name: "A", note: "x" }), true);
});

test("koncept se uloží, načte a smaže", () => {
    const st = memoryStorage();
    let t = 1000;
    const ds = new D.DraftStore(st, () => t);
    assert.equal(ds.load("k"), null);
    assert.equal(ds.save("k", { values: { name: "X" }, version: 3, original: { name: "A" } }), true);
    const d = ds.load("k");
    assert.deepEqual(d.values, { name: "X" });
    assert.equal(d.version, 3);
    assert.equal(d.savedAt, 1000);
    ds.remove("k");
    assert.equal(ds.load("k"), null);
    assert.equal(st.map.has(D.STORAGE_KEY), false, "prázdné úložiště se uklidí");
});

test("staré koncepty se zahodí", () => {
    const st = memoryStorage();
    let t = 0;
    const ds = new D.DraftStore(st, () => t);
    ds.save("old", { values: { name: "A" } });
    t = D.MAX_AGE + 1;
    assert.equal(ds.load("old"), null);
    ds.save("a", { values: { name: "B" } });
    t = 0; ds.save("b", { values: {} }); // b je „ze starší doby“, ale uloží se
    t = D.MAX_AGE * 3;
    ds.save("c", { values: { name: "C" } }); // při uložení se staré koncepty uklidí
    assert.deepEqual(Object.keys(JSON.parse(st.getItem(D.STORAGE_KEY))), ["c"]);
});

test("poškozené nebo nedostupné úložiště nic nerozbije", () => {
    const st = memoryStorage();
    st.setItem(D.STORAGE_KEY, "{nejde to");
    const ds = new D.DraftStore(st);
    assert.equal(ds.load("k"), null);
    const full = { getItem: () => null, setItem: () => { throw new Error("QuotaExceededError"); }, removeItem: () => {} };
    assert.equal(new D.DraftStore(full).save("k", { values: { a: "1" } }), false);
    assert.equal(new D.DraftStore(null).save("k", { values: {} }), false);
});

test("rozpozná výpadek spojení", () => {
    assert.equal(D.isNetworkError(new TypeError("Failed to fetch")), true);
    assert.equal(D.isNetworkError(new Error("Load failed")), true);
    assert.equal(D.isNetworkError(Object.assign(new Error("x"), { offline: true })), true);
    assert.equal(D.isNetworkError(new Error("Nemáte oprávnění k této operaci.")), false);
    assert.equal(D.isNetworkError(null), false);
});
