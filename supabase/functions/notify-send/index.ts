// Rozpočet ČSMP – serverová funkce „notify-send“ (Supabase Edge Function, Free plán): odesílá upozornění.
//
// Volá ji databáze každou minutu, když čekají zprávy (pg_cron + pg_net, migrace 038). Zprávy připravuje
// databáze (notify_build, migrace 037) podle nastavení a oprávnění každého uživatele; tato funkce je jen
// vyzvedne, převede na e-mail nebo push oznámení a odešle.
//
// Bezpečnost: volání musí nést tajný klíč z tabulky notify_config (hlavička x-notify-secret), který zná jen
// databáze. Proto se funkce nasazuje s vypnutým „Verify JWT“. Klíč k databázi (service_role / secret)
// Supabase funkci předává sám.
//
// Nastavení (Supabase → Edge Functions → Secrets), viz docs/NASAZENI.md, krok 5b:
//   EMAIL_PROVIDER     – „brevo“ (výchozí) nebo „resend“; jinou službu stačí doplnit do sendEmail()
//   EMAIL_API_KEY      – API klíč služby (Brevo: SMTP & API → API Keys)
//   EMAIL_FROM         – odesílací adresa ověřená u služby (Brevo: Senders)
//   EMAIL_FROM_NAME    – jméno odesílatele (výchozí „Rozpočet <organizace>“)
//   EMAIL_DAILY_LIMIT  – kolik e-mailů denně nejvýš poslat (výchozí 280; Brevo zdarma má 300 i s obnovou hesla)
//   APP_URL            – adresa aplikace do odkazů (výchozí https://rozpocet-csmp.pages.dev)
// Bez EMAIL_API_KEY a EMAIL_FROM se e-maily neposílají a čekají ve frontě (nejvýš 3 dny).
// Push oznámení nepotřebují žádné nastavení: klíče VAPID si funkce při prvním běhu vytvoří a uloží do databáze
// (migrace 039).
//
// Funkce nepotřebuje žádné knihovny (databázi volá přes REST), takže jde vložit v editoru Supabase jako jeden soubor.

// ------------------------------------------------------------------------------------------- texty zpráv

export type Entry = Record<string, any>;

const NBSP = " ";

export function money(v: unknown): string {
    const n = Number(v);
    if (!isFinite(n)) return String(v ?? "");
    const s = Math.abs(n).toFixed(2).split(".");
    const int = s[0].replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);
    return (n < 0 ? "−" : "") + int + "," + s[1] + NBSP + "Kč";
}

function pct(v: unknown): string {
    const n = Number(v);
    return (Math.round(n * 10) / 10).toString().replace(".", ",") + NBSP + "%";
}

function quote(v: unknown): string {
    if (v === null || v === undefined || v === "") return "(prázdné)";
    const t = String(v);
    return "„" + (t.length > 80 ? t.slice(0, 79) + "…" : t) + "“";
}

const ACCESS: Record<string, string> = { read: "čtení", edit: "úpravy", manage: "správce rozpočtu" };

function label(num: unknown, name: unknown): string {
    return (num ? num + " " : "") + (name ? String(name) : "(bez názvu)");
}

/** Jedna změna nebo událost jako věta (bez data a autora). */
export function entryText(e: Entry): string {
    switch (e.t) {
        case "change": return changeText(e);
        case "spending": {
            const what = e.kind === "income" ? "zdroje" : "položky";
            return `Čerpání ${what} ${quote(e.name)} překročilo ${e.threshold}${NBSP}%: ${money(e.spent)} z ${money(e.allocated)} (${pct(e.new_pct)})`;
        }
        case "new_year": return `Založen rok ${e.year}`;
        case "new_budget": return `Nový rozpočet ${quote(e.name)} v roce ${e.year}`;
        case "rights": return rightsText(e);
        case "test": return "Zkušební upozornění – e-maily z aplikace vám chodí.";
        case "backup": return "Noční záloha databáze se nepodařila." + (e.detail ? " Podrobnosti: " + e.detail : "");
        default: return "Změna";
    }
}

