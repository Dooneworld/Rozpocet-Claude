-- =============================================================================
-- Rozpočet ČSMP – migrace 057: přihlášená zařízení a odhlášení ze všech zařízení
--
-- Spouští se automaticky po sloučení do test a do main (workflow Migrace databáze).
--
-- Uživatel (2026-12-19): v Nastavení → Účet seznam přihlášených zařízení (kdy se přihlásilo, prohlížeč
-- a zařízení, kdy bylo naposledy aktivní) a tlačítko „Odhlásit ze všech zařízení“. Administrátor vidí
-- u každého uživatele poslední přihlášení a jeho zařízení a může ho odhlásit všude (např. po ztrátě
-- telefonu). Přihlašování zůstává jen e-mailem a heslem.
--
-- Přihlášení (relace) eviduje Supabase Auth v tabulce auth.sessions; jedno přihlášení = jeden řádek,
-- odhlášení ho smaže (s ním i obnovovací tokeny). Funkce níže ho čtou a mažou jako vlastník databáze.
--
--   * my_sessions()             – moje přihlášená zařízení (current = toto zařízení)
--   * admin_sessions()          – přihlášená zařízení všech uživatelů (jen administrátor)
--   * admin_sign_out_user(uuid) – administrátor odhlásí uživatele ze všech zařízení (ne sebe)
--   * push_unsubscribe_all()    – před vlastním „Odhlásit ze všech zařízení“: push upozornění se přestanou
--                                 posílat na všechna moje zařízení (po přihlášení se zase přihlásí samo)
--   * session_status()          – 'ok' | 'revoked' (přihlášení bylo zrušeno) | 'blocked'; aplikace se ptá
--                                 při návratu do okna a jednou za minutu a po zrušení se odhlásí
--   * is_blocked()              – navíc pravda, když přihlášení (session_id v JWT) už neexistuje: zrušené
--                                 přihlášení tak hned ztratí přístup k datům, i když má přístupový token
--                                 ještě platný (Supabase ho jinak nechá dožít, až hodinu).
-- Bez session_id v tokenu (serverové funkce, plánovač, kontrola práv) nebo bez přístupu k auth.sessions
-- se nic nemění. Spustit ji lze opakovaně.
-- =============================================================================

-- ----------------------------------------------------------------- přihlášení z JWT

-- id přihlášení (relace) z přístupového tokenu, jinak null
create or replace function public._jwt_session() returns uuid
language sql stable set search_path = public as $$
    select case when s ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then s::uuid end
    from (select nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'session_id' as s) x
$$;

-- smí vlastník funkcí číst (a mazat) přihlášení v auth.sessions? (na Supabase ano; jinde tabulka chybí)
create or replace function public._sessions_ready(p_delete boolean default false) returns boolean
language plpgsql stable set search_path = public as $$
begin
    return to_regclass('auth.sessions') is not null
       and has_table_privilege('auth.sessions', 'select')
       and (not p_delete or has_table_privilege('auth.sessions', 'delete'));
end $$;

-- Bylo přihlášení, se kterým uživatel volá, zrušené (odhlášení ze všech zařízení)?
create or replace function public.session_revoked() returns boolean
language plpgsql stable security definer set search_path = public as $$
declare
    sid uuid := public._jwt_session();
begin
    if sid is null or auth.uid() is null or not public._sessions_ready() then return false; end if;
    return not exists (select 1 from auth.sessions s where s.id = sid);
end $$;

-- zablokovaný uživatel NEBO zrušené přihlášení nemá žádná práva (budget_access, is_admin, upozornění …)
create or replace function public.is_blocked() returns boolean
language sql stable security definer set search_path = public as $$
    select coalesce((select blocked_at is not null from public.app_users where user_id = auth.uid()), false)
        or public.session_revoked()
$$;

create or replace function public.session_status() returns text
language plpgsql stable security definer set search_path = public as $$
begin
    if auth.uid() is null then return 'revoked'; end if;
    if public.session_revoked() then return 'revoked'; end if;
    if coalesce((select blocked_at is not null from public.app_users where user_id = auth.uid()), false) then return 'blocked'; end if;
    return 'ok';
