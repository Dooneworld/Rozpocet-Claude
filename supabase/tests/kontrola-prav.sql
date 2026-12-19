-- =============================================================================
-- Kontrola oprávnění (RLS a triggery práv) – samostatná sada, která NIC NEUKLÁDÁ.
--
-- Spouští se:
--   * na testovací databázi Supabase (workflow .github/workflows/kontrola-prav.yml) po každém
--     sloučení do větve test a u PR do main – ověřuje skutečný stav databáze po všech migracích;
--   * lokálně v čistém PostgreSQL v rámci supabase/tests/run.sh (u každého PR).
--
-- Celý soubor běží v JEDNÉ transakci, která na konci skončí ROLLBACK: zkušební uživatelé, roky,
-- rozpočty, role i pomocné schéma kontrola_prav zmizí, v databázi nezůstane nic. Odeslání upozornění
-- (pg_net, fronta) se také vrátí, protože se zapisuje do tabulek ve stejné transakci.
--
-- Zkušební data: roky 2991–2993, kódy rozpočtů KP_*, role „__Kontrola práv …“, uživatelé
-- kontrola-prav-…@example.invalid. Kdyby v databázi už existovaly, kontrola skončí chybou
-- (radši nic, než zasáhnout do skutečných dat).
--
-- Při chybě psql vypíše, která kontrola selhala (text v assert / kontrola_prav.chyba), a skončí kódem 3.
-- =============================================================================
\set ON_ERROR_STOP on
\set QUIET on
\o /dev/null
begin;

-- ----------------------------------------------------------------- pomocné funkce (jen v transakci)
create schema kontrola_prav;
grant usage on schema kontrola_prav to authenticated, anon;

-- jmenované id zkušebních záznamů (aby je šlo použít i pod jiným uživatelem)
create table kontrola_prav.ids (nazev text primary key, id uuid not null);
create function kontrola_prav.id(p text) returns uuid
language sql stable security definer set search_path = kontrola_prav as $$
    select id from kontrola_prav.ids where nazev = p
$$;

-- přepnutí přihlášeného uživatele (Supabase čte request.jwt.claims, lokální napodobení claim.sub)
create function kontrola_prav.jako(p_user uuid) returns void language sql as $$
    select set_config('request.jwt.claim.sub', coalesce(p_user::text, ''), true),
           set_config('request.jwt.claims',
                      case when p_user is null then '' else json_build_object('sub', p_user, 'role', 'authenticated')::text end, true)
$$;

-- příkaz musí skončit chybou s daným SQLSTATE (null = jakoukoli chybou)
create function kontrola_prav.chyba(p_co text, p_sql text, p_code text) returns void language plpgsql as $$
begin
    begin
        execute p_sql;
    exception when others then
        if p_code is not null and sqlstate <> p_code then
            raise exception 'SELHALO: % – čekal jsem chybu %, přišla % (%)', p_co, p_code, sqlstate, sqlerrm;
        end if;
        return;
    end;
    raise exception 'SELHALO: % – příkaz měl být odmítnut, ale prošel: %', p_co, p_sql;
end $$;

-- zápis nesmí nic změnit: buď chyba, nebo 0 ovlivněných řádků (RLS řádek „nevidí“)
create function kontrola_prav.bez_ucinku(p_co text, p_sql text) returns void language plpgsql as $$
declare n bigint;
begin
    begin
        execute p_sql;
        get diagnostics n = row_count;
    exception when others then
        return;
    end;
    if n > 0 then
        raise exception 'SELHALO: % – zápis prošel (% řádků): %', p_co, n, p_sql;
    end if;
end $$;

-- počet viditelných řádků (odepřený přístup k tabulce = 0)
create function kontrola_prav.pocet(p_sql text) returns bigint language plpgsql as $$
declare n bigint;
begin
    execute 'select count(*) from (' || p_sql || ') x' into n;
    return n;
exception when insufficient_privilege then
    return 0;
end $$;

grant execute on all functions in schema kontrola_prav to authenticated, anon;
grant insert on kontrola_prav.ids to authenticated;

-- ----------------------------------------------------------------- příprava dat (vlastník databáze)
do $$
begin
    if exists (select 1 from public.years where year in (2991, 2992, 2993))
       or exists (select 1 from public.budgets where code like 'KP\_%')
       or exists (select 1 from auth.users where email like 'kontrola-prav-%@example.invalid')
       or exists (select 1 from public.roles where name like '\_\_Kontrola práv%') then
        raise exception 'Zkušební data kontroly práv už v databázi jsou (roky 2991/2992, kódy KP_*) – kontrola se nespustí.';
    end if;