function changeText(e: Entry): string {
    const subject = quote(label(e.number, e.name));
    const f = String(e.field ?? "");
    if (e.entity === "column") {
        const col = quote(e.name);
        if (e.action === "insert") return `Přidán sloupec ${col} v kapitole ${quote(e.detail)}`;
        if (e.action === "delete") return `Smazán sloupec ${col} v kapitole ${quote(e.detail)}`;
        if (f === "type") return `Změněn typ sloupce ${col} v kapitole ${quote(e.detail)}`;
        return `Přejmenován sloupec v kapitole ${quote(e.detail)}: ${quote(e.old)} → ${quote(e.new)}`;
    }
    const item = e.entity === "item";
    const what = item ? (e.kind === "income" ? "zdroj" : "položka") : "kapitola";
    const fem = what !== "zdroj"; // položka, kapitola
    if (e.action === "insert") return `${fem ? "Přidána" : "Přidán"} ${what} ${subject}`;
    if (e.action === "delete") return `${fem ? "Smazána" : "Smazán"} ${what} ${subject}`;
    if (e.action === "move") {
        const to = e.new && e.new.name ? quote(e.new.name) : "jiné kapitoly";
        return `${fem ? "Přesunuta" : "Přesunut"} ${what} ${subject} do ${to}`;
    }
    if (f === "final") {
        const m = (e.new === true ? "Zamčen" : "Odemčen") + (fem ? "a" : "");
        return `${m} ${what} ${subject}`;
    }
    if (!item) return `Přejmenována kapitola ${subject}: ${quote(e.old)} → ${quote(e.new)}`;
    const amount = f === "allocated" || f === "spent" || f.startsWith("source:");
    const field = f === "name" ? "Název" : f === "allocated" ? "Alokováno" : f === "spent" ? "Vyčerpáno"
        : f === "note" ? "Poznámka" : f.startsWith("extra:") ? "Sloupec " + quote(e.detail || "sloupec")
        : f.startsWith("source:") ? "Čerpání ze zdroje " + quote(e.detail || "zdroj") : f;
    const val = (v: unknown) => amount ? money(v ?? 0) : quote(v);
    return `${fem ? "Upravena" : "Upraven"} ${what} ${subject} · ${field}: ${val(e.old)} → ${val(e.new)}`;
}

function rightsText(e: Entry): string {
    const role = quote(e.role);
    switch (e.what) {
        case "role_added": return `Byla vám přidána role ${role}`;
        case "role_removed": return `Byla vám odebrána role ${role}`;
        case "access": {
            const b = e.budget === "*" ? "všem rozpočtům" : "rozpočtu " + quote(e.budget);
            const o = e.old ? ACCESS[e.old] ?? e.old : "nic";
            const n = e.new ? ACCESS[e.new] ?? e.new : "nic";
            return `Role ${role}: přístup k ${b} změněn z „${o}“ na „${n}“`;
        }
        case "chapter": return `Role ${role}: změna podrobných práv v kapitole ${quote(e.chapter)} (rozpočet ${quote(e.budget)} ${e.year ?? ""})`.replace(" )", ")");
        case "admin": return `Role ${role} ${e.new ? "je nově administrátorská" : "už není administrátorská"}`;
        case "years": return `Role ${role} ${e.new ? "dostala" : "ztratila"} právo Správa roků`;
        default: return `Změna oprávnění role ${role}`;
    }
}

/** Změna čerpání ze zdroje mění i celkové Vyčerpáno – stejně jako v historii se ukáže jen změna zdroje. */
export function dedupe(entries: Entry[]): Entry[] {
    const bySource = new Set(entries.filter(e => e.t === "change" && String(e.field ?? "").startsWith("source:"))
        .map(e => e.entity + "|" + e.name + "|" + e.at));
    return entries.filter(e => !(e.t === "change" && e.field === "spent" && bySource.has(e.entity + "|" + e.name + "|" + e.at)));
}

