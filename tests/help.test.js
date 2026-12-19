const test = require("node:test");
const assert = require("node:assert/strict");
const H = require("../js/help.js");

test("průvodce: kroky podle toho, co uživatel má", () => {
    const all = H.tourSteps({ year: true, budget: true, editMode: true, allocation: true, history: true, notify: true }).map(s => s.id);
    assert.deepEqual(all, ["welcome", "overview", "tabs", "year", "history", "notify", "search", "mode", "overspent", "link", "help"]);
    assert.equal(all.indexOf("overspent"), 8, "přečerpaná alokace je 9. krok");
    const reader = H.tourSteps({ year: true, budget: true, history: true, notify: true }).map(s => s.id);
    assert.ok(reader.indexOf("mode") < 0, "bez práva měnit strukturu se režim úprav nevysvětluje");
    assert.ok(reader.indexOf("overspent") < 0, "kdo nemění alokace, krok o přečerpání nevidí");
    assert.deepEqual(H.tourSteps({}).map(s => s.id), ["welcome", "help"], "bez rozpočtů jen úvod a nápověda");
    H.TOUR.forEach(s => { assert.ok(s.title && s.text, s.id); });
});

test("nápověda: jedinečné kotvy, obsah a hledání bez diakritiky", () => {
    const items = H.faqItems();
    assert.equal(new Set(items.map(i => i.id)).size, items.length, "id dotazů se neopakují");
    items.forEach(i => {
        assert.match(i.id, /^[a-z0-9-]+$/, "kotva jen malá písmena, čísla a pomlčky");
        assert.ok(i.q && i.a && i.group);
        assert.doesNotMatch(i.a, /<(?!\/?(b|i|br)>)/, "jen povolené značky: " + i.id);
    });
    ["uzavreny-rok", "zamcena-kapitola", "zdroje-bez-uprav", "presouvani", "zapomenute-heslo"].forEach(id =>
        assert.ok(items.some(i => i.id === id), "zadání uživatele: " + id));
    assert.ok(H.searchFaq("ZAMCENA").some(i => i.id === "zamcena-kapitola"));
    assert.ok(H.searchFaq("heslo obnovim").some(i => i.id === "zapomenute-heslo"), "víc slov = všechna musí sedět");
    assert.equal(H.searchFaq("xyzzy").length, 0);
    assert.equal(H.searchFaq("  ").length, items.length);
});

test("nápověda podle práv: čtenář nevidí dotazy k úpravám, správce zašedlé Zdroje", () => {
    const ids = ctx => H.faqItems(ctx).map(i => i.id);
    const reader = ids({ edit: false, structure: false, incomeReadOnly: true, history: true, notify: true });
    ["presouvani", "pridat", "chybi-pole"].forEach(id => assert.ok(reader.indexOf(id) < 0, "čtenář: " + id));
    assert.ok(reader.indexOf("zdroje-bez-uprav") >= 0);
    const manager = ids({ edit: true, structure: true, incomeReadOnly: false, history: true, notify: true });
    assert.ok(manager.indexOf("zdroje-bez-uprav") < 0, "správce dotaz ke Zdrojům nevidí");
    assert.ok(manager.indexOf("presouvani") >= 0);
    assert.ok(ids({}).indexOf("notifikace") < 0, "bez notifikací ani dotaz na ně");
    assert.ok(!H.searchFaq("presouvat", { structure: false }).some(i => i.id === "presouvani"), "hledání respektuje práva");
    H.faqFor({}).forEach(g => assert.ok(g.items.length, "prázdná skupina se nevykreslí"));
});

test("nápověda: vyrovnání přečerpané položky jen pro ty, kdo mění alokace", () => {
    assert.ok(!H.faqItems({ edit: true }).some(i => i.id === "vyrovnat"));
    assert.ok(H.faqItems({ allocation: true }).some(i => i.id === "vyrovnat"));
});

test("klávesové zkratky: přehled podle práv, dotaz jen na počítači", () => {
    const ids = ctx => H.shortcutsFor(ctx).map(s => s.id);
    assert.deepEqual(ids({ structure: true }), ["search", "mode", "new-item", "close", "help"]);
    assert.deepEqual(ids({ structure: false }), ["search", "close", "help"], "bez práva měnit strukturu ani E, ani N");
    H.SHORTCUTS.forEach(s => assert.ok(s.keys.length && s.label, s.id));
    assert.ok(!H.faqItems({}).some(i => i.id === "zkratky"), "na telefonu dotaz o zkratkách není");
    assert.ok(H.faqItems({ keyboard: true }).some(i => i.id === "zkratky"));
});