end $$;

insert into kontrola_prav.ids (nazev, id) values
    ('admin',   'cb000000-0000-4000-8000-0000000000a1'),
    ('spravce', 'cb000000-0000-4000-8000-0000000000a2'),
    ('editor',  'cb000000-0000-4000-8000-0000000000a3'),
    ('ctenar',  'cb000000-0000-4000-8000-0000000000a4'),
    ('cizi',    'cb000000-0000-4000-8000-0000000000a5'),
    ('blok',    'cb000000-0000-4000-8000-0000000000a6');
insert into auth.users (id, email)
    select id, 'kontrola-prav-' || nazev || '@example.invalid' from kontrola_prav.ids;
update public.app_users set blocked_at = now() where user_id = kontrola_prav.id('blok');

insert into public.roles (name, is_admin, position) values
    ('__Kontrola práv admin', true, 900),
    ('__Kontrola práv správce', false, 901),
    ('__Kontrola práv úpravy', false, 902),
    ('__Kontrola práv čtení', false, 903);
insert into kontrola_prav.ids (nazev, id) select
    case name when '__Kontrola práv admin' then 'r_admin' when '__Kontrola práv správce' then 'r_spravce'
              when '__Kontrola práv úpravy' then 'r_editor' else 'r_ctenar' end, id
    from public.roles where name like '\_\_Kontrola práv%';
-- práva podle kódu rozpočtu (platí ve všech letech): KP_A má každý z rolí, KP_B nikdo (jen admin)
insert into public.role_permissions (role_id, budget_code, access) values
    (kontrola_prav.id('r_spravce'), 'KP_A', 'manage'),
    (kontrola_prav.id('r_editor'),  'KP_A', 'edit'),
    (kontrola_prav.id('r_ctenar'),  'KP_A', 'read');
insert into public.user_roles (user_id, role_id) values
    (kontrola_prav.id('admin'),   kontrola_prav.id('r_admin')),
    (kontrola_prav.id('spravce'), kontrola_prav.id('r_spravce')),
    (kontrola_prav.id('editor'),  kontrola_prav.id('r_editor')),
    (kontrola_prav.id('ctenar'),  kontrola_prav.id('r_ctenar')),
    (kontrola_prav.id('blok'),    kontrola_prav.id('r_ctenar'));

insert into public.years (year) values (2991), (2992), (2993);
insert into public.budgets (year, code, name) values
    (2991, 'KP_A', 'Kontrola práv A'), (2991, 'KP_B', 'Kontrola práv B'), (2992, 'KP_A', 'Kontrola práv A (uzavřený rok)');
insert into kontrola_prav.ids (nazev, id)
    select case when year = 2992 then 'b_uzavreny' when code = 'KP_A' then 'b_a' else 'b_b' end, id
    from public.budgets where year in (2991, 2992);

-- obsah rozpočtů zakládá zkušební administrátor přes funkce aplikace
set local role authenticated;
select kontrola_prav.jako(kontrola_prav.id('admin'));
do $$
declare
    b text;
    inc uuid; k1 uuid; k2 uuid; k3 uuid;
begin
    assert public.is_admin(), 'SELHALO: zkušební administrátor není administrátor';
    foreach b in array array['b_a', 'b_b', 'b_uzavreny'] loop
        inc := (public.add_chapter(kontrola_prav.id(b), 'income', null, 'Zdroje')).id;
        perform public.add_item(inc, null, 'Dotace', 1000000, 0, '', '{}');
        k1 := (public.add_chapter(kontrola_prav.id(b), 'expense', null, 'K1 jen částky')).id;
        k2 := (public.add_chapter(kontrola_prav.id(b), 'expense', null, 'K2 výchozí')).id;
        k3 := (public.add_chapter(kontrola_prav.id(b), 'expense', null, 'K3 zamčená')).id;
        insert into kontrola_prav.ids (nazev, id) values
            (b || '_inc', inc), (b || '_k1', k1), (b || '_k2', k2), (b || '_k3', k3),
            (b || '_zdroj', (select id from public.items where chapter_id = inc)),
            (b || '_i1', (public.add_item(k1, null, 'Položka K1', 1000, 0, '', '{}')).id),
            (b || '_i2', (public.add_item(k2, null, 'Položka K2', 1000, 0, '', '{}')).id),
            (b || '_i3', (public.add_item(k3, null, 'Položka K3', 1000, 0, '', '{}')).id),
            (b || '_i4', (public.add_item(k2, null, 'Zamčená položka', 1000, 0, '', '{}')).id);
    end loop;
    -- podrobná práva role úprav v K1 (rozpočet A): jen alokace, nic dalšího
    perform public.set_chapter_rights(kontrola_prav.id('r_editor'), kontrola_prav.id('b_a_k1'),
        true, false, false, false, false, '{}'::text[]);
    -- zámky: kapitola K3 a jedna položka v K2
    perform public.set_chapter_final(kontrola_prav.id('b_a_k3'), null, true);
    perform public.set_item_final(kontrola_prav.id('b_a_i4'), null, true);
