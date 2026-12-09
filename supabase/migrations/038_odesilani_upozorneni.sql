-- =============================================================================
-- Rozpočet ČSMP – migrace 038: odesílání upozornění (e-mail; push v další migraci) a obnova hesla
--
-- Spouští se automaticky po sloučení do main (workflow Migrace databáze).
--
-- Jak to běží:
--   1) pg_cron každou minutu spustí notify_tick(): připraví zprávy (notify_build z migrace 037)
--      a čekají-li nějaké, zavolá přes pg_net serverovou funkci notify-send (Edge Function).
--   2) notify-send si zprávy vyzvedne (notify_take), odešle je (e-mail přes Brevo, případně jinou službu)
--      a výsledek zapíše (notify_done). Denní limit e-mailové služby hlídá notify_take: co se nevejde,
--      počká ve frontě na další den. Zprávy starší 3 dnů se už neposílají (např. když odesílání dlouho
--      nebylo nastavené).
--   3) Adresu funkce notify-send zapíše aplikace sama po přihlášení administrátora (notify_register),
--      tajný klíč pro volání funkce vygeneruje tato migrace – nikdo nic nekopíruje.
--
-- pg_cron a pg_net jsou na Supabase k dispozici zdarma; kde chybí (lokální testy), naplánování se přeskočí.
--
-- Obnova hesla e-mailem: app_settings.password_reset (Administrace → Nastavení) zapne na přihlašovací
-- stránce odkaz „Zapomenuté heslo?“. Zapněte až po nastavení SMTP v Supabase (docs/NASAZENI.md, krok 5c).
-- =============================================================================

-- ----------------------------------------------------------------- nastavení odesílání

create table if not exists public.notify_config (
    id       boolean primary key default true check (id),
    endpoint text not null default '',     -- https://<projekt>.supabase.co/functions/v1/notify-send
    secret   text not null default replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '')
);
insert into public.notify_config (id) values (true) on conflict (id) do nothing;
alter table public.notify_config enable row level security;
revoke all on public.notify_config from anon, authenticated;

alter table public.notify_outbox add column if not exists claimed_at timestamptz;

alter table public.app_settings add column if not exists password_reset boolean not null default false;

-- Přihlašovací stránka: navíc, zda je zapnutá obnova hesla e-mailem.
drop function if exists public.login_settings();
create function public.login_settings()
returns table (org_name text, admin_contact text, password_reset boolean)
language sql stable security definer set search_path = public as $$
    select s.org_name, s.admin_contact, s.password_reset from app_settings s where s.id
$$;
revoke execute on function public.login_settings() from public;
grant execute on function public.login_settings() to anon, authenticated;

-- Adresu serverové funkce zapíše aplikace administrátora (zná adresu projektu z js/config.js).
create or replace function public.notify_register(p_endpoint text) returns void
language plpgsql security definer set search_path = public as $$
begin
    if not public.is_admin() then
        raise exception 'Jen administrátor.' using errcode = '42501';
    end if;
    if p_endpoint !~ '^https://[A-Za-z0-9.-]+(:[0-9]+)?/functions/v1/notify-send$' then
        raise exception 'Neplatná adresa funkce.' using errcode = '22023';
    end if;
    update notify_config set endpoint = p_endpoint where id and endpoint is distinct from p_endpoint;
end $$;

-- Zkušební upozornění (Nastavení → Upozornění → Poslat zkušební): nejvýš jednou za minutu.
create or replace function public.notify_test(p_channel text default 'email') returns void
language plpgsql security definer set search_path = public as $$
begin
    if auth.uid() is null or public.is_blocked() then
        raise exception 'Nepřihlášený uživatel' using errcode = '42501';
    end if;
    if p_channel not in ('email', 'push') then
        raise exception 'Neznámý kanál' using errcode = '22023';
    end if;
    if exists (select 1 from notify_outbox where user_id = auth.uid() and channel = p_channel
               and payload ->> 'test' = 'true' and created_at > now() - interval '1 minute') then
        raise exception 'Zkušební upozornění už je na cestě, zkuste to znovu za minutu.' using errcode = 'RB400';
    end if;
    insert into notify_outbox (user_id, channel, payload)
    values (auth.uid(), p_channel, jsonb_build_object('test', true, 'entries',
            jsonb_build_array(jsonb_build_object('t', 'test', 'at', now(), 'actor', ''))));
end $$;

-- ----------------------------------------------------------------- každou minutu

create or replace function public.notify_tick() returns void
language plpgsql security definer set search_path = public as $$
declare
    c public.notify_config;
