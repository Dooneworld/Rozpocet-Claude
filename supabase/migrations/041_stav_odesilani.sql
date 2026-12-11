-- =============================================================================
-- Rozpočet ČSMP – migrace 041: stav odesílání upozornění pro administrátora
--
-- Spouští se automaticky po sloučení do main (workflow Migrace databáze).
--
-- Uživatel (2026-12-11): e-maily nechodily a nebylo vidět proč (Brevo blokovalo neznámé IP adresy).
--
-- * notify_status() – administrátor v ☰ → Nastavení → Notifikace vidí, zda je serverová funkce
--   zaregistrovaná, kolik zpráv čeká, kdy naposledy odešel e-mail, poslední chyby (odpověď e-mailové
--   služby) a poslední odpověď funkce notify-send (pg_net).
-- * notify_retry() – administrátor pošle znovu zprávy, které se nepodařilo odeslat (po opravě nastavení).
-- * Chyby nastavení služby (HTTP 401/403 – špatný klíč, blokovaná IP, neověřený odesílatel) už zprávu
--   nevyřadí po 5 pokusech: zpráva počká a zkusí se znovu za 5 minut (nejvýš 3 dny jako dosud).
--   Řeší to databáze podle textu chyby, serverovou funkci notify-send není nutné znovu nasazovat.
-- =============================================================================

create or replace function public.notify_done(p_id bigint, p_error text default null, p_retry boolean default true)
returns void
language plpgsql security definer set search_path = public as $$
begin
    if p_error is not null and p_retry and p_error ~ '^HTTP (401|403)\M' then
        -- chyba nastavení: pokus se nepočítá, další za 5 minut (claimed_at zůstává)
        update notify_outbox
           set last_error = left(p_error, 500),
               claimed_at = now(),
               attempts = greatest(attempts - 1, 0)
         where id = p_id;
        return;
    end if;
    update notify_outbox
       set sent_at = case when p_error is null or not p_retry then now() end,
           last_error = left(p_error, 500),
           claimed_at = null,
           attempts = case when p_error is not null and not p_retry then 5 else attempts end
     where id = p_id;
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
        'last_push', (select max(sent_at) from notify_outbox where channel = 'push' and last_error is null),
        'errors', coalesce((select jsonb_agg(e order by e.at desc) from (
            select o.channel, coalesce(o.claimed_at, o.sent_at, o.created_at) as at, o.last_error as error,
                   o.attempts, o.sent_at is not null or o.attempts >= 5 as final
              from notify_outbox o
             where o.last_error is not null and o.last_error not like 'neodesláno:%'
               and o.created_at > now() - interval '3 days'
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

-- Znovu poslat zprávy, které se nepodařilo odeslat (vyčerpané pokusy, ne starší 3 dnů).
create or replace function public.notify_retry() returns int
language plpgsql security definer set search_path = public as $$
declare
    n int;
begin
    if not public.is_admin() then
        raise exception 'Jen administrátor.' using errcode = '42501';
    end if;
    update notify_outbox
       set attempts = 0, claimed_at = null
     where sent_at is null and attempts >= 5 and created_at > now() - interval '3 days';
    get diagnostics n = row_count;
    return n;
end $$;

revoke execute on function public.notify_status(), public.notify_retry() from public, anon;
grant execute on function public.notify_status(), public.notify_retry() to authenticated;