end $$;
reset role;
-- uzavření roku 2992 (vlastník databáze)
update public.years set locked_at = now() where year = 2992;

-- ----------------------------------------------------------------- 1. nepřihlášený (anon)
set local role anon;
select kontrola_prav.jako(null);
do $$
declare t text;
begin
    foreach t in array array['budgets', 'chapters', 'items', 'chapter_columns', 'item_spending', 'role_permissions',
                             'user_roles', 'user_budget_access', 'role_chapter_rights', 'app_users', 'change_log'] loop
        assert kontrola_prav.pocet('select 1 from public.' || t) = 0, 'SELHALO: nepřihlášený vidí data v tabulce ' || t;
    end loop;
    perform kontrola_prav.bez_ucinku('nepřihlášený mění položky', 'update public.items set name = ''x''');
    perform kontrola_prav.chyba('nepřihlášený volá update_item',
        format('select public.update_item(%L, 1, %L, 1, 0, %L, %L)', kontrola_prav.id('b_a_i2'), 'x', '', '{}'), null);
end $$;
reset role;
\echo '✓ nepřihlášený nevidí nic a nic nezmění'

-- ----------------------------------------------------------------- 2. uživatel bez přístupu
set local role authenticated;
select kontrola_prav.jako(kontrola_prav.id('cizi'));
do $$
begin
    assert public.budget_access(kontrola_prav.id('b_a')) is null, 'SELHALO: cizí má přístup k rozpočtu A';
    assert kontrola_prav.pocet('select 1 from public.budgets where year in (2991, 2992)') = 0, 'SELHALO: cizí vidí rozpočet';
    assert kontrola_prav.pocet('select 1 from public.budgets') = 0, 'SELHALO: uživatel bez rolí vidí nějaký rozpočet';
    assert kontrola_prav.pocet('select 1 from public.chapters') = 0, 'SELHALO: cizí vidí kapitoly';
    assert kontrola_prav.pocet('select 1 from public.items') = 0, 'SELHALO: cizí vidí položky';
    assert kontrola_prav.pocet('select 1 from public.change_log') = 0, 'SELHALO: cizí vidí historii změn';
    assert kontrola_prav.pocet('select 1 from public.app_users where user_id <> auth.uid()') = 0, 'SELHALO: cizí vidí ostatní účty';
    assert kontrola_prav.pocet(format('select 1 from public.my_budget_access(%s)', 2991)) = 0, 'SELHALO: my_budget_access cizího';
    perform kontrola_prav.bez_ucinku('cizí mění položku', format('update public.items set name = %L where id = %L', 'x', kontrola_prav.id('b_a_i2')));
    perform kontrola_prav.bez_ucinku('cizí maže položku', format('delete from public.items where id = %L', kontrola_prav.id('b_a_i2')));
    perform kontrola_prav.bez_ucinku('cizí přejmenuje rozpočet', format('update public.budgets set name = %L where id = %L', 'x', kontrola_prav.id('b_a')));
    perform kontrola_prav.chyba('cizí volá update_item',
        format('select public.update_item(%L, 1, %L, 1, 0, %L, %L)', kontrola_prav.id('b_a_i2'), 'x', '', '{}'), null);
    perform kontrola_prav.chyba('cizí přidá položku',
        format('select public.add_item(%L, null, %L)', kontrola_prav.id('b_a_k2'), 'x'), null);
    perform kontrola_prav.chyba('cizí vloží položku přímo',
        format('insert into public.items (budget_id, chapter_id, name) values (%L, %L, %L)', kontrola_prav.id('b_a'), kontrola_prav.id('b_a_k2'), 'x'), null);
    -- nesmí si přidělit práva
    perform kontrola_prav.chyba('cizí si přidá roli administrátora',
        format('insert into public.user_roles (user_id, role_id) values (auth.uid(), %L)', kontrola_prav.id('r_admin')), '42501');
    perform kontrola_prav.chyba('cizí si přidá osobní přístup',
        $q$ insert into public.user_budget_access (user_id, budget_code, access) values (auth.uid(), 'KP_A', 'manage') $q$, '42501');
    perform kontrola_prav.chyba('cizí si přidá právo role',
        format('insert into public.role_permissions (role_id, budget_code, access) values (%L, %L, %L)', kontrola_prav.id('r_ctenar'), 'KP_B', 'read'), '42501');
    perform kontrola_prav.bez_ucinku('cizí změní roli na administrátorskou',
        format('update public.roles set is_admin = true where id = %L', kontrola_prav.id('r_ctenar')));
    perform kontrola_prav.chyba('cizí volá set_user_roles',
        format('select public.set_user_roles(auth.uid(), array[%L]::uuid[])', kontrola_prav.id('r_admin')), null);