end $$;

-- ----------------------------------------------------------------- seznam přihlášení

-- moje přihlášená zařízení, nejdřív to naposledy aktivní
create or replace function public.my_sessions()
returns table (id uuid, created_at timestamptz, last_active timestamptz, user_agent text, current boolean)
language plpgsql stable security definer set search_path = public as $$
begin
    if auth.uid() is null or public.is_blocked() then
        raise exception 'Nejste přihlášen.' using errcode = '42501';
    end if;
    if not public._sessions_ready() then return; end if;
    return query
    select s.id, s.created_at,
           greatest(s.created_at, s.updated_at, s.refreshed_at at time zone 'UTC') as last_active,
           coalesce(s.user_agent, '')::text, s.id is not distinct from public._jwt_session()
    from auth.sessions s
    where s.user_id = auth.uid() and (s.not_after is null or s.not_after > now())
    order by 3 desc, s.created_at desc;
end $$;

-- přihlášená zařízení všech uživatelů (administrace)
create or replace function public.admin_sessions()
returns table (user_id uuid, id uuid, created_at timestamptz, last_active timestamptz, user_agent text)
language plpgsql stable security definer set search_path = public as $$
begin
    if not public.is_admin() then
        raise exception 'Přihlášení uživatelů vidí jen administrátor.' using errcode = '42501';
    end if;
    if not public._sessions_ready() then return; end if;
    return query
    select s.user_id, s.id, s.created_at,
           greatest(s.created_at, s.updated_at, s.refreshed_at at time zone 'UTC') as last_active,
           coalesce(s.user_agent, '')::text
    from auth.sessions s
    where s.not_after is null or s.not_after > now()
    order by 4 desc, s.created_at desc;
end $$;

-- ----------------------------------------------------------------- odhlášení všude

-- Administrátor odhlásí uživatele ze všech zařízení (s přihlášením zmizí i obnovovací tokeny,
-- databáze mu hned přestane dávat data). Push upozornění se na jeho zařízení přestanou posílat.
-- Vrací počet zrušených přihlášení.
create or replace function public.admin_sign_out_user(p_user uuid) returns integer
language plpgsql volatile security definer set search_path = public as $$
declare
    n integer;
begin
    if not public.is_admin() then
        raise exception 'Odhlásit jiného uživatele smí jen administrátor.' using errcode = '42501';
    end if;
    if p_user is null or not exists (select 1 from public.app_users where user_id = p_user) then
        raise exception 'Uživatel nenalezen.' using errcode = 'RB400';
    end if;
    if p_user = auth.uid() then
        raise exception 'Sebe odhlásíte ze všech zařízení v Nastavení → Účet.' using errcode = 'RB400';
    end if;
    if not public._sessions_ready(true) then
        raise exception 'Databáze nedovoluje rušit přihlášení (chybí přístup k auth.sessions).' using errcode = 'RB400';
    end if;
    delete from public.push_subscriptions where user_id = p_user;
    delete from auth.sessions where user_id = p_user;
    get diagnostics n = row_count;
    return n;
end $$;

-- Před vlastním odhlášením ze všech zařízení (samotné přihlášení zruší Supabase Auth, scope global).
create or replace function public.push_unsubscribe_all() returns void
language plpgsql volatile security definer set search_path = public as $$
begin
    if auth.uid() is null then return; end if;
    delete from public.push_subscriptions where user_id = auth.uid();
end $$;

revoke execute on function public._jwt_session(), public._sessions_ready(boolean), public.session_revoked(),
    public.session_status(), public.my_sessions(), public.admin_sessions(), public.admin_sign_out_user(uuid),
    public.push_unsubscribe_all() from public, anon;
grant execute on function public._jwt_session(), public._sessions_ready(boolean), public.session_revoked(),
    public.session_status(), public.my_sessions(), public.admin_sessions(), public.admin_sign_out_user(uuid),
    public.push_unsubscribe_all() to authenticated;
-- nepřihlášený (token po zrušeném přihlášení už neobnoví) dostane 'revoked'
grant execute on function public.session_status() to anon;
