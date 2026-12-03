-- Rozpočet ČSMP – migrace 007: práva přihlášených uživatelů k tabulkám
--
-- Spusťte jednou v Supabase → SQL Editor (po 006_sirka_sloupcu.sql).
-- Novější projekty Supabase už tabulkám ve schématu public nedávají práva rolím anon/authenticated
-- automaticky. Bez nich přihlášení končí hláškou „Nemáte oprávnění k této operaci.“
-- (permission denied for table …). Tady se práva přidělí výslovně, a to JEN přihlášeným
-- uživatelům (authenticated); co kdo smí vidět a měnit dál hlídají pravidla RLS na každé tabulce.
-- Na starších projektech, kde práva už jsou, migrace nic nezmění. Spustit ji lze opakovaně.

grant usage on schema public to authenticated;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant usage, select on all sequences in schema public to authenticated;

-- tabulky a sekvence z budoucích migrací dostanou stejná práva
alter default privileges in schema public grant select, insert, update, delete on tables to authenticated;
alter default privileges in schema public grant usage, select on sequences to authenticated;

-- nepřihlášení (anon) dál nemají k datům žádný přístup
revoke all on all tables in schema public from anon;