end $$;
\echo '✓ uživatel bez přístupu nevidí cizí rozpočet a nepřidělí si práva'

-- zablokovaný účet s rolí čtení nevidí nic
select kontrola_prav.jako(kontrola_prav.id('blok'));
do $$
begin
    assert public.budget_access(kontrola_prav.id('b_a')) is null, 'SELHALO: zablokovaný má přístup';
    assert kontrola_prav.pocet('select 1 from public.budgets where year in (2991, 2992)') = 0, 'SELHALO: zablokovaný vidí rozpočet';
    assert kontrola_prav.pocet(format('select 1 from public.items where budget_id = %L', kontrola_prav.id('b_a'))) = 0,
        'SELHALO: zablokovaný vidí položky';
end $$;
\echo '✓ zablokovaný účet nevidí nic'

-- zrušené přihlášení (odhlášení ze všech zařízení, migrace 057): token čtenáře s neexistujícím session_id
-- nevidí nic, i když je ještě platný. Na Supabase tím zároveň ověří, že funkce smí číst auth.sessions.
select kontrola_prav.jako(kontrola_prav.id('ctenar'));
select set_config('request.jwt.claims', json_build_object('sub', kontrola_prav.id('ctenar'), 'role', 'authenticated',
                  'session_id', 'cb000000-0000-4000-8000-0000000005e1')::text, true);
do $$
begin
    if to_regprocedure('public.session_status()') is null then return; end if; -- před migrací 057
    assert public.session_status() = 'revoked', 'SELHALO: zrušené přihlášení se nepoznalo (chybí přístup k auth.sessions?)';
    assert public.budget_access(kontrola_prav.id('b_a')) is null, 'SELHALO: zrušené přihlášení má přístup';
    assert kontrola_prav.pocet('select 1 from public.budgets where year in (2991, 2992)') = 0, 'SELHALO: zrušené přihlášení vidí rozpočet';
    assert kontrola_prav.pocet(format('select 1 from public.items where budget_id = %L', kontrola_prav.id('b_a'))) = 0,
        'SELHALO: zrušené přihlášení vidí položky';
    perform kontrola_prav.chyba('zrušené přihlášení čte seznam zařízení', 'select * from public.my_sessions()', '42501');
end $$;
select kontrola_prav.jako(kontrola_prav.id('ctenar')); -- zpět bez session_id
\echo '✓ zrušené přihlášení (odhlášení všude) nevidí nic'

