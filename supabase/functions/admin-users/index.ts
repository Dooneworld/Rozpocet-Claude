// Rozpočet ČSMP – serverová funkce „admin-users“ (Supabase Edge Function, Free plán).
//
// Administrátor přes ni v aplikaci zakládá účty, nastavuje dočasná hesla, mění e-maily, blokuje a maže uživatele.
// Potřebuje tajný klíč (secret / service_role), který do prohlížeče nikdy nesmí – proto běží na serveru.
// Supabase ho funkci předává sám (proměnné prostředí), nic se nenastavuje.
//
// Bezpečnost: funkce si sama ověří přihlášení volajícího a že je administrátor (databázová funkce
// is_admin, zablokovaný administrátor neprojde). Proto se nasazuje s vypnutým „Verify JWT“.
// Pravidla (nelze zablokovat ani smazat sebe ani posledního administrátora) hlídá databáze (migrace 017 a 025).
//
// Nasazení: docs/NASAZENI.md, krok 5a (v prohlížeči přes Supabase → Edge Functions, nebo
// `supabase functions deploy admin-users --no-verify-jwt`).
//
// Požadavek: POST JSON { action, ... }
//   { action: "create", email, password, displayName?, roles?: uuid[] }  – nový účet, e-mail se nepotvrzuje
//   { action: "set-password", userId, password }                         – nové dočasné heslo
//   { action: "block", userId } / { action: "unblock", userId }          – zablokování bez smazání
//   { action: "set-email", userId, email }                               – nový přihlašovací e-mail, nepotvrzuje se (migrace 025)
//   { action: "delete", userId }                                         – smazání účtu, historie změn zůstane (migrace 025)
//   { action: "send-credentials", userId, password, kind?: "new"|"reset" } – pošle uživateli e-mail s přihlašovacími údaji
//        (adresa se bere z jeho účtu, ne od volajícího; stejný vzhled jako obnova hesla a upozornění)
//
// Odesílání e-mailů používá stejná tajemství (secrets) projektu jako funkce notify-send:
//   EMAIL_API_KEY, EMAIL_FROM (povinné), EMAIL_PROVIDER (brevo|resend), EMAIL_FROM_NAME, APP_URL.
// Odpověď: { ok: true, ... } nebo { error: "česká zpráva" } s chybovým kódem.

const CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS"
};

// „Navždy“ (100 let) – Supabase Auth nemá trvalý zákaz jinak než dlouhou dobou.
const BAN_FOREVER = "876000h";

function reply(status: number, body: Record<string, unknown>): Response {
    return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });
}

/** Klíč z nových proměnných (JSON se jmény klíčů), jinak ze starých (anon / service_role). */
function key(jsonVar: string, legacyVar: string): string {
    try {
        const all = JSON.parse(Deno.env.get(jsonVar) ?? "");
        const k = all["default"] ?? Object.values(all)[0];
        if (typeof k === "string" && k) return k;
    } catch (_) { /* proměnná chybí */ }
    return Deno.env.get(legacyVar) ?? "";
}

class HttpError extends Error {
    status: number;
    constructor(status: number, message: string) { super(message); this.status = status; }
}

function dbError(error: { code?: string; message?: string }): HttpError {
    if (error.code === "42501") return new HttpError(403, error.message || "Nemáte oprávnění.");
    if (error.code === "RB400") return new HttpError(400, error.message || "Neplatný požadavek.");
    return new HttpError(500, "Chyba databáze: " + (error.message || "neznámá"));
}

function authError(message: string): HttpError {
    if (/already been registered|already registered|email_exists|already exists/i.test(message)) {
        return new HttpError(409, "Účet s tímto e-mailem už existuje.");
    }
    if (/password/i.test(message) && /(short|weak|at least|characters)/i.test(message)) {
        return new HttpError(400, "Heslo je příliš slabé (alespoň 8 znaků, podle nastavení Supabase i písmena a číslice).");
    }
    if (/email/i.test(message) && /invalid|valid/i.test(message)) return new HttpError(400, "Neplatný e-mail.");
    return new HttpError(400, message);
}