// ------------------------------------------------------------------------------------------- odkazy do aplikace
// Stejný tvar jako v aplikaci (js/model.js, linkHash): #/<rok>/<id rozpočtu>[/polozka|kapitola/<id>].
// Nese stálá id (migrace 045), takže odkaz funguje i po přejmenování nebo přečíslování.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function appBase(appUrl: string): string {
    return appUrl.replace(/#.*$/, "").replace(/\/?$/, "/");
}

/** Odkaz na místo v aplikaci, kam se změna vztahuje (položka, kapitola, rozpočet, rok); "" = bez odkazu. */
export function entryLink(e: Entry, appUrl: string): string {
    const year = Number(e.year);
    if (!Number.isInteger(year) || year < 1900 || year > 9999) return "";
    const base = appBase(appUrl) + "#/" + year;
    if (e.t === "new_year") return base;
    const budget = String(e.budget_id ?? "");
    if (!UUID.test(budget)) return "";
    const at = base + "/" + budget;
    const id = (v: unknown) => UUID.test(String(v ?? "")) ? String(v) : "";
    if (e.t === "spending") return id(e.item_id) ? at + "/polozka/" + id(e.item_id) : at;
    if (e.t === "new_budget") return at;
    if (e.t !== "change") return "";
    if (e.entity === "item") {
        if (e.action !== "delete" && id(e.entity_id)) return at + "/polozka/" + id(e.entity_id);
        return id(e.chapter_id) ? at + "/kapitola/" + id(e.chapter_id) : at; // smazaná položka: její kapitola
    }
    if (e.entity === "chapter") return e.action !== "delete" && id(e.entity_id) ? at + "/kapitola/" + id(e.entity_id) : at;
    if (e.entity === "column") return id(e.chapter_id) ? at + "/kapitola/" + id(e.chapter_id) : at;
    return at;
}

/** Odkaz na rozpočet, když se všechny položky zprávy týkají jednoho rozpočtu; jinak "". */
export function commonBudgetLink(entries: Entry[], appUrl: string): string {
    const ids = new Set(entries.map(e => String(e.budget_id ?? "")));
    if (ids.size !== 1) return "";
    const e = entries[0];
    const year = Number(e.year);
    const budget = String(e.budget_id ?? "");
    if (!UUID.test(budget) || !Number.isInteger(year)) return "";
    return appBase(appUrl) + "#/" + year + "/" + budget;
}

const TZ = "Europe/Prague";