-- ----------------------------------------------------------------- 3. čtenář
select kontrola_prav.jako(kontrola_prav.id('ctenar'));
do $$
declare v int;
begin
    assert public.budget_access(kontrola_prav.id('b_a')) = 'read', 'SELHALO: čtenář nemá právo čtení A';
    assert kontrola_prav.pocet('select 1 from public.budgets where year in (2991, 2992)') = 2, 'SELHALO: čtenář má vidět A v obou letech';
    assert kontrola_prav.pocet(format('select 1 from public.budgets where id = %L', kontrola_prav.id('b_b'))) = 0, 'SELHALO: čtenář vidí rozpočet B';
    assert kontrola_prav.pocet(format('select 1 from public.items where budget_id = %L', kontrola_prav.id('b_b'))) = 0, 'SELHALO: čtenář vidí položky B';
    assert kontrola_prav.pocet(format('select 1 from public.items where budget_id = %L', kontrola_prav.id('b_a'))) = 5, 'SELHALO: čtenář nevidí položky A';
    -- funkce aplikace
    v := (select version from public.items where id = kontrola_prav.id('b_a_i2'));
    perform kontrola_prav.chyba('čtenář volá update_item',
        format('select public.update_item(%L, %s, %L, 1000, 0, %L, %L)', kontrola_prav.id('b_a_i2'), v, 'x', '', '{}'), '42501');
    perform kontrola_prav.chyba('čtenář přidá položku', format('select public.add_item(%L, null, %L)', kontrola_prav.id('b_a_k2'), 'x'), '42501');
    perform kontrola_prav.chyba('čtenář smaže položku', format('select public.delete_item(%L, %s)', kontrola_prav.id('b_a_i2'), v), '42501');
    perform kontrola_prav.chyba('čtenář přidá kapitolu',
        format('select public.add_chapter(%L, null, %L, %L)', kontrola_prav.id('b_a'), kontrola_prav.id('b_a_k2'), 'x'), '42501');
    perform kontrola_prav.chyba('čtenář zamkne položku', format('select public.set_item_final(%L, null, true)', kontrola_prav.id('b_a_i2')), '42501');
    -- přímé zápisy do tabulek (jako přes PostgREST)
    perform kontrola_prav.bez_ucinku('čtenář mění položku přímo', format('update public.items set allocated = 1 where id = %L', kontrola_prav.id('b_a_i2')));
    perform kontrola_prav.bez_ucinku('čtenář maže položku přímo', format('delete from public.items where id = %L', kontrola_prav.id('b_a_i2')));
    perform kontrola_prav.bez_ucinku('čtenář mění kapitolu přímo', format('update public.chapters set name = %L where id = %L', 'x', kontrola_prav.id('b_a_k2')));
    perform kontrola_prav.bez_ucinku('čtenář mění rozpočet přímo', format('update public.budgets set name = %L where id = %L', 'x', kontrola_prav.id('b_a')));
    perform kontrola_prav.bez_ucinku('čtenář maže rozpočet', format('delete from public.budgets where id = %L', kontrola_prav.id('b_a')));
    perform kontrola_prav.chyba('čtenář vloží položku přímo',
        format('insert into public.items (budget_id, chapter_id, name) values (%L, %L, %L)', kontrola_prav.id('b_a'), kontrola_prav.id('b_a_k2'), 'x'), '42501');
    perform kontrola_prav.chyba('čtenář vloží sloupec',
        format('insert into public.chapter_columns (chapter_id, budget_id, name) values (%L, %L, %L)', kontrola_prav.id('b_a_k2'), kontrola_prav.id('b_a'), 'x'), '42501');
    perform kontrola_prav.chyba('čtenář založí rozpočet', $q$ insert into public.budgets (year, code, name) values (2991, 'KP_C', 'x') $q$, '42501');
    perform kontrola_prav.chyba('čtenář si zvýší právo',
        $q$ insert into public.user_budget_access (user_id, budget_code, access) values (auth.uid(), 'KP_A', 'manage') $q$, '42501');
    perform kontrola_prav.bez_ucinku('čtenář změní právo své role',
        format('update public.role_permissions set access = %L where role_id = %L', 'manage', kontrola_prav.id('r_ctenar')));
end $$;
\echo '✓ čtenář vidí jen svůj rozpočet a nesmí zapisovat'

-- ----------------------------------------------------------------- 4. právo úprav + podrobná práva v kapitolách
select kontrola_prav.jako(kontrola_prav.id('editor'));
do $$
declare
    i1 uuid := kontrola_prav.id('b_a_i1');
    i2 uuid := kontrola_prav.id('b_a_i2');
    v int;