begin
    perform notify_build();
    select * into c from notify_config where id;
    if c.endpoint = '' then return; end if;
    if not exists (select 1 from notify_outbox
                   where sent_at is null and attempts < 5
                     and (claimed_at is null or claimed_at < now() - interval '5 minutes')) then
        return;
    end if;
    -- pg_net (asynchronně, odpověď se nečeká); dynamicky, aby šla migrace spustit i bez rozšíření
    execute 'select net.http_post(url := $1, body := ''{}''::jsonb, headers := $2, timeout_milliseconds := 30000)'
        using c.endpoint, jsonb_build_object('Content-Type', 'application/json', 'x-notify-secret', c.secret);
end $$;

-- ----------------------------------------------------------------- pro serverovou funkci (service_role)

create or replace function public.notify_auth(p_secret text) returns boolean
language sql stable security definer set search_path = public as $$
    select coalesce(p_secret, '') <> '' and exists (select 1 from notify_config where id and secret = p_secret)
$$;

-- Vyzvedne zprávy k odeslání (nejvýš p_max, u e-mailu i podle denního limitu) a označí je jako rozpracované.
-- Den limitu = kalendářní den v UTC (podle něj počítá limit i Brevo).
create or replace function public.notify_take(p_channel text, p_max int default 50, p_daily_limit int default 0)
returns table (id bigint, user_id uuid, email text, display_name text, digest boolean, payload jsonb,
               org_name text, created_at timestamptz)
language plpgsql security definer set search_path = public as $$
#variable_conflict use_column
declare
    v_left int := greatest(coalesce(p_max, 50), 0);
    v_sent int;
begin
    -- staré neodeslané zprávy se zahodí (odesílání dlouho nefungovalo)
    update notify_outbox o set sent_at = now(), last_error = 'neodesláno: starší než 3 dny'
     where o.sent_at is null and o.created_at < now() - interval '3 days';
    if p_daily_limit > 0 then
        select count(*) into v_sent from notify_outbox o
         where o.channel = p_channel and o.sent_at >= date_trunc('day', now() at time zone 'UTC') at time zone 'UTC'
           and o.last_error is null;
        v_left := least(v_left, greatest(p_daily_limit - v_sent, 0));
    end if;
    if v_left = 0 then return; end if;
    return query
    with picked as (
        select o.id from notify_outbox o
         where o.channel = p_channel and o.sent_at is null and o.attempts < 5
           and (o.claimed_at is null or o.claimed_at < now() - interval '5 minutes')
         order by o.id
         limit v_left
         for update skip locked
    ), upd as (
        update notify_outbox o set claimed_at = now(), attempts = o.attempts + 1
          from picked where o.id = picked.id
        returning o.*
    )
    select u.id, u.user_id, a.email, coalesce(nullif(btrim(a.display_name), ''), a.email), u.digest, u.payload,
           (select s.org_name from app_settings s where s.id), u.created_at
      from upd u join app_users a on a.user_id = u.user_id
     order by u.id;
end $$;

-- Výsledek odeslání: p_error = null → odesláno; jinak se zkusí znovu (nejvýš 5 pokusů).
-- p_retry = false: zpráva se už nezkouší (např. neplatná adresa).
create or replace function public.notify_done(p_id bigint, p_error text default null, p_retry boolean default true)
returns void
language sql security definer set search_path = public as $$
    update notify_outbox
       set sent_at = case when p_error is null or not p_retry then now() end,
           last_error = left(p_error, 500),
           claimed_at = null,
           attempts = case when p_error is not null and not p_retry then 5 else attempts end
     where id = p_id
$$;

revoke execute on function public.notify_tick(), public.notify_auth(text), public.notify_take(text, int, int),
    public.notify_done(bigint, text, boolean) from public, anon, authenticated;
revoke execute on function public.notify_register(text), public.notify_test(text) from public, anon;
grant execute on function public.notify_register(text), public.notify_test(text) to authenticated;
do $$ begin
    if exists (select 1 from pg_roles where rolname = 'service_role') then
        grant execute on function public.notify_auth(text), public.notify_take(text, int, int),
            public.notify_done(bigint, text, boolean) to service_role;
    end if;
end $$;

-- ----------------------------------------------------------------- naplánování (pg_cron + pg_net)

do $$ begin
    if exists (select 1 from pg_available_extensions where name = 'pg_cron')
       and exists (select 1 from pg_available_extensions where name = 'pg_net') then
        create extension if not exists pg_net with schema extensions;
        create extension if not exists pg_cron;
        perform cron.schedule('rozpocet-upozorneni', '* * * * *', 'select public.notify_tick()');
    else
        raise notice 'pg_cron nebo pg_net není k dispozici – upozornění se nebudou odesílat automaticky.';
    end if;
end $$;
