const test = require("node:test");
const assert = require("node:assert/strict");
const C = require("../js/changelog.js");

test("verze: nejnovější první, čísla jedinečná, každá má změny", () => {
    assert.ok(C.VERSIONS.length > 0);
    assert.equal(C.current(), C.VERSIONS[0]);
    assert.equal(new Set(C.VERSIONS.map(v => v.version)).size, C.VERSIONS.length);
    C.VERSIONS.forEach(v => {
        assert.match(v.version, /^\d+(\.\d+)+$/, "číslo verze: " + v.version);
        assert.match(v.date, /^(\d{4}-\d{2}-\d{2})?$/, "datum RRRR-MM-DD: " + v.version);
        assert.ok(v.changes.length > 0, "verze bez změn: " + v.version);
        v.changes.forEach(c => assert.doesNotMatch(c, /[<>]/, "změny bez HTML"));
    });
    const dated = C.VERSIONS.filter(v => v.date).map(v => v.date);
    assert.deepEqual(dated, dated.slice().sort().reverse(), "seřazeno od nejnovější");
});

test("verze: datum česky", () => {
    assert.equal(C.fmtDate("2026-12-08"), "8. 12. 2026");
    assert.equal(C.fmtDate(""), "");
});