begin
    assert public.budget_access(kontrola_prav.id('b_a')) = 'edit', 'SELHALO: úpravy nemají právo edit k A';
    assert kontrola_prav.pocet(format('select 1 from public.budgets where id = %L', kontrola_prav.id('b_b'))) = 0, 'SELHALO: úpravy vidí rozpočet B';

    -- K1: podrobná práva = jen alokace
    v := (select version from public.items where id = i1);
    perform public.update_item(i1, v, 'Položka K1', 1100, 0, '', '{}');
    assert (select allocated from public.items where id = i1) = 1100, 'SELHALO: K1 – změna alokace nepřošla';
    v := (select version from public.items where id = i1);
    perform kontrola_prav.chyba('K1 bez práva k názvu', format('select public.update_item(%L, %s, %L, 1100, 0, %L, %L)', i1, v, 'Jiný název', '', '{}'), '42501');
    perform kontrola_prav.chyba('K1 bez práva k poznámce', format('select public.update_item(%L, %s, %L, 1100, 0, %L, %L)', i1, v, 'Položka K1', 'pozn', '{}'), '42501');
    perform kontrola_prav.chyba('K1 bez práva k čerpání', format('select public.update_item(%L, %s, %L, 1100, 5, %L, %L)', i1, v, 'Položka K1', '', '{}'), '42501');
    perform kontrola_prav.chyba('K1 bez práva ke struktuře – nová položka', format('select public.add_item(%L, null, %L)', kontrola_prav.id('b_a_k1'), 'x'), '42501');
    perform kontrola_prav.chyba('K1 bez práva ke struktuře – smazání', format('select public.delete_item(%L, %s)', i1, v), '42501');
    perform kontrola_prav.chyba('K1 bez práva ke struktuře – podkapitola',
        format('select public.add_chapter(%L, null, %L, %L)', kontrola_prav.id('b_a'), kontrola_prav.id('b_a_k1'), 'x'), '42501');
    perform kontrola_prav.chyba('K1 přímý zápis názvu', format('update public.items set name = %L where id = %L', 'Přímo', i1), '42501');
    perform kontrola_prav.chyba('K1 bez práva přesunout položku jinam', format('select public.move_item(%L, null, %L, null)', i1, kontrola_prav.id('b_a_k2')), '42501');

    -- K2: bez podrobných práv = výchozí práva úprav (název, alokace, poznámka, struktura; čerpání ne)
    v := (select version from public.items where id = i2);
    perform public.update_item(i2, v, 'Položka K2 nově', 900, 0, 'pozn', '{}');
    assert (select name from public.items where id = i2) = 'Položka K2 nově', 'SELHALO: K2 – výchozí úprava nepřošla';
    v := (select version from public.items where id = i2);
    perform kontrola_prav.chyba('K2 čerpání bez práva', format('select public.update_item(%L, %s, %L, 900, 10, %L, %L)', i2, v, 'Položka K2 nově', 'pozn', '{}'), '42501');
    perform public.add_item(kontrola_prav.id('b_a_k2'), null, 'Nová v K2', 10, 0, '', '{}');

    -- zdroje (příjmy) a hlavní kapitoly smí jen správce
    perform kontrola_prav.chyba('úpravy mění zdroj',
        format('select public.update_item(%L, %s, %L, 2000000, 0, %L, %L)', kontrola_prav.id('b_a_zdroj'),
               (select version from public.items where id = kontrola_prav.id('b_a_zdroj')), 'Dotace', '', '{}'), '42501');
    perform kontrola_prav.chyba('úpravy zakládají hlavní kapitolu',
        format('select public.add_chapter(%L, %L, null, %L)', kontrola_prav.id('b_a'), 'expense', 'Nová hlavní'), '42501');
    perform kontrola_prav.chyba('úpravy mažou hlavní kapitolu',
        format('select public.delete_chapter(%L, %s)', kontrola_prav.id('b_a_k2'), (select version from public.chapters where id = kontrola_prav.id('b_a_k2'))), '42501');
    -- podrobná práva nastavuje jen admin
    perform kontrola_prav.chyba('úpravy si nastaví podrobná práva',
        format('select public.set_chapter_rights(%L, %L, true, true, true, true, true, %L)', kontrola_prav.id('r_editor'), kontrola_prav.id('b_a_k1'), '{}'), '42501');
    perform kontrola_prav.bez_ucinku('úpravy mění podrobná práva přímo',
        format('update public.role_chapter_rights set can_structure = true where role_id = %L', kontrola_prav.id('r_editor')));
    -- bez práva uzamykat nezamkne
    perform kontrola_prav.chyba('úpravy zamykají položku', format('select public.set_item_final(%L, null, true)', i2), '42501');
    perform kontrola_prav.chyba('úpravy zamykají kapitolu', format('select public.set_chapter_final(%L, null, true)', kontrola_prav.id('b_a_k2')), '42501');
    -- rozpočet B nevidí, zapsat do něj nesmí
    perform kontrola_prav.chyba('úpravy mění rozpočet B',
        format('select public.update_item(%L, 1, %L, 1, 0, %L, %L)', kontrola_prav.id('b_b_i2'), 'x', '', '{}'), null);
