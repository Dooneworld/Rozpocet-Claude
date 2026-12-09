// Testy textů e-mailů s upozorněním (supabase/functions/notify-send). Node 22+ (načítá TypeScript bez sestavení).
import test from "node:test";
import assert from "node:assert/strict";
import { buildEmail, entryText, dedupe, money, sendEmail, SendError } from "../supabase/functions/notify-send/index.ts";

const at = "2026-12-09T09:05:00Z";
const ch = (o) => Object.assign({ t: "change", at, actor: "Jana", year: 2026, budget: "Reprezentace", entity: "item", kind: "expense", number: "1.2", name: "Cestovné" }, o);

test("texty změn a událostí", () => {
    assert.equal(money(1234.5), "1 234,50 Kč");
    assert.equal(entryText(ch({ action: "update", field: "allocated", old: 1000, new: 1500 })),
        "Upravena položka „1.2 Cestovné“ · Alokováno: 1 000,00 Kč → 1 500,00 Kč");
    assert.equal(entryText(ch({ action: "update", field: "note", old: "", new: "hotovo" })), "Upravena položka „1.2 Cestovné“ · Poznámka: (prázdné) → „hotovo“");
    assert.equal(entryText(ch({ action: "insert", kind: "income", name: "Dotace", number: "1.1" })), "Přidán zdroj „1.1 Dotace“");
    assert.equal(entryText(ch({ action: "move", field: "chapter", new: { id: "x", name: "Závody" } })), "Přesunuta položka „1.2 Cestovné“ do „Závody“");
    assert.equal(entryText({ t: "spending", kind: "expense", name: "Cestovné", threshold: 80, spent: 850, allocated: 1000, new_pct: 85 }),
        "Čerpání položky „Cestovné“ překročilo 80 %: 850,00 Kč z 1 000,00 Kč (85 %)");
    assert.equal(entryText({ t: "rights", what: "access", role: "Trenér", budget: "Mládež", old: "read", new: "edit" }),
        "Role „Trenér“: přístup k rozpočtu „Mládež“ změněn z „čtení“ na „úpravy“");
    assert.equal(entryText({ t: "rights", what: "role_added", role: "Trenér" }), "Byla vám přidána role „Trenér“");
    assert.equal(entryText({ t: "new_year", year: 2027 }), "Založen rok 2027");
    assert.match(entryText({ t: "backup", detail: "https://x" }), /nepodařila.*https:\/\/x/);
});

test("čerpání ze zdroje bez duplicitního Vyčerpáno", () => {
    const list = [ch({ action: "update", field: "spent", old: 0, new: 100 }), ch({ action: "update", field: "source:abc", detail: "Dotace", old: 0, new: 100 })];
    assert.deepEqual(dedupe(list).map(e => e.field), ["source:abc"]);
});

test("e-mail: předmět, skupiny, odkaz, escapování", () => {
    const one = buildEmail({ digest: false, org_name: "ČSMP", payload: { entries: [ch({ action: "insert" })] } }, "https://app.example");
    assert.equal(one.subject, "Rozpočet ČSMP: Přidána položka „1.2 Cestovné“");
    const many = buildEmail({ digest: false, org_name: "ČSMP", display_name: "Petr", payload: { more: 0, entries: [
        ch({ action: "insert", name: "<b>x</b>" }), ch({ action: "delete" }), { t: "new_year", at, year: 2027, actor: "Admin" }] } }, "https://app.example");
    assert.equal(many.subject, "Rozpočet ČSMP: 3 změny");
    assert.ok(many.html.includes("Reprezentace 2026") && many.html.includes("Nové roky a rozpočty"));
    assert.ok(many.html.includes("&lt;b&gt;x&lt;/b&gt;") && !many.html.includes("<b>x</b>"), "escapování");
    assert.ok(many.html.includes('href="https://app.example"') && many.text.includes("https://app.example"));
    assert.ok(many.text.includes("10:05 · Jana: Přidána položka"), "čas v Praze: " + many.text);
    const digest = buildEmail({ digest: true, org_name: "", payload: { more: 7, entries: [ch({ action: "delete" })] } }, "https://a");
    assert.equal(digest.subject, "Rozpočet: souhrn změn (8)");
    assert.ok(digest.text.includes("dalších 7 změn"));
});

test("odeslání přes Brevo a Resend, chyby", async () => {
    const calls = [];
    const ok = async (url, init) => { calls.push([url, JSON.parse(init.body), init.headers]); return new Response("{}", { status: 201 }); };
    const mail = { subject: "S", html: "<p>h</p>", text: "t" };
    await sendEmail({ provider: "brevo", apiKey: "k", from: "a@b.cz", fromName: "Rozpočet" }, { email: "x@y.cz", name: "X" }, mail, ok);
    assert.equal(calls[0][0], "https://api.brevo.com/v3/smtp/email");
    assert.equal(calls[0][2]["api-key"], "k");
    assert.deepEqual(calls[0][1].sender, { email: "a@b.cz", name: "Rozpočet" });
    assert.equal(calls[0][1].to[0].email, "x@y.cz");
    await sendEmail({ provider: "resend", apiKey: "k", from: "a@b.cz", fromName: "R" }, { email: "x@y.cz", name: "" }, mail, ok);
    assert.equal(calls[1][0], "https://api.resend.com/emails");
    assert.equal(calls[1][1].from, "R <a@b.cz>");
    const fail = (status) => async () => new Response("err", { status });
    await assert.rejects(sendEmail({ provider: "brevo", apiKey: "k", from: "a", fromName: "" }, { email: "x", name: "" }, mail, fail(400)),
        e => e instanceof SendError && !e.retry);
    await assert.rejects(sendEmail({ provider: "brevo", apiKey: "k", from: "a", fromName: "" }, { email: "x", name: "" }, mail, fail(429)),
        e => e instanceof SendError && e.retry);
});