export function fmtTime(at: string, withDate = true): string {
    const d = new Date(at);
    const o: Intl.DateTimeFormatOptions = withDate
        ? { timeZone: TZ, day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" }
        : { timeZone: TZ, hour: "2-digit", minute: "2-digit" };
    return new Intl.DateTimeFormat("cs-CZ", o).format(d);
}

function esc(s: unknown): string {
    return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

function groupTitle(e: Entry): string {
    if (e.t === "test") return "Zkouška";
    if (e.t === "rights") return "Vaše role a oprávnění";
    if (e.t === "backup") return "Správa aplikace";
    if (e.t === "new_year" || e.t === "new_budget") return "Nové roky a rozpočty";
    return `${e.budget ?? "Rozpočet"} ${e.year ?? ""}`.trim();
}

export interface Mail { subject: string; html: string; text: string }

/** Celý e-mail z jedné zprávy fronty. */
export function buildEmail(msg: { digest: boolean; payload: any; org_name?: string; display_name?: string },
                           appUrl: string): Mail {
    const app = "Rozpočet" + (msg.org_name ? " " + msg.org_name : "");
    const entries = dedupe(Array.isArray(msg.payload?.entries) ? msg.payload.entries : []);
    const more = Number(msg.payload?.more) || 0;
    const groups = new Map<string, Entry[]>();
    for (const e of entries) {
        const g = groupTitle(e);
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g)!.push(e);
    }
    const count = entries.length + more;
    const only = groups.size === 1 ? [...groups.keys()][0] : "";
    let subject: string;
    if (msg.digest) subject = `${app}: souhrn změn (${count})`;
    else if (entries.length === 1) subject = `${app}: ${entryText(entries[0])}`;
    else subject = `${app}: ${count} ${count < 5 ? "změny" : "změn"}${only ? " – " + only : ""}`;
    if (subject.length > 150) subject = subject.slice(0, 149) + "…";

    const multiDay = entries.length > 0 && new Set(entries.map(e => fmtTime(e.at).split(" ").slice(0, 2).join(" "))).size > 1;
    const line = (e: Entry) => ({ when: fmtTime(e.at, msg.digest || multiDay), who: e.actor || "", what: entryText(e), link: entryLink(e, appUrl) });
    // jediná změna → tlačítko vede rovnou na ni; jinak na rozpočet (jsou-li všechny z jednoho), jinak do aplikace
    const mainLink = (entries.length === 1 && !more ? entryLink(entries[0], appUrl) : "")
        || (entries.length > 1 ? commonBudgetLink(entries, appUrl) : "") || appUrl;
    const mainLabel = mainLink === appUrl ? "Otevřít aplikaci" : entries.length === 1 && !more ? "Zobrazit v aplikaci" : "Otevřít rozpočet";
    const linkStyle = "color:#111827;text-decoration:underline;text-decoration-color:#9ca3af";
    const settingsHint = "Co a jak často dostáváte, nastavíte v aplikaci: ☰ → Nastavení → Upozornění.";

    let text = `${msg.digest ? "Souhrn změn" : "Upozornění"} – ${app}\n\n`;
    let rows = "";
    for (const [title, list] of groups) {
        const gLink = commonBudgetLink(list, appUrl);
        text += title + (gLink ? " – " + gLink : "") + "\n";
        rows += `<tr><td colspan="2" style="padding:16px 0 6px;font-weight:600;font-size:15px;color:#1f3a5f;border-bottom:1px solid #d8dee8">${gLink
            ? `<a href="${esc(gLink)}" style="color:#1f3a5f;text-decoration:none">${esc(title)}</a>` : esc(title)}</td></tr>`;
        for (const e of list) {
            const l = line(e);
            text += `  ${l.when}${l.who ? " · " + l.who : ""}: ${l.what}\n`;
            if (l.link && l.link !== gLink) text += `    ${l.link}\n`;
            rows += `<tr><td style="padding:6px 12px 6px 0;color:#6b7280;font-size:13px;white-space:nowrap;vertical-align:top">${esc(l.when)}${l.who ? "<br>" + esc(l.who) : ""}</td>`
                + `<td style="padding:6px 0;font-size:14px;color:#111827;vertical-align:top">${l.link
                    ? `<a href="${esc(l.link)}" style="${linkStyle}">${esc(l.what)}</a>` : esc(l.what)}</td></tr>`;
        }
        text += "\n";
    }
    if (more) {
        text += `… a dalších ${more} změn – podívejte se do historie v aplikaci.\n\n`;
        rows += `<tr><td colspan="2" style="padding:12px 0;color:#6b7280;font-size:14px">… a dalších ${more} změn – podívejte se do historie v aplikaci.</td></tr>`;
    }
    text += `${mainLabel}: ${mainLink}\n\n${settingsHint}\n`;
    const html = `<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f3f5f9;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f5f9;padding:16px 8px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;background:#ffffff;border:1px solid #d8dee8;border-radius:10px;padding:20px 24px">
<tr><td colspan="2" style="font-size:18px;font-weight:650;color:#111827;padding-bottom:4px">${esc(msg.digest ? "Souhrn změn" : "Upozornění")}</td></tr>
<tr><td colspan="2" style="font-size:13px;color:#6b7280">${esc(app)}${msg.display_name ? " · pro " + esc(msg.display_name) : ""}</td></tr>
${rows}
<tr><td colspan="2" style="padding:20px 0 4px"><a href="${esc(mainLink)}" style="display:inline-block;background:#1f5fae;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:6px;font-weight:600;font-size:14px">${esc(mainLabel)}</a></td></tr>
<tr><td colspan="2" style="padding-top:12px;font-size:12px;color:#6b7280">${esc(settingsHint)}</td></tr>
</table></td></tr></table></body></html>`;
    return { subject, html, text };
}

// ------------------------------------------------------------------------------------------- odesílání

export interface EmailConfig { provider: string; apiKey: string; from: string; fromName: string }

export class SendError extends Error {
    retry: boolean;
    constructor(message: string, retry: boolean) { super(message); this.retry = retry; }
}

/** Odešle e-mail zvolenou službou. Jiná služba = další větev se stejným vstupem. */
export async function sendEmail(cfg: EmailConfig, to: { email: string; name: string }, mail: Mail,
                                fetchFn: typeof fetch = fetch): Promise<void> {
    let res: Response;
    if (cfg.provider === "resend") {
        res = await fetchFn("https://api.resend.com/emails", {
            method: "POST",
            headers: { "Authorization": "Bearer " + cfg.apiKey, "Content-Type": "application/json" },
            body: JSON.stringify({ from: `${cfg.fromName} <${cfg.from}>`, to: [to.email], subject: mail.subject, html: mail.html, text: mail.text })
        });
    } else if (cfg.provider === "brevo") {
        res = await fetchFn("https://api.brevo.com/v3/smtp/email", {
            method: "POST",
            headers: { "api-key": cfg.apiKey, "Content-Type": "application/json", "Accept": "application/json" },
            body: JSON.stringify({
                sender: { email: cfg.from, name: cfg.fromName },
                to: [{ email: to.email, name: to.name || undefined }],
                subject: mail.subject, htmlContent: mail.html, textContent: mail.text,
                tags: ["upozorneni"]
            })
        });
    } else {
        throw new SendError("Neznámá e-mailová služba: " + cfg.provider, false);
    }
    if (res.ok) return;
    const body = (await res.text()).slice(0, 300);
    // 400 = chybná adresa nebo obsah (nezkoušet znovu); 401/403 = špatný klíč, 429/5xx = limit nebo výpadek (zkusit později)
    throw new SendError(`HTTP ${res.status}: ${body}`, res.status !== 400);
}


// ------------------------------------------------------------------------------------------- push oznámení
// Web Push bez knihoven: šifrování obsahu podle RFC 8291 (aes128gcm) a podpis VAPID (RFC 8292, ES256) přes Web Crypto.

export interface Push { title: string; body: string; url: string; tag: string }

/** Text push oznámení z jedné zprávy fronty (krátký: telefon ukáže 2–4 řádky). */
export function buildPush(msg: { id?: number; payload: any; org_name?: string }, appUrl: string): Push {
    const app = "Rozpočet" + (msg.org_name ? " " + msg.org_name : "");
    const entries = dedupe(Array.isArray(msg.payload?.entries) ? msg.payload.entries : []);
    const count = entries.length + (Number(msg.payload?.more) || 0);
    const texts = entries.map(e => entryText(e) + (e.t === "change" && e.budget ? ` (${e.budget})` : ""));
    let title = app, body = texts[0] ?? "";
    if (count > 1) {
        title = `${app}: ${count} ${count < 5 ? "změny" : "změn"}`;
        body = texts.slice(0, 3).join("\n") + (count > 3 ? "\n…" : "");
    }
    if (body.length > 300) body = body.slice(0, 299) + "…";
    // klepnutí: jediná změna → rovnou na ni, změny jednoho rozpočtu → rozpočet, jinak aplikace
    const url = (count === 1 && entries.length === 1 ? entryLink(entries[0], appUrl) : "") || commonBudgetLink(entries, appUrl) || appUrl;
    return { title, body, url, tag: "rozpocet-" + (msg.id ?? Date.now()) };
}

const te = new TextEncoder();

export function b64u(bytes: Uint8Array): string {
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function unb64u(text: string): Uint8Array {
    const s = atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
    const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
    return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, length * 8));
}

