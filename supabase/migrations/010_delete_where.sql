-- Rozpočet ČSMP – migrace 010: založení roku kopií a duplikace rozpočtu na Supabase
--
-- Spusťte jednou v Supabase → SQL Editor (po 009_podrobna_prava.sql). Spustit ji lze i opakovaně.
--
-- Supabase u požadavků z aplikace odmítá DELETE bez podmínky WHERE (rozšíření pg_safeupdate),
-- takže „Nový rok“ s kopírováním (create_year) a duplikace rozpočtu (duplicate_budget) končily
-- chybou „DELETE requires a WHERE clause“. Funkce vyprazdňovaly své pomocné dočasné tabulky
-- příkazem „delete from _…_map;“. Tady se v obou funkcích doplní „where true“; jinak se nemění
-- nic (stejné tělo, stejná práva).

do $$
declare
    f record;
    v_new text;
begin
    for f in
        select p.oid, pg_get_functiondef(p.oid) as def from pg_proc p
        where p.pronamespace = 'public'::regnamespace and p.proname in ('create_year', 'duplicate_budget')
    loop
        v_new := regexp_replace(f.def, 'delete from (_[a-z_]+_map)\s*;', 'delete from \1 where true;', 'g');
        if v_new <> f.def then execute v_new; end if;
    end loop;
end $$;

-- kontrola: v žádné funkci schématu public nezůstal DELETE pomocné tabulky bez WHERE
do $$ begin
    if exists (select 1 from pg_proc p where p.pronamespace = 'public'::regnamespace and p.prokind = 'f'
               and pg_get_functiondef(p.oid) ~ 'delete from _[a-z_]+_map\s*;') then
        raise exception 'Migrace 010 nedoplnila WHERE do všech funkcí.';
    end if;
end $$;
