-- Minimální napodobení prostředí Supabase pro lokální test schématu v čistém PostgreSQL.
-- (Na skutečném Supabase tohle všechno už existuje – tento soubor tam NESPOUŠTĚJTE.)
do $$ begin
    if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
    if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin; end if;
end $$;
create schema auth;
create table auth.users (id uuid primary key default gen_random_uuid(), email text, last_sign_in_at timestamptz);
-- přihlášení (relace) Supabase Auth – sloupce jako v GoTrue (migrace 056 je čte a maže)
create table auth.sessions (
    id uuid primary key default gen_random_uuid(),
    user_id uuid not null references auth.users (id) on delete cascade,
    created_at timestamptz default now(), updated_at timestamptz default now(),
    factor_id uuid, aal text, not_after timestamptz, refreshed_at timestamp without time zone,
    user_agent text, ip inet, tag text
);
create function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
grant usage on schema auth to anon, authenticated;
grant execute on function auth.uid() to anon, authenticated;
grant usage on schema public to anon, authenticated;
-- Novější projekty Supabase NEDÁVAJÍ tabulkám v public práva anon/authenticated automaticky;
-- stub to napodobuje, práva přiděluje až migrace 007.
create publication supabase_realtime;

-- pomocná funkce testů: očekává chybu s daným SQLSTATE
create function public.expect_error(p_sql text, p_code text) returns void language plpgsql as $$
begin
    execute p_sql;
    raise exception 'Očekávána chyba % u: %', p_code, p_sql;
exception when others then
    if sqlstate <> p_code then
        raise exception 'Čekal jsem %, přišlo % (%) u: %', p_code, sqlstate, sqlerrm, p_sql;
    end if;
end $$;
grant execute on function public.expect_error(text, text) to anon, authenticated;