/** Nové klíče VAPID: veřejný (base64url, 65 B) pro prohlížeč, soukromý jako JWK (zůstává v databázi). */
export async function generateVapid(): Promise<{ publicKey: string; privateJwk: string }> {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    return { publicKey: b64u(pub), privateJwk: JSON.stringify(jwk) };
}

/** Hlavička Authorization „vapid t=…, k=…“ pro danou adresu odběru. */
export async function vapidHeader(endpoint: string, vapid: { publicKey: string; privateJwk: string }, subject: string,
                                  now = Date.now()): Promise<string> {
    const aud = new URL(endpoint).origin;
    const head = b64u(te.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
    const body = b64u(te.encode(JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })));
    const key = await crypto.subtle.importKey("jwk", JSON.parse(vapid.privateJwk), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
    const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, te.encode(head + "." + body)));
    return `vapid t=${head}.${body}.${b64u(sig)}, k=${vapid.publicKey}`;
}

/** Zašifruje obsah pro jedno zařízení (RFC 8291, jeden záznam aes128gcm). */
export async function encryptPush(plain: Uint8Array, p256dh: string, auth: string,
                                  fixed?: { salt: Uint8Array; pair: CryptoKeyPair }): Promise<Uint8Array> {
    const uaPublic = unb64u(p256dh);
    const authSecret = unb64u(auth);
    const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16));
    const pair = fixed?.pair ?? await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]) as CryptoKeyPair;
    const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
    const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
    const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, pair.privateKey, 256));
    const ikm = await hkdf(authSecret, shared, concat(te.encode("WebPush: info\0"), uaPublic, asPublic), 32);
    const cek = await hkdf(salt, ikm, te.encode("Content-Encoding: aes128gcm\0"), 16);
    const nonce = await hkdf(salt, ikm, te.encode("Content-Encoding: nonce\0"), 12);
    const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
    const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, concat(plain, new Uint8Array([2]))));
    const rs = new Uint8Array([0, 0, 0x10, 0]); // velikost záznamu 4096
    return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, cipher);
}