end $$;
\echo '✓ podrobná práva po kapitolách platí'

-- ----------------------------------------------------------------- 5. správce rozpočtu
select kontrola_prav.jako(kontrola_prav.id('spravce'));
do $$
begin
    assert public.budget_access(kontrola_prav.id('b_a')) = 'manage', 'SELHALO: správce nemá manage k A';
    assert kontrola_prav.pocet(format('select 1 from public.budgets where id = %L', kontrola_prav.id('b_b'))) = 0, 'SELHALO: správce vidí rozpočet B';
    perform kontrola_prav.bez_ucinku('správce přejmenuje cizí rozpočet B', format('update public.budgets set name = %L where id = %L', 'x', kontrola_prav.id('b_b')));
    perform kontrola_prav.bez_ucinku('správce smaže cizí rozpočet B', format('delete from public.budgets where id = %L', kontrola_prav.id('b_b')));
    -- kódem cizího rozpočtu si přístup nezíská
    perform kontrola_prav.chyba('správce založí rozpočet s kódem B', $q$ insert into public.budgets (year, code, name) values (2993, 'KP_B', 'x') $q$, '42501');
    perform kontrola_prav.chyba('správce si přidá osobní přístup k B',
        $q$ insert into public.user_budget_access (user_id, budget_code, access) values (auth.uid(), 'KP_B', 'manage') $q$, '42501');
    perform kontrola_prav.chyba('správce přidá roli právo k B',
        format('insert into public.role_permissions (role_id, budget_code, access) values (%L, %L, %L)', kontrola_prav.id('r_spravce'), 'KP_B', 'manage'), '42501');
    perform kontrola_prav.chyba('správce mění role uživatelů',
        format('insert into public.user_roles (user_id, role_id) values (%L, %L)', kontrola_prav.id('cizi'), kontrola_prav.id('r_spravce')), '42501');
    perform kontrola_prav.chyba('správce si nastaví podrobná práva',
        format('select public.set_chapter_rights(%L, %L, true, true, true, true, true, %L)', kontrola_prav.id('r_spravce'), kontrola_prav.id('b_a_k1'), '{}'), '42501');
    -- ve svém rozpočtu smí i zdroje a hlavní kapitoly
    perform public.update_item(kontrola_prav.id('b_a_zdroj'), (select version from public.items where id = kontrola_prav.id('b_a_zdroj')),
        'Dotace', 1000001, 0, '', '{}');
    perform public.add_chapter(kontrola_prav.id('b_a'), 'expense', null, 'Hlavní od správce');
end $$;
\echo '✓ správce rozpočtu smí jen svůj rozpočet a práva nemění'

-- ----------------------------------------------------------------- 6. zamčená kapitola a položka
do $$
declare
    k3 uuid := kontrola_prav.id('b_a_k3');
    i3 uuid := kontrola_prav.id('b_a_i3');
    i4 uuid := kontrola_prav.id('b_a_i4');
    u text;
