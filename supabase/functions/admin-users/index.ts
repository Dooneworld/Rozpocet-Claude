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
// Odpověď: { ok: true, ... } nebo { error: "česká zpráva" } s chybovým kódem.

import { createClient } from "npm:@supabase/supabase-js@2";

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
    constructor(public status: number, message: string) { super(message); }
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

Deno.serve(async (req: Request) => {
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

        throw new HttpError(400, "Neznámá akce.");
    } catch (e) {
        if (e instanceof HttpError) return reply(e.status, { error: e.message });
        console.error(e);
        return reply(500, { error: "Chyba serverové funkce: " + (e instanceof Error ? e.message : String(e)) });
    }
});
