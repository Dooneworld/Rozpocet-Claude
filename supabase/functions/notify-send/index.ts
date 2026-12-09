// Rozpočet ČSMP – serverová funkce „notify-send“ (Supabase Edge Function, Free plán): odesílá upozornění.
//
// Volá ji databáze každou minutu, když čekají zprávy (pg_cron + pg_net, migrace 038). Zprávy připravuje
// databáze (notify_build, migrace 037) podle nastavení a oprávnění každého uživatele; tato funkce je jen
// vyzvedne, převede na e-mail (a v další verzi na push oznámení) a odešle.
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
    if (!item) return `Přejmenována kapitola ${subject}: ${quote(e.old)} → ${quote(e.new)}`;
    if (f === "final") return (e.new === true ? "Uzamčena" : "Odemčena") + ` položka ${subject}`;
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
    const line = (e: Entry) => ({ when: fmtTime(e.at, msg.digest || multiDay), who: e.actor || "", what: entryText(e) });
    const settingsHint = "Co a jak často dostáváte, nastavíte v aplikaci: ☰ → Nastavení → Upozornění.";

    let text = `${msg.digest ? "Souhrn změn" : "Upozornění"} – ${app}\n\n`;
    let rows = "";
    for (const [title, list] of groups) {
        text += title + "\n";
        rows += `<tr><td colspan="2" style="padding:16px 0 6px;font-weight:600;font-size:15px;color:#1f3a5f;border-bottom:1px solid #d8dee8">${esc(title)}</td></tr>`;
        for (const e of list) {
            const l = line(e);
            text += `  ${l.when}${l.who ? " · " + l.who : ""}: ${l.what}\n`;
            rows += `<tr><td style="padding:6px 12px 6px 0;color:#6b7280;font-size:13px;white-space:nowrap;vertical-align:top">${esc(l.when)}${l.who ? "<br>" + esc(l.who) : ""}</td>`
                + `<td style="padding:6px 0;font-size:14px;color:#111827;vertical-align:top">${esc(l.what)}</td></tr>`;
        }
        text += "\n";
    }
    if (more) {
        text += `… a dalších ${more} změn – podívejte se do historie v aplikaci.\n\n`;
        rows += `<tr><td colspan="2" style="padding:12px 0;color:#6b7280;font-size:14px">… a dalších ${more} změn – podívejte se do historie v aplikaci.</td></tr>`;
    }
    text += `Otevřít aplikaci: ${appUrl}\n\n${settingsHint}\n`;
    const html = `<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f3f5f9;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f5f9;padding:16px 8px"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;background:#ffffff;border:1px solid #d8dee8;border-radius:10px;padding:20px 24px">
<tr><td colspan="2" style="font-size:18px;font-weight:650;color:#111827;padding-bottom:4px">${esc(msg.digest ? "Souhrn změn" : "Upozornění")}</td></tr>
<tr><td colspan="2" style="font-size:13px;color:#6b7280">${esc(app)}${msg.display_name ? " · pro " + esc(msg.display_name) : ""}</td></tr>
${rows}
<tr><td colspan="2" style="padding:20px 0 4px"><a href="${esc(appUrl)}" style="display:inline-block;background:#1f5fae;color:#ffffff;text-decoration:none;padding:10px 18px;border-radius:6px;font-weight:600;font-size:14px">Otevřít aplikaci</a></td></tr>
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