begin
    foreach u in array array['editor', 'spravce', 'admin'] loop
        perform kontrola_prav.jako(kontrola_prav.id(u));
        perform kontrola_prav.chyba(u || ': položka v zamčené kapitole',
            format('select public.update_item(%L, %s, %L, 1000, 0, %L, %L)', i3, (select version from public.items where id = i3), 'x', '', '{}'), 'RB400');
        perform kontrola_prav.chyba(u || ': přímý zápis v zamčené kapitole', format('update public.items set allocated = 1 where id = %L', i3), 'RB400');
        perform kontrola_prav.chyba(u || ': smazání v zamčené kapitole', format('select public.delete_item(%L, %s)', i3, (select version from public.items where id = i3)), 'RB400');
        perform kontrola_prav.chyba(u || ': nová položka v zamčené kapitole', format('select public.add_item(%L, null, %L)', k3, 'x'), 'RB400');
        perform kontrola_prav.chyba(u || ': přejmenování zamčené kapitoly',
            format('select public.update_chapter(%L, %s, %L)', k3, (select version from public.chapters where id = k3), 'x'), 'RB400');
        perform kontrola_prav.chyba(u || ': přesun položky do zamčené kapitoly',
            format('select public.move_item(%L, null, %L, null)', kontrola_prav.id('b_a_i2'), k3), 'RB400');
        perform kontrola_prav.chyba(u || ': zamčená položka',
            format('select public.update_item(%L, %s, %L, 500, 0, %L, %L)', i4, (select version from public.items where id = i4), 'x', '', '{}'), 'RB400');
        perform kontrola_prav.chyba(u || ': smazání zamčené položky', format('select public.delete_item(%L, %s)', i4, (select version from public.items where id = i4)), 'RB400');
    end loop;
    -- odemknout smí jen ten, kdo má právo uzamykat (úpravy ne)
    perform kontrola_prav.jako(kontrola_prav.id('editor'));
    perform kontrola_prav.chyba('úpravy odemykají kapitolu', format('select public.set_chapter_final(%L, null, false)', k3), '42501');
    perform kontrola_prav.chyba('úpravy odemykají kapitolu přímo', format('update public.chapters set final_at = null where id = %L', k3), '42501');
    perform kontrola_prav.chyba('úpravy odemykají položku', format('select public.set_item_final(%L, null, false)', i4), '42501');
end $$;
\echo '✓ zamčenou kapitolu a položku nelze změnit (ani administrátorem)'

-- ----------------------------------------------------------------- 7. uzavřený rok
do $$
declare
    b uuid := kontrola_prav.id('b_uzavreny');
    i2 uuid := kontrola_prav.id('b_uzavreny_i2');
    u text;
begin
    foreach u in array array['editor', 'spravce', 'admin'] loop
        perform kontrola_prav.jako(kontrola_prav.id(u));
        perform kontrola_prav.chyba(u || ': položka v uzavřeném roce',
            format('select public.update_item(%L, %s, %L, 1000, 0, %L, %L)', i2, (select version from public.items where id = i2), 'x', '', '{}'), 'RB400');
        perform kontrola_prav.chyba(u || ': přímý zápis v uzavřeném roce', format('update public.items set note = %L where id = %L', 'x', i2), 'RB400');
        perform kontrola_prav.chyba(u || ': nová položka v uzavřeném roce', format('select public.add_item(%L, null, %L)', kontrola_prav.id('b_uzavreny_k2'), 'x'), 'RB400');
        perform kontrola_prav.chyba(u || ': smazání položky v uzavřeném roce', format('delete from public.items where id = %L', i2), 'RB400');
        perform kontrola_prav.chyba(u || ': kapitola v uzavřeném roce',
            format('update public.chapters set name = %L where id = %L', 'x', kontrola_prav.id('b_uzavreny_k2')), 'RB400');
        perform kontrola_prav.bez_ucinku(u || ': přejmenování rozpočtu v uzavřeném roce', format('update public.budgets set name = %L where id = %L', 'x', b));
        perform kontrola_prav.bez_ucinku(u || ': smazání rozpočtu v uzavřeném roce', format('delete from public.budgets where id = %L', b));
    end loop;
    perform kontrola_prav.chyba('admin: nový rozpočet v uzavřeném roce', $q$ insert into public.budgets (year, code, name) values (2992, 'KP_N', 'x') $q$, 'RB400');
    perform kontrola_prav.chyba('admin: smazání uzavřeného roku', 'select public.delete_year(2992)', 'RB400');
    -- odemknout rok smí jen admin nebo role se Správou roků
    perform kontrola_prav.jako(kontrola_prav.id('spravce'));
    perform kontrola_prav.chyba('správce bez Správy roků odemyká rok', 'select public.set_year_locked(2992, false)', '42501');
    perform kontrola_prav.bez_ucinku('správce odemyká rok přímo', 'update public.years set locked_at = null where year = 2992');
    -- čtení dál funguje
    perform kontrola_prav.jako(kontrola_prav.id('ctenar'));
    assert kontrola_prav.pocet(format('select 1 from public.items where budget_id = %L', b)) = 5, 'SELHALO: čtenář nevidí položky uzavřeného roku';
end $$;
\echo '✓ uzavřený rok nejde změnit'

reset role;
rollback;
\echo 'Kontrola oprávnění: vše v pořádku (nic se neuložilo).'