/** Odešle push na jedno zařízení. Vrací "gone", když odběr už neplatí (zařízení se odhlásilo). */
export async function sendPush(sub: { endpoint: string; p256dh: string; auth: string }, push: Push,
                               vapid: { publicKey: string; privateJwk: string }, subject: string,
                               fetchFn: typeof fetch = fetch): Promise<"ok" | "gone"> {
    const body = await encryptPush(te.encode(JSON.stringify(push)), sub.p256dh, sub.auth);
    const res = await fetchFn(sub.endpoint, {
        method: "POST",
        headers: {
            "Authorization": await vapidHeader(sub.endpoint, vapid, subject),
            "Content-Encoding": "aes128gcm",
            "Content-Type": "application/octet-stream",
            "TTL": "86400",
            "Urgency": "normal"
        },
        body
    });
    if (res.ok) return "ok";
    if (res.status === 404 || res.status === 410) return "gone";
    const text = (await res.text()).slice(0, 200);
    throw new SendError(`push HTTP ${res.status}: ${text}`, res.status === 429 || res.status >= 500);
}

// ------------------------------------------------------------------------------------------- server

function key(jsonVar: string, legacyVar: string): string {
    try {
        const all = JSON.parse(Deno.env.get(jsonVar) ?? "");
        const k = all["default"] ?? Object.values(all)[0];
        if (typeof k === "string" && k) return k;
    } catch (_) { /* proměnná chybí */ }
    return Deno.env.get(legacyVar) ?? "";
}