function checkPassword(p: unknown): string {
    const s = typeof p === "string" ? p : "";
    if (s.length < 8) throw new HttpError(400, "Heslo musí mít alespoň 8 znaků.");
    if (s.length > 72) throw new HttpError(400, "Heslo může mít nejvýš 72 znaků.");
    return s;
}

function checkUserId(id: unknown): string {
    const s = typeof id === "string" ? id : "";
    if (!/^[0-9a-f-]{36}$/i.test(s)) throw new HttpError(400, "Chybí uživatel.");
    return s;
}

// ------------------------------------------------------------------------------------------- e-mail s údaji

function esc(s: unknown): string {
    return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]!));
}

export interface Mail { subject: string; html: string; text: string }

/** E-mail s přihlašovacími údaji (nový účet / nové dočasné heslo) ve vzhledu e-mailu obnovy hesla. */
export function buildCredentialsEmail(o: { email: string; password: string; kind?: string; displayName?: string; orgName?: string },
                                      appUrl: string): Mail {
    const app = "Rozpočet" + (o.orgName ? " " + o.orgName : "");
    const link = appUrl.replace(/#.*$/, "").replace(/\/?$/, "/");
    const reset = o.kind === "reset";
    const title = reset ? "Nové dočasné heslo" : "Přístup do aplikace";
    const subject = `${app}: ${reset ? "nové dočasné heslo" : "přihlašovací údaje"}`;
    const intro = reset
        ? `administrátor vám nastavil nové dočasné heslo do aplikace ${app}. Dosavadní heslo už neplatí.`
        : `administrátor vám založil účet v aplikaci ${app}. Přihlásíte se těmito údaji:`;
    const after = "Po prvním přihlášení si aplikace řekne o vlastní heslo, dočasné heslo pak přestane platit.";
    const hello = "Dobrý den,"; // jméno v 1. pádě by v oslovení znělo divně
    const text = `${hello}\n${intro}\n\nAdresa: ${link}\nE-mail: ${o.email}\nDočasné heslo: ${o.password}\n\n${after}\n\n`
        + `Pokud jste o přístup nežádali, e-mail ignorujte nebo se ozvěte administrátorovi.\n`;
    const font = "font-family:Inter,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
    const mono = "font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace";
    const logo = link + "logo-csmp.png";
    const row = (label: string, value: string, code = false) =>
        `<tr><td class="who t-muted" width="130" valign="top" style="width:130px;padding:10px 12px 10px 0;color:#5f6b7d;font-size:13px;line-height:22px;vertical-align:top">${esc(label)}</td>`
        + `<td class="chg t-main" valign="top" style="padding:10px 0;font-size:${code ? 17 : 15}px;line-height:22px;color:#0f1a2a;vertical-align:top;word-break:break-all;${code ? mono + ";font-weight:600;letter-spacing:.04em" : ""}">${value}</td></tr>`;
    const html = `<!doctype html><html lang="cs"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="x-apple-disable-message-reformatting"><meta name="color-scheme" content="light dark"><meta name="supported-color-schemes" content="light dark">
<title>${esc(subject)}</title>
<style>
body{margin:0;padding:0;-webkit-text-size-adjust:100%}
@media (max-width:620px){.wrap{padding:16px 10px!important}.card-pad{padding:24px 20px!important}.hdr-pad{padding:20px!important}
.who{display:block!important;width:auto!important;padding:12px 0 0!important}.chg{display:block!important;width:auto!important;padding-top:0!important}
.btn a{display:block!important;text-align:center!important}.org{font-size:12px!important;letter-spacing:.06em!important}}
@media (prefers-color-scheme:dark){body,.bg{background:#070b14!important}.card{background:#0f1522!important;border-color:#1f2a3d!important}
.hdr{background:#111a29!important;border-color:#1f2a3d!important}.t-main{color:#e8edf5!important}.t-muted{color:#8e9ab0!important}
.t-chap{color:#8fc0ff!important}.line{border-color:#1f2a3d!important}.pill{background:#142338!important;color:#8fc0ff!important}
.box{background:#111a29!important;border-color:#1f2a3d!important}.lnk{color:#6aa5ff!important}}
</style></head>
<body style="margin:0;padding:0;background:#eef2f8">
<div style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(reset ? "Nové dočasné heslo do aplikace " + app + "." : "Přihlašovací údaje do aplikace " + app + ".")}</div>
<table role="presentation" class="bg" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#eef2f8;background-image:radial-gradient(900px 500px at 10% -10%,#cfe0fb 0%,transparent 60%),radial-gradient(800px 450px at 100% 0%,#dcd6fb 0%,transparent 55%),radial-gradient(800px 600px at 50% 110%,#d3efe9 0%,transparent 60%)">
<tr><td align="center" class="wrap" style="padding:36px 16px">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px">
<tr><td class="hdr hdr-pad" style="background:#ffffff;border:1px solid #e2e8f0;border-bottom:0;border-radius:20px 20px 0 0;padding:22px 32px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td width="56" valign="middle" style="width:56px"><div style="width:52px;height:52px;border-radius:12px;background:#ffffff;overflow:hidden"><img src="${esc(logo)}" width="52" height="52" alt="ČSMP" style="display:block;width:52px;height:52px;border:0;outline:none;border-radius:12px"></div></td>
<td valign="middle" style="padding-left:14px;${font}"><div class="org t-chap" style="font-size:13px;line-height:17px;font-weight:800;letter-spacing:.08em;color:#133e70;text-transform:uppercase">Český svaz<br>moderního pětiboje</div></td>
<td align="right" valign="middle" style="${font}"><span class="pill" style="display:inline-block;background:#e8f0fb;color:#1f5fae;font-size:12px;font-weight:600;line-height:16px;padding:6px 12px;border-radius:999px;white-space:nowrap">Rozpočet</span></td>
</tr></table></td></tr>
<tr><td style="font-size:0;line-height:0;border-left:1px solid #e2e8f0;border-right:1px solid #e2e8f0;background:#ffffff"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>
<td height="4" style="height:4px;background:#1f4e9c;font-size:0;line-height:0">&nbsp;</td><td height="4" style="height:4px;background:#e1262d;font-size:0;line-height:0">&nbsp;</td><td height="4" style="height:4px;background:#b9b6ae;font-size:0;line-height:0">&nbsp;</td>
</tr></table></td></tr>
<tr><td class="card card-pad" style="background:#ffffff;border:1px solid #e2e8f0;border-top:0;border-radius:0 0 20px 20px;padding:32px 32px 28px;box-shadow:0 10px 30px -8px rgba(31,78,140,.18);${font}">
<div class="t-main" style="font-size:24px;line-height:30px;font-weight:700;letter-spacing:-.02em;color:#0f1a2a">${esc(title)}</div>
<div class="t-muted" style="font-size:14px;line-height:20px;color:#5f6b7d;margin-top:4px">${esc(app)} · ${esc(o.email)}</div>
<div class="t-main" style="font-size:15px;line-height:23px;color:#0f1a2a;margin-top:24px">${esc(hello)}<br>${esc(intro)}</div>
<table role="presentation" class="box" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:20px;background:#f5f8fc;border:1px solid #e2e8f0;border-radius:14px"><tr><td style="padding:8px 20px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
${row("Adresa", `<a href="${esc(link)}" class="lnk" style="color:#1f5fae;text-decoration:underline">${esc(link)}</a>`)}
${row("E-mail", esc(o.email))}
${row("Dočasné heslo", esc(o.password), true)}
</table></td></tr></table>
<div class="t-muted" style="font-size:13px;line-height:20px;color:#5f6b7d;margin-top:16px">${esc(after)}</div>
<table role="presentation" class="btn" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin-top:26px"><tr><td align="left">
<a href="${esc(link)}" style="display:inline-block;background:#1f5fae;background-image:linear-gradient(180deg,#4a8be6,#1f5fae);color:#ffffff;font-size:15px;font-weight:600;line-height:20px;text-decoration:none;padding:13px 26px;border-radius:999px;box-shadow:0 6px 16px -6px rgba(31,95,174,.6)">Přihlásit se</a>
</td></tr></table>
<div class="line" style="border-top:1px solid #e2e8f0;margin-top:28px;padding-top:16px"><div class="t-muted" style="font-size:12.5px;line-height:19px;color:#5f6b7d">Pokud jste o přístup nežádali, e-mail ignorujte nebo se ozvěte administrátorovi.</div></div>
</td></tr>
<tr><td align="center" style="padding:20px 16px 0;${font}"><div class="t-muted" style="font-size:12px;line-height:18px;color:#7a8597">Český svaz moderního pětiboje · ${esc(app)}<br>E-mail byl odeslán automaticky, neodpovídejte na něj.</div></td></tr>
</table></td></tr></table></body></html>`;
    return { subject, html, text };
}

export interface EmailConfig { provider: string; apiKey: string; from: string; fromName: string }

/** Odešle e-mail stejnou službou jako notify-send (Brevo / Resend). */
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
                tags: ["prihlasovaci-udaje"]
            })
        });
    } else {
        throw new HttpError(500, "Neznámá e-mailová služba: " + cfg.provider);
    }
    if (res.ok) return;
    const body = (await res.text()).slice(0, 200);
    throw new HttpError(502, `E-mail se nepodařilo odeslat (služba odpověděla HTTP ${res.status}: ${body}).`);
}

