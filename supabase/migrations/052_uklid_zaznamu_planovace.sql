-- =============================================================================
-- Rozpočet ČSMP – migrace 052: mazání starých záznamů plánovače (pg_cron)
--
-- Spouští se automaticky po sloučení do test a do main (workflow Migrace databáze).
--
-- Kontrola upozornění (migrace 038) běží každou minutu a pg_cron si každý běh zapisuje do tabulky
-- cron.job_run_details – asi 1 440 řádků denně. Sám je nemaže, takže by časem zabraly místo
-- v databázi (bezplatný plán Supabase má 500 MB). Nově se jednou denně (ve 3:15 UTC) smažou
-- záznamy starší než 7 dní; hned při migraci se smažou i dosavadní staré záznamy.
-- Kde pg_cron není (lokální testy), migrace nic nedělá.
-- =============================================================================

do $$ begin
    if to_regclass('cron.job_run_details') is not null then
        perform cron.schedule('rozpocet-uklid-planovace', '15 3 * * *',
            $q$delete from cron.job_run_details where end_time < now() - interval '7 days'$q$);
        delete from cron.job_run_details where end_time < now() - interval '7 days';
    else
        raise notice 'pg_cron není k dispozici – úklid záznamů plánovače se nenaplánuje.';
    end if;
end $$;
