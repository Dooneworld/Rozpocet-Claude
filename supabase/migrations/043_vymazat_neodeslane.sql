-- =============================================================================
-- Rozpočet ČSMP – migrace 043: „Vymazat chyby“ zahodí i neodeslané zprávy
--
-- Spouští se automaticky po sloučení do main (workflow Migrace databáze).
--
-- Uživatel (2026-12-11): se smazáním chyb smazat i neodeslané.
--
-- notify_clear_errors() kromě skrytí chyb zahodí zprávy, které se nepodařilo odeslat: vyřazené po
-- 5 pokusech i ty, které kvůli chybě čekají na další pokus. Zprávy bez chyby (běžně čekající ve frontě)
-- zůstávají. Zahozená zpráva dostane sent_at a last_error „zahozeno: …“, takže se nepočítá mezi
-- odeslané ani do denního limitu a později ji smaže úklid (60 dnů).
-- =============================================================================

drop function if exists public.notify_clear_errors();
create function public.notify_clear_errors() returns int
language plpgsql security definer set search_path = public as $$
declare
    n int;
begin
    if not public.is_admin() then
        raise exception 'Jen administrátor.' using errcode = '42501';
    end if;
    update notify_outbox
       set sent_at = now(), claimed_at = null, attempts = greatest(attempts, 5),
           last_error = left('zahozeno: ' || last_error, 500)
     where sent_at is null and last_error is not null;
    get diagnostics n = row_count;
    update notify_config set errors_cleared_at = now() where id;
    return n;
end $$;

revoke execute on function public.notify_clear_errors() from public, anon;
grant execute on function public.notify_clear_errors() to authenticated;
