-- =============================================================================
-- Rozpočet ČSMP – migrace 042: stav odesílání – počty odeslaných e-mailů a vymazání chyb
--
-- Spouští se automaticky po sloučení do main (workflow Migrace databáze).
--
-- Uživatel (2026-12-11): do „Stavu odesílání“ počítadlo odeslaných e-mailů za měsíc a tlačítko
-- na vymazání posledních chyb.
--
-- * notify_status() navíc vrací sent_today (den v UTC – podle něj Brevo počítá limit 300 e-mailů
--   denně) a sent_month (kalendářní měsíc). Počítají se jen upozornění z aplikace, ne e-maily
--   s obnovou hesla (ty posílá Supabase přes SMTP Brevo).
-- * notify_clear_errors() – administrátor skryje dosavadní chyby (notify_config.errors_cleared_at);
--   zprávy ve frontě zůstávají beze změny, nové chyby se ukážou znovu.
-- * notify_outbox.error_at – kdy nastala poslední chyba zprávy (zapisuje notify_done).
--   Fronta notify_outbox se nezakládá znovu, staré záznamy mají error_at prázdné.
-- * Starý záznam zpráv (odeslané a vyřazené starší 60 dnů) se maže, aby fronta nerostla
--   (měsíční počítadlo potřebuje jen aktuální měsíc).
-- =============================================================================

alter table public.notify_outbox add column if not exists error_at timestamptz;
alter table public.notify_config add column if not exists errors_cleared_at timestamptz;

create or replace function public.notify_done(p_id bigint, p_error text default null, p_retry boolean default true)
returns void
language plpgsql security definer set search_path = public as $$
begin
    if p_error is not null and p_retry and p_error ~ '^HTTP (401|403)\M' then
        -- chyba nastavení: pokus se nepočítá, další za 5 minut (claimed_at zůstává)
        update notify_outbox
           set last_error = left(p_error, 500),
               error_at = now(),
               claimed_at = now(),
               attempts = greatest(attempts - 1, 0)
         where id = p_id;
        return;
    end if;
    update notify_outbox
       set sent_at = case when p_error is null or not p_retry then now() end,
           last_error = left(p_error, 500),
           error_at = case when p_error is null then error_at else now() end,
           claimed_at = null,
           attempts = case when p_error is not null and not p_retry then 5 else attempts end
     where id = p_id;
    -- úklid: odeslané a vyřazené zprávy starší 60 dnů
    delete from notify_outbox
     where created_at < now() - interval '60 days' and (sent_at is not null or attempts >= 5);
end $$;

revoke execute on function public.notify_done(bigint, text, boolean) from public, anon, authenticated;
do $$ begin
    if exists (select 1 from pg_roles where rolname = 'service_role') then
        grant execute on function public.notify_done(bigint, text, boolean) to service_role;
    end if;
end $$;

-- ----------------------------------------------------------------- stav pro administrátora

create or replace function public.notify_status() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
    v jsonb;
    v_http jsonb := null;
begin
    if not public.is_admin() then
        raise exception 'Jen administrátor.' using errcode = '42501';
    end if;
    select jsonb_build_object(
        'registered', coalesce((select endpoint <> '' from notify_config where id), false),
        'pending_email', (select count(*) from notify_outbox where channel = 'email' and sent_at is null and attempts < 5),
        'pending_push', (select count(*) from notify_outbox where channel = 'push' and sent_at is null and attempts < 5),
        'failed', (select count(*) from notify_outbox where sent_at is null and attempts >= 5
                     and created_at > now() - interval '3 days'),
        'last_email', (select max(sent_at) from notify_outbox where channel = 'email' and last_error is null),
        -- odeslané e-maily: den v UTC (podle něj počítá denní limit Brevo), měsíc kalendářní v českém čase
        'sent_today', (select count(*) from notify_outbox where channel = 'email' and last_error is null
                         and sent_at >= date_trunc('day', now() at time zone 'UTC') at time zone 'UTC'),
        'sent_month', (select count(*) from notify_outbox where channel = 'email' and last_error is null
                         and sent_at >= date_trunc('month', now() at time zone 'Europe/Prague') at time zone 'Europe/Prague'),
        'last_push', (select max(sent_at) from notify_outbox where channel = 'push' and last_error is null),
        'errors', coalesce((select jsonb_agg(e order by e.at desc) from (
            select o.channel, coalesce(o.error_at, o.claimed_at, o.sent_at, o.created_at) as at, o.last_error as error,
                   o.attempts, o.sent_at is not null or o.attempts >= 5 as final
              from notify_outbox o
             where o.last_error is not null and o.last_error not like 'neodesláno:%'
               and o.created_at > now() - interval '3 days'
               and coalesce(o.error_at, o.created_at) > coalesce((select c.errors_cleared_at from notify_config c where c.id), '-infinity')
             order by o.id desc limit 5) e), '[]'::jsonb)
    ) into v;
    -- poslední odpověď serverové funkce (pg_net si odpovědi drží jen pár hodin)
    if to_regclass('net._http_response') is not null then
        begin
            execute $q$
                select jsonb_build_object('at', r.created, 'status', r.status_code,
                                          'body', left(r.content::text, 300), 'error', r.error_msg)
                  from net._http_response r order by r.id desc limit 1 $q$ into v_http;
        exception when others then
            v_http := null;
        end;
    end if;
    return v || jsonb_build_object('http', v_http);
end $$;

-- Vymazat poslední chyby ze Stavu odesílání (zprávy samotné zůstávají).
create or replace function public.notify_clear_errors() returns void
language plpgsql security definer set search_path = public as $$
begin
    if not public.is_admin() then
        raise exception 'Jen administrátor.' using errcode = '42501';
    end if;
    update notify_config set errors_cleared_at = now() where id;
end $$;

revoke execute on function public.notify_status(), public.notify_clear_errors() from public, anon;
grant execute on function public.notify_status(), public.notify_clear_errors() to authenticated;
