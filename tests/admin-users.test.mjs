// Testy e-mailu s přihlašovacími údaji (supabase/functions/admin-users). Node 22+ (načítá TypeScript bez sestavení).
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
// funkce importuje supabase-js přes „npm:“ (Deno) – v Node ho nahradí prázdný modul
register("./helpers/npm-stub.mjs", import.meta.url);
const { buildCredentialsEmail, sendEmail } = await import("../supabase/functions/admin-users/index.ts");

test("e-mail pro nový účet", () => {
    const m = buildCredentialsEmail({ email: "jana@example.cz", password: "Ab3<x>&y", kind: "new", displayName: "Jana", orgName: "ČSMP" },
        "https://test.rozpocet-csmp.pages.dev");
    assert.equal(m.subject, "Rozpočet ČSMP: přihlašovací údaje");
    assert.match(m.text, /^Dobrý den,\n/);
    assert.match(m.text, /Adresa: https:\/\/test\.rozpocet-csmp\.pages\.dev\//);
    assert.match(m.text, /Dočasné heslo: Ab3<x>&y/);
    assert.match(m.html, /Ab3&lt;x&gt;&amp;y/);          // heslo escapované v HTML
    assert.doesNotMatch(m.html, /Ab3<x>/);
    assert.match(m.html, /https:\/\/test\.rozpocet-csmp\.pages\.dev\/logo-csmp\.png/);
    assert.match(m.html, />Přihlásit se</);
    assert.match(m.html, /Přístup do aplikace/);
});

test("e-mail s novým dočasným heslem", () => {
    const m = buildCredentialsEmail({ email: "a@b.cz", password: "Xy7abcdefgh", kind: "reset" }, "https://rozpocet-csmp.pages.dev/#/2026");
    assert.equal(m.subject, "Rozpočet: nové dočasné heslo");
    assert.match(m.text, /^Dobrý den,\n/);
    assert.match(m.text, /Dosavadní heslo už neplatí/);
    assert.match(m.text, /Adresa: https:\/\/rozpocet-csmp\.pages\.dev\/\n/);
    assert.match(m.html, /Nové dočasné heslo/);
});

test("odeslání přes Brevo a chyba služby", async () => {
    const calls = [];
    const ok = async (url, opts) => { calls.push({ url, body: JSON.parse(opts.body), headers: opts.headers }); return new Response("{}", { status: 201 }); };
    const cfg = { provider: "brevo", apiKey: "k", from: "r@x.cz", fromName: "Rozpočet ČSMP" };
    await sendEmail(cfg, { email: "a@b.cz", name: "" }, { subject: "S", html: "<b>h</b>", text: "t" }, ok);
    assert.equal(calls[0].url, "https://api.brevo.com/v3/smtp/email");
    assert.equal(calls[0].headers["api-key"], "k");
    assert.deepEqual(calls[0].body.to, [{ email: "a@b.cz" }]);
    assert.equal(calls[0].body.htmlContent, "<b>h</b>");
    const bad = async () => new Response("Key not found", { status: 401 });
    await assert.rejects(sendEmail(cfg, { email: "a@b.cz", name: "" }, { subject: "S", html: "", text: "" }, bad), /HTTP 401: Key not found/);
});
