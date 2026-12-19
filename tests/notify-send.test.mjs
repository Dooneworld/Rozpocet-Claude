// Testy textů e-mailů s upozorněním (supabase/functions/notify-send). Node 22+ (načítá TypeScript bez sestavení).
import test from "node:test";
import assert from "node:assert/strict";
import { buildEmail, entryText, dedupe, money, sendEmail, SendError, entryLink, commonBudgetLink } from "../supabase/functions/notify-send/index.ts";

const at = "2026-12-09T09:05:00Z";
const ch = (o) => Object.assign({ t: "change", at, actor: "Jana", year: 2026, budget: "Reprezentace", entity: "item", kind: "expense", number: "1.2", name: "Cestovné" }, o);

test("texty změn a událostí", () => {
    assert.equal(money(1234.5), "1 234,50 Kč");
    assert.equal(entryText(ch({ action: "update", field: "allocated", old: 1000, new: 1500 })),
        "Upravena položka „1.2 Cestovné“ · Alokováno: 1 000,00 Kč → 1 500,00 Kč");
    assert.equal(entryText(ch({ action: "update", field: "note", old: "", new: "hotovo" })), "Upravena položka „1.2 Cestovné“ · Poznámka: (prázdné) → „hotovo“");
    assert.equal(entryText(ch({ action: "insert", kind: "income", name: "Dotace", number: "1.1" })), "Přidán zdroj „1.1 Dotace“");
    assert.equal(entryText(ch({ action: "move", field: "chapter", new: { id: "x", name: "Závody" } })), "Přesunuta položka „1.2 Cestovné“ do „Závody“");
    assert.equal(entryText(ch({ action: "update", field: "final", old: false, new: true })), "Zamčena položka „1.2 Cestovné“");
    assert.equal(entryText(ch({ entity: "chapter", number: "3.1", name: "Kancelář", action: "update", field: "final", old: true, new: false })), "Odemčena kapitola „3.1 Kancelář“");
    assert.equal(entryText(ch({ kind: "income", action: "update", field: "final", old: false, new: true })), "Zamčen zdroj „1.2 Cestovné“");
    assert.equal(entryText({ t: "spending", kind: "expense", name: "Cestovné", threshold: 80, spent: 850, allocated: 1000, new_pct: 85 }),
        "Čerpání položky „Cestovné“ překročilo 80 %: 850,00 Kč z 1 000,00 Kč (85 %)");
    assert.equal(entryText({ t: "rights", what: "access", role: "Trenér", budget: "Mládež", old: "read", new: "edit" }),
        "Role „Trenér“: přístup k rozpočtu „Mládež“ změněn z „čtení“ na „úpravy“");
    assert.equal(entryText({ t: "rights", what: "role_added", role: "Trenér" }), "Byla vám přidána role „Trenér“");
    assert.equal(entryText({ t: "new_year", year: 2027 }), "Založen rok 2027");
    assert.match(entryText({ t: "backup", detail: "https://x" }), /nepodařila.*https:\/\/x/);
    assert.equal(entryText({ t: "integrity", count: 3, new_count: 1, samples: ["Kontrola 2026: Alokace výdajů přesahuje zdroje."] }),
        "Noční kontrola dat: 1 nový nález (celkem 3). Kontrola 2026: Alokace výdajů přesahuje zdroje.");
    assert.match(entryText({ t: "integrity", count: 5, new_count: 5, samples: ["a", "b", "c"] }),
        /^Noční kontrola dat: 5 nových nálezů\. a · b · c Všechny nálezy: Nastavení → Notifikace → Stav odesílání\.$/);
    assert.equal(entryText({ t: "limits", items: ["Ostrá databáze má 410 MB z 500 MB (82 %)."], purgeable: 0 }),
        "Limity bezplatných plánů: Ostrá databáze má 410 MB z 500 MB (82 %).");
    assert.match(entryText({ t: "limits", items: ["a", "b"], purgeable: 12 }), /^Limity bezplatných plánů: a b Ve frontě zpráv je 12 starých záznamů, které lze pročistit/);
    assert.equal(entryLink({ t: "limits" }, "https://app.example"), "https://app.example/#/administrace/nastaveni");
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

const B = "11111111-2222-4333-8444-555555555555", I = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", C = "cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee";

test("odkazy na položku, kapitolu, rozpočet a rok (migrace 045)", () => {
    const app = "https://app.example";
    const it = ch({ action: "update", field: "note", budget_id: B, entity_id: I, chapter_id: C });
    assert.equal(entryLink(it, app), `https://app.example/#/2026/${B}/polozka/${I}`);
    assert.equal(entryLink(it, app + "/"), `https://app.example/#/2026/${B}/polozka/${I}`);
    assert.equal(entryLink(ch({ action: "delete", budget_id: B, entity_id: I, chapter_id: C }), app), `${app}/#/2026/${B}/kapitola/${C}`, "smazaná položka → kapitola");
    assert.equal(entryLink(ch({ entity: "chapter", action: "update", budget_id: B, entity_id: C, chapter_id: C }), app), `${app}/#/2026/${B}/kapitola/${C}`);
    assert.equal(entryLink(ch({ entity: "chapter", action: "delete", budget_id: B, entity_id: C }), app), `${app}/#/2026/${B}`);
    assert.equal(entryLink({ t: "spending", year: 2026, budget_id: B, item_id: I }, app), `${app}/#/2026/${B}/polozka/${I}`);
    assert.equal(entryLink({ t: "new_budget", year: 2027, budget_id: B }, app), `${app}/#/2027/${B}`);
    assert.equal(entryLink({ t: "new_year", year: 2027 }, app), `${app}/#/2027`);
    assert.equal(entryLink(ch({ action: "insert" }), app), "", "starší zpráva bez id");
    assert.equal(entryLink({ t: "rights", what: "role_added" }, app), "");
    assert.equal(entryLink(ch({ budget_id: "x\" onclick=\"", entity_id: I }), app), "", "jen platné uuid");
    assert.equal(commonBudgetLink([it, ch({ budget_id: B })], app), `${app}/#/2026/${B}`);
    assert.equal(commonBudgetLink([it, ch({ budget_id: C })], app), "");

    const one = buildEmail({ digest: false, payload: { entries: [it] } }, app);
    assert.ok(one.html.includes(`href="${app}/#/2026/${B}/polozka/${I}"`) && one.html.includes("Zobrazit v aplikaci"));
    assert.ok(one.text.includes(`Zobrazit v aplikaci: ${app}/#/2026/${B}/polozka/${I}`));
    const two = buildEmail({ digest: false, payload: { entries: [it, ch({ action: "insert", budget_id: B, entity_id: C })] } }, app);
    assert.ok(two.html.includes("Otevřít rozpočet") && two.html.includes(`<a href="${app}/#/2026/${B}" class="t-chap" style="color:#133e70`), "nadpis skupiny = odkaz na rozpočet");
    assert.ok(two.html.includes(`href="${app}/#/2026/${B}/polozka/${C}"`), "každá změna má svůj odkaz");

    assert.equal(buildPush({ id: 1, payload: { entries: [it] } }, app).url, `${app}/#/2026/${B}/polozka/${I}`);
    assert.equal(buildPush({ id: 2, payload: { entries: [it, it] } }, app).url, `${app}/#/2026/${B}`);
    assert.equal(buildPush({ id: 3, payload: { entries: [it, { t: "new_year", at, year: 2027 }] } }, app).url, app);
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

// ------------------------------------------------------------------ push

import crypto from "node:crypto";
import { buildPush, encryptPush, generateVapid, vapidHeader, sendPush } from "../supabase/functions/notify-send/index.ts";

/** Nezávislé dešifrování podle RFC 8291 (node:crypto), ať se ověří šifrování ve funkci. */
function decryptPush(buf, ua, auth) {
    const salt = buf.subarray(0, 16), idlen = buf[20], asPublic = buf.subarray(21, 21 + idlen), cipher = buf.subarray(21 + idlen);
    const shared = ua.computeSecret(asPublic);
    const ikm = Buffer.from(crypto.hkdfSync("sha256", shared, auth, Buffer.concat([Buffer.from("WebPush: info\0"), ua.getPublicKey(), asPublic]), 32));
    const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
    const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
    const d = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
    d.setAuthTag(cipher.subarray(cipher.length - 16));
    const plain = Buffer.concat([d.update(cipher.subarray(0, cipher.length - 16)), d.final()]);
    assert.equal(plain[plain.length - 1], 2, "oddělovač posledního záznamu");
    return plain.subarray(0, plain.length - 1).toString();
}

test("push: šifrování obsahu a podpis VAPID", async () => {
    const ua = crypto.createECDH("prime256v1"); ua.generateKeys();
    const auth = crypto.randomBytes(16);
    const enc = await encryptPush(new TextEncoder().encode("Žluťoučký kůň"), ua.getPublicKey("base64url"), auth.toString("base64url"));
    assert.equal(decryptPush(Buffer.from(enc), ua, auth), "Žluťoučký kůň");
    const v = await generateVapid();
    assert.equal(Buffer.from(v.publicKey, "base64url").length, 65);
    const h = await vapidHeader("https://web.push.apple.com/abc", v, "mailto:a@b.cz", Date.UTC(2026, 0, 1));
    const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(h);
    assert.equal(k, v.publicKey);
    const [hd, pl, sg] = jwt.split(".");
    assert.deepEqual(JSON.parse(Buffer.from(pl, "base64url")), { aud: "https://web.push.apple.com", exp: Date.UTC(2026, 0, 1) / 1000 + 43200, sub: "mailto:a@b.cz" });
    const jwk = JSON.parse(v.privateJwk);
    const pub = crypto.createPublicKey({ key: { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y }, format: "jwk" });
    assert.ok(crypto.verify("sha256", Buffer.from(hd + "." + pl), { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(sg, "base64url")));
});

test("push: text oznámení a odeslání", async () => {
    const one = buildPush({ id: 5, org_name: "ČSMP", payload: { entries: [ch({ action: "insert" })] } }, "https://a");
    assert.deepEqual(one, { title: "Rozpočet ČSMP", body: "Přidána položka „1.2 Cestovné“ (Reprezentace)", url: "https://a", tag: "rozpocet-5" });
    const many = buildPush({ id: 6, org_name: "ČSMP", payload: { more: 2, entries: [ch({ action: "insert" }), ch({ action: "delete" }), { t: "new_year", at, year: 2027 }] } }, "https://a");
    assert.equal(many.title, "Rozpočet ČSMP: 5 změn");
    assert.equal(many.body.split("\n").length, 4, "3 řádky + …");

    const ua = crypto.createECDH("prime256v1"); ua.generateKeys();
    const auth = crypto.randomBytes(16);
    const sub = { endpoint: "https://fcm.googleapis.com/fcm/send/x", p256dh: ua.getPublicKey("base64url"), auth: auth.toString("base64url") };
    const v = await generateVapid();
    let seen;
    const ok = async (url, init) => { seen = { url, init }; return new Response("", { status: 201 }); };
    assert.equal(await sendPush(sub, one, v, "mailto:a@b.cz", ok), "ok");
    assert.equal(seen.init.headers["Content-Encoding"], "aes128gcm");
    assert.match(seen.init.headers.Authorization, /^vapid t=/);
    assert.deepEqual(JSON.parse(decryptPush(Buffer.from(seen.init.body), ua, auth)), one);
    assert.equal(await sendPush(sub, one, v, "s", async () => new Response("", { status: 410 })), "gone");
    await assert.rejects(sendPush(sub, one, v, "s", async () => new Response("", { status: 403 })), e => e instanceof SendError && !e.retry);
    await assert.rejects(sendPush(sub, one, v, "s", async () => new Response("", { status: 503 })), e => e instanceof SendError && e.retry);
});