// ------------------------------------------------------------------------------------------- server

// supabase-js se načítá jen v Supabase (Deno); testy v Node načtou jen šablonu a odesílání výše.
const runtime = (globalThis as any).Deno;
const createClient: any = runtime && runtime.serve ? (await import("npm:@supabase/supabase-js@2")).createClient : null;

if (runtime && runtime.serve) runtime.serve(async (req: Request) => {
    if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
    if (req.method !== "POST") return reply(405, { error: "Použijte POST." });
    try {
        const url = Deno.env.get("SUPABASE_URL") ?? "";
        const publicKey = key("SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY");
        const secretKey = key("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");
        if (!url || !publicKey || !secretKey) throw new HttpError(500, "Funkci chybí klíče projektu Supabase.");

        // 1) kdo volá: platné přihlášení + administrátor (dotazy jako on, tedy s jeho oprávněními)
        const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
        if (!token) throw new HttpError(401, "Nejste přihlášen.");
        const asUser = createClient(url, publicKey, {
            global: { headers: { Authorization: "Bearer " + token } },
            auth: { persistSession: false, autoRefreshToken: false }
        });
        const { data: who, error: whoErr } = await asUser.auth.getUser(token);
        if (whoErr || !who?.user) throw new HttpError(401, "Přihlášení vypršelo. Přihlaste se znovu.");
        const { data: admin, error: adminErr } = await asUser.rpc("is_admin");
        if (adminErr) throw dbError(adminErr);
        if (admin !== true) throw new HttpError(403, "Účty spravuje jen administrátor.");

        // 2) správa účtů tajným klíčem (jen Auth API; data v tabulkách mění databázové funkce jako administrátor)
        const service = createClient(url, secretKey, { auth: { persistSession: false, autoRefreshToken: false } });
        const body = await req.json().catch(() => ({}));
        const action = String(body.action ?? "");

        if (action === "create") {
            const email = String(body.email ?? "").trim().toLowerCase();
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, "Neplatný e-mail.");
            const password = checkPassword(body.password);
            const roles = Array.isArray(body.roles) ? body.roles.filter((r: unknown) => typeof r === "string") : [];
            const displayName = typeof body.displayName === "string" ? body.displayName.slice(0, 100) : "";
            const { data, error } = await service.auth.admin.createUser({ email, password, email_confirm: true });
            if (error || !data?.user) throw authError(error?.message ?? "Účet se nepodařilo založit.");
            const { error: prepErr } = await asUser.rpc("admin_prepare_user", {
                p_user: data.user.id, p_display_name: displayName, p_roles: roles
            });
            if (prepErr) {
                return reply(200, { ok: true, userId: data.user.id, warning: "Účet je založený, ale nepodařilo se nastavit jméno a role: " + prepErr.message });
            }
            return reply(200, { ok: true, userId: data.user.id });
        }

        if (action === "set-password") {
            const userId = checkUserId(body.userId);
            const password = checkPassword(body.password);
            // nejdřív databáze (ověří, že uživatel existuje), pak heslo
            const { error: prepErr } = await asUser.rpc("admin_prepare_user", { p_user: userId });
            if (prepErr) throw dbError(prepErr);
            const { error } = await service.auth.admin.updateUserById(userId, { password });
            if (error) throw authError(error.message);
            return reply(200, { ok: true });
        }

        if (action === "block" || action === "unblock") {
            const userId = checkUserId(body.userId);
            const blocked = action === "block";
            // databáze ověří pravidla (ne sebe, ne posledního administrátora) a hned odebere práva
            const { error: dbErr } = await asUser.rpc("admin_set_blocked", { p_user: userId, p_blocked: blocked });
            if (dbErr) throw dbError(dbErr);
            const { error } = await service.auth.admin.updateUserById(userId, { ban_duration: blocked ? BAN_FOREVER : "none" });
            if (error) {
                await asUser.rpc("admin_set_blocked", { p_user: userId, p_blocked: !blocked }); // vrátit stav
                throw authError(error.message);
            }
            // Přihlášení zablokovaného se už neobnoví (ban) a databáze mu práva odebrala hned.
            return reply(200, { ok: true });
        }

        if (action === "set-email") {
            const userId = checkUserId(body.userId);
            const email = String(body.email ?? "").trim().toLowerCase();
            if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, "Neplatný e-mail.");
            // databáze ověří administrátora, existenci uživatele a že e-mail nikdo jiný nemá
            const { error: dbErr } = await asUser.rpc("admin_prepare_email", { p_user: userId, p_email: email });
            if (dbErr) throw dbError(dbErr);
            // email_confirm: nový e-mail platí hned, bez potvrzovacího e-mailu (jako při zakládání)
            const { error } = await service.auth.admin.updateUserById(userId, { email, email_confirm: true });
            if (error) throw authError(error.message);
            // app_users.email přepíše trigger on_auth_user_email (migrace 025)
            return reply(200, { ok: true });
        }

        if (action === "delete") {
            const userId = checkUserId(body.userId);
            // databáze ověří pravidla (ne sebe, ne posledního administrátora) a doplní jména v historii
            const { error: dbErr } = await asUser.rpc("admin_prepare_delete", { p_user: userId });
            if (dbErr) throw dbError(dbErr);
            const { error } = await service.auth.admin.deleteUser(userId);
            if (error) throw authError(error.message);
            // s účtem zmizí app_users a user_roles (on delete cascade); historie změn zůstává
            return reply(200, { ok: true });
        }

        if (action === "send-credentials") {
            const userId = checkUserId(body.userId);
            const password = checkPassword(body.password);
            const env = (n: string, d = "") => (Deno.env.get(n) ?? d).trim();
            const cfg: EmailConfig = {
                provider: env("EMAIL_PROVIDER", "brevo").toLowerCase(),
                apiKey: env("EMAIL_API_KEY"),
                from: env("EMAIL_FROM"),
                fromName: env("EMAIL_FROM_NAME")
            };
            if (!cfg.apiKey || !cfg.from) throw new HttpError(500, "Odesílání e-mailů není nastavené (EMAIL_API_KEY, EMAIL_FROM).");
            // adresa jen z účtu uživatele – funkce nepošle údaje nikam jinam
            const { data: target, error: getErr } = await service.auth.admin.getUserById(userId);
            if (getErr || !target?.user?.email) throw new HttpError(400, "Uživatel nenalezen.");
            const { data: au } = await asUser.from("app_users").select("display_name").eq("user_id", userId).maybeSingle();
            const { data: st } = await asUser.rpc("login_settings");
            const orgName = (Array.isArray(st) ? st[0]?.org_name : st?.org_name) || "";
            const displayName = (au?.display_name ?? "").trim();
            if (!cfg.fromName) cfg.fromName = "Rozpočet" + (orgName ? " " + orgName : "");
            const mail = buildCredentialsEmail({
                email: target.user.email, password, kind: body.kind === "reset" ? "reset" : "new", displayName, orgName
            }, env("APP_URL", "https://rozpocet-csmp.pages.dev"));
            await sendEmail(cfg, { email: target.user.email, name: displayName }, mail);
            return reply(200, { ok: true, email: target.user.email });
        }

        throw new HttpError(400, "Neznámá akce.");
    } catch (e) {
        if (e instanceof HttpError) return reply(e.status, { error: e.message });
        console.error(e);
        return reply(500, { error: "Chyba serverové funkce: " + (e instanceof Error ? e.message : String(e)) });
    }
});