async function rpc(name: string, args: Record<string, unknown>): Promise<any> {
    const url = (Deno.env.get("SUPABASE_URL") ?? "") + "/rest/v1/rpc/" + name;
    const k = key("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");
    const headers: Record<string, string> = { "apikey": k, "Content-Type": "application/json" };
    if (k.startsWith("eyJ")) headers["Authorization"] = "Bearer " + k; // starý klíč service_role (JWT)
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(args) });
    if (!res.ok) throw new Error(`Databáze (${name}): HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
    const t = await res.text();
    return t ? JSON.parse(t) : null;
}

function json(status: number, body: Record<string, unknown>): Response {
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
}

async function handle(req: Request): Promise<Response> {
    if (req.method !== "POST") return json(405, { error: "Jen POST." });
    if (!(await rpc("notify_auth", { p_secret: req.headers.get("x-notify-secret") ?? "" }))) {
        return json(401, { error: "Neplatný klíč." });
    }
    const env = (n: string, d = "") => (Deno.env.get(n) ?? d).trim();
    const appUrl = env("APP_URL", "https://rozpocet-csmp.pages.dev");
    const result: Record<string, unknown> = {};

    const cfg: EmailConfig = {
        provider: env("EMAIL_PROVIDER", "brevo").toLowerCase(),
        apiKey: env("EMAIL_API_KEY"),
        from: env("EMAIL_FROM"),
        fromName: env("EMAIL_FROM_NAME")
    };
    if (cfg.apiKey && cfg.from) {
        const limit = parseInt(env("EMAIL_DAILY_LIMIT", "280"), 10) || 280;
        const rows: any[] = await rpc("notify_take", { p_channel: "email", p_max: 50, p_daily_limit: limit }) ?? [];
        let sent = 0, failed = 0;
        for (const m of rows) {
            if (!cfg.fromName) cfg.fromName = "Rozpočet" + (m.org_name ? " " + m.org_name : "");
            try {
                await sendEmail(cfg, { email: m.email, name: m.display_name }, buildEmail(m, appUrl));
                await rpc("notify_done", { p_id: m.id });
                sent++;
            } catch (e) {
                const err = e as Error;
                await rpc("notify_done", { p_id: m.id, p_error: err.message, p_retry: !(e instanceof SendError) || e.retry });
                failed++;
            }
        }
        result.email = { sent, failed };
    } else {
        result.email = "nenastaveno (EMAIL_API_KEY, EMAIL_FROM)";
    }

    // push: klíče VAPID si funkce při prvním běhu vytvoří sama (bez migrace 039 se push přeskočí)
    let vapid: { publicKey: string; privateJwk: string } | null = null;
    try {
        const v = (await rpc("notify_vapid", {}) ?? [])[0];
        if (v && v.vapid_public) vapid = { publicKey: v.vapid_public, privateJwk: v.vapid_private };
        else if (v) {
            const fresh = await generateVapid();
            await rpc("notify_set_vapid", { p_public: fresh.publicKey, p_private: fresh.privateJwk });
            const again = (await rpc("notify_vapid", {}) ?? [])[0];
            vapid = { publicKey: again.vapid_public, privateJwk: again.vapid_private };
        }
    } catch (e) {
        result.push = "nedostupné: " + (e as Error).message;
    }
    if (vapid) {
        const subject = cfg.from ? "mailto:" + cfg.from : appUrl;
        const rows: any[] = await rpc("notify_take", { p_channel: "push", p_max: 50, p_daily_limit: 0 }) ?? [];
        let sent = 0, failed = 0;
        for (const m of rows) {
            const targets: any[] = await rpc("push_targets", { p_user: m.user_id }) ?? [];
            const push = buildPush(m, appUrl);
            let ok = 0, retry = false, last = "";
            for (const t of targets) {
                try {
                    const r = await sendPush(t, push, vapid, subject);
                    await rpc("push_result", { p_endpoint: t.endpoint, p_gone: r === "gone" });
                    if (r === "ok") ok++;
                } catch (e) {
                    last = (e as Error).message;
                    retry = retry || !(e instanceof SendError) || e.retry;
                }
            }
            if (ok || !targets.length || !last) await rpc("notify_done", { p_id: m.id });
            else await rpc("notify_done", { p_id: m.id, p_error: last, p_retry: retry });
            if (ok) sent++; else if (last) failed++;
        }
        result.push = { sent, failed };
    }
    return json(200, { ok: true, ...result });
}

const runtime = (globalThis as any).Deno;
if (runtime && runtime.serve) {
    runtime.serve(async (req: Request) => {
        try {
            return await handle(req);
        } catch (e) {
            console.error(e);
            return json(500, { error: (e as Error).message });
        }
    });
}
