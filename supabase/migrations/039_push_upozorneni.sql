-- =============================================================================
-- Rozpočet ČSMP – migrace 039: push oznámení v telefonu a počítači
--
-- Spouští se automaticky po sloučení do main (workflow Migrace databáze).
--
-- * push_subscriptions – zařízení, na která chce uživatel dostávat push (Nastavení → Upozornění →
--   Zapnout na tomto zařízení). Každé zařízení (prohlížeč) má vlastní adresu odběru od svého výrobce
--   (Google, Apple, Mozilla, Microsoft). Uživatel vidí a mění jen svá zařízení.
-- * Klíče VAPID (podpis push zpráv) si při prvním běhu vytvoří serverová funkce notify-send sama
--   a uloží je do notify_config; veřejný klíč dostane aplikace přes push_public_key().
-- * notify_tick zavolá funkci i tehdy, když klíče ještě nejsou (aby vznikly).
-- * Upozornění na změnu rolí a oprávnění uživatel nechce (2026-12-09): triggery se odeberou,
--   nové události typu 'rights' nevznikají a z nastavení všech uživatelů se volba smaže.
-- =============================================================================

alter table public.notify_config add column if not exists vapid_public text not null default '';
alter table public.notify_config add column if not exists vapid_private text not null default ''; -- JWK (JSON)

create table if not exists public.push_subscriptions (
    endpoint   text primary key check (endpoint ~ '^https://' and length(endpoint) <= 1000),
    user_id    uuid not null references public.app_users (user_id) on delete cascade,
    p256dh     text not null check (length(p256dh) between 40 and 200),
    auth       text not null check (length(auth) between 10 and 100),
    device     text not null default '' check (length(device) <= 200),
    created_at timestamptz not null default now(),
    last_ok_at timestamptz
);
create index if not exists push_subscriptions_user_idx on public.push_subscriptions (user_id);
alter table public.push_subscriptions enable row level security;
revoke all on public.push_subscriptions from anon, authenticated;

-- ----------------------------------------------------------------- bez upozornění na role a oprávnění

drop trigger if exists user_roles_notify on public.user_roles;
drop trigger if exists role_permissions_notify on public.role_permissions;
drop trigger if exists role_chapter_rights_notify on public.role_chapter_rights;
drop trigger if exists roles_notify on public.roles;
drop function if exists public.tg_notify_user_roles();
drop function if exists public.tg_notify_role_permissions();
drop function if exists public.tg_notify_chapter_rights();
drop function if exists public.tg_notify_roles();
update public.app_users set notify = notify #- '{events,rights}' where notify -> 'events' ? 'rights';
delete from public.notify_events where type = 'rights';

-- ----------------------------------------------------------------- pro aplikaci

create or replace function public.push_public_key() returns text
language sql stable security definer set search_path = public as $$
    select nullif(vapid_public, '') from notify_config where id and auth.uid() is not null
$$;

-- Přihlásí zařízení k odběru (stejná adresa = stejné zařízení, převezme ho přihlášený uživatel).
create or replace function public.push_subscribe(p_endpoint text, p_p256dh text, p_auth text, p_device text default '')
returns void
language plpgsql security definer set search_path = public as $$
begin
    if auth.uid() is null or public.is_blocked() then
        raise exception 'Nepřihlášený uživatel' using errcode = '42501';
    end if;
    insert into push_subscriptions (endpoint, user_id, p256dh, auth, device)
    values (p_endpoint, auth.uid(), p_p256dh, p_auth, left(coalesce(p_device, ''), 200))
    on conflict (endpoint) do update
        set user_id = excluded.user_id, p256dh = excluded.p256dh, auth = excluded.auth, device = excluded.device;
end $$;

create or replace function public.push_unsubscribe(p_endpoint text) returns void
language sql security definer set search_path = public as $$
    delete from push_subscriptions where endpoint = p_endpoint and user_id = auth.uid()
$$;

-- Kolik zařízení má přihlášený uživatel a zda je mezi nimi toto.
create or replace function public.push_status(p_endpoint text default null)
returns table (devices int, this_device boolean)
language sql stable security definer set search_path = public as $$
    select count(*)::int, coalesce(bool_or(endpoint = p_endpoint), false)
    from push_subscriptions where user_id = auth.uid()
$$;

-- ----------------------------------------------------------------- pro serverovou funkci (service_role)

create or replace function public.push_targets(p_user uuid)
returns table (endpoint text, p256dh text, auth text)
language sql stable security definer set search_path = public as $$
    select s.endpoint, s.p256dh, s.auth from push_subscriptions s where s.user_id = p_user
$$;

-- Výsledek doručení na zařízení: p_gone = adresa odběru už neplatí (zařízení odhlášeno) → smazat.
create or replace function public.push_result(p_endpoint text, p_gone boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
    if p_gone then
        delete from push_subscriptions where endpoint = p_endpoint;
    else
        update push_subscriptions set last_ok_at = now() where endpoint = p_endpoint;
    end if;
end $$;

create or replace function public.notify_vapid() returns table (vapid_public text, vapid_private text)
language sql stable security definer set search_path = public as $$
    select c.vapid_public, c.vapid_private from notify_config c where c.id
$$;

-- Klíče se uloží jen jednou (nové klíče by zneplatnily všechna přihlášená zařízení).
create or replace function public.notify_set_vapid(p_public text, p_private text) returns boolean
language plpgsql security definer set search_path = public as $$
begin
    update notify_config set vapid_public = p_public, vapid_private = p_private where id and vapid_public = '';
    return found;
end $$;

-- ----------------------------------------------------------------- každou minutu (doplněno o klíče VAPID)

create or replace function public.notify_tick() returns void
language plpgsql security definer set search_path = public as $$
declare
    c public.notify_config;
begin
    perform notify_build();
    select * into c from notify_config where id;
    if c.endpoint = '' then return; end if;
    if c.vapid_public <> '' and not exists (
        select 1 from notify_outbox
         where sent_at is null and attempts < 5
           and (claimed_at is null or claimed_at < now() - interval '5 minutes')) then
        return;
    end if;
    execute 'select net.http_post(url := $1, body := ''{}''::jsonb, headers := $2, timeout_milliseconds := 30000)'
        using c.endpoint, jsonb_build_object('Content-Type', 'application/json', 'x-notify-secret', c.secret);
end $$;

-- push se nepřipravuje pro uživatele bez zařízení (zprávy by jen čekaly)
create or replace function public.tg_push_no_device() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    if new.channel = 'push' and not exists (select 1 from push_subscriptions where user_id = new.user_id) then
        return null;
    end if;
    return new;
end $$;
drop trigger if exists notify_outbox_push_device on public.notify_outbox;
create trigger notify_outbox_push_device before insert on public.notify_outbox
    for each row execute function public.tg_push_no_device();

revoke execute on function public.push_targets(uuid), public.push_result(text, boolean), public.notify_vapid(),
    public.notify_set_vapid(text, text), public.notify_tick(), public.tg_push_no_device()
    from public, anon, authenticated;
revoke execute on function public.push_public_key(), public.push_subscribe(text, text, text, text),
    public.push_unsubscribe(text), public.push_status(text) from public, anon;
grant execute on function public.push_public_key(), public.push_subscribe(text, text, text, text),
    public.push_unsubscribe(text), public.push_status(text) to authenticated;
do $$ begin
    if exists (select 1 from pg_roles where rolname = 'service_role') then
        grant execute on function public.push_targets(uuid), public.push_result(text, boolean), public.notify_vapid(),
            public.notify_set_vapid(text, text) to service_role;
    end if;
end $$;
