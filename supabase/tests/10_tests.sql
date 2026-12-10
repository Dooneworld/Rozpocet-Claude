-- Testy schématu, oprávnění a kontroly souběžných úprav. Spouští run.sh.
\set QUIET on

-- uživatelé
insert into auth.users (id, email) values
    ('00000000-0000-0000-0000-00000000000a', 'admin@example.org'),
    ('00000000-0000-0000-0000-00000000000b', 'spravce@example.org'),
    ('00000000-0000-0000-0000-00000000000c', 'ctenar@example.org'),
    ('00000000-0000-0000-0000-00000000000d', 'cizi@example.org'),
    ('00000000-0000-0000-0000-00000000000e', 'trener@example.org');
do $$ begin assert (select count(*) from app_users) = 5, 'trigger má založit app_users'; end $$;
do $$ begin assert not exists (select 1 from user_roles), 'nikdo nesmí mít roli automaticky'; end $$;
do $$ begin assert (select count(*) from roles) = 4 and (select count(*) from roles where is_admin) = 1, 'výchozí role'; end $$;
-- první administrátor (návod: SQL Editor)
insert into user_roles (user_id, role_id)
    select u.user_id, r.id from app_users u, roles r where u.email = 'admin@example.org' and r.name = 'Administrátor';

-- ---------------------------------------------------------------- admin
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
select create_year(2026);
do $$ begin assert is_admin(), 'admin podle role'; end $$;
insert into budgets (year, code, name) values (2026, 'SVAZ', 'Svaz'), (2026, 'REPRE', 'Reprezentace'), (2026, 'MLADEZ', 'Mládež');
select expect_error($q$ insert into budgets (year, code, name) values (2026, 'bad code', 'x') $q$, '23514');
-- vlastní role a práva
insert into roles (name, position) values ('Správce svazu', 4), ('Čtenář svazu', 5);
select expect_error($q$ insert into roles (name) values (' správce SVAZU ') $q$, '23505'); -- název bez ohledu na velikost
insert into role_permissions (role_id, budget_code, access)
    select id, 'SVAZ', 'manage' from roles where name = 'Správce svazu' -- správce rozpočtu (migrace 009)
    union all select id, 'SVAZ', 'read' from roles where name = 'Čtenář svazu';
select expect_error($q$ insert into role_permissions (role_id, budget_code, access) select id, 'svaz', 'read' from roles limit 1 $q$, '23514');
select expect_error($q$ insert into role_permissions (role_id, budget_code, access) select id, 'X', 'write' from roles limit 1 $q$, '23514');
select set_user_roles('00000000-0000-0000-0000-00000000000b', array(select id from roles where name = 'Správce svazu'));
select set_user_roles('00000000-0000-0000-0000-00000000000c', array(select id from roles where name = 'Čtenář svazu'));
-- trenér: Repre trenér (REPRE úpravy) + Čtenář svazu (SVAZ čtení)
select set_user_roles('00000000-0000-0000-0000-00000000000e', array(select id from roles where name in ('Repre trenér', 'Čtenář svazu')));
do $$ begin assert (select count(*) from user_roles where user_id = '00000000-0000-0000-0000-00000000000e') = 2; end $$;
-- set_user_roles nastaví přesný seznam (odebere chybějící)
select set_user_roles('00000000-0000-0000-0000-00000000000d', array(select id from roles where name = 'Člen VV'));
select set_user_roles('00000000-0000-0000-0000-00000000000d', '{}');
do $$ begin assert not exists (select 1 from user_roles where user_id = '00000000-0000-0000-0000-00000000000d'); end $$;
-- poslední administrátor nesmí přijít o roli (kontrola na konci transakce)
do $$ begin
    set constraints all immediate;
    perform expect_error($q$ select set_user_roles('00000000-0000-0000-0000-00000000000a', '{}') $q$, 'RB400');
    perform expect_error($q$ update roles set is_admin = false where is_admin $q$, 'RB400');
    perform expect_error($q$ delete from roles where is_admin $q$, 'RB400');
end $$;
reset role;
do $$ begin
    set constraints all immediate;
    perform expect_error($q$ delete from auth.users where email = 'admin@example.org' $q$, 'RB400'); -- smazání účtu v Supabase
end $$;
set role authenticated;
do $$ begin assert is_admin(), 'admin zůstal'; end $$;
-- druhý administrátor: pak lze prvnímu roli odebrat
select set_user_roles('00000000-0000-0000-0000-00000000000d', array(select id from roles where is_admin));
reset role;
delete from user_roles where user_id = '00000000-0000-0000-0000-00000000000a';
do $$ begin assert (select count(*) from user_roles ur join roles r on r.id = ur.role_id where r.is_admin) = 1; end $$;
insert into user_roles (user_id, role_id) select '00000000-0000-0000-0000-00000000000a', id from roles where is_admin;
select set_user_roles('00000000-0000-0000-0000-00000000000d', '{}');
set role authenticated;
-- odebrání role bez admin práv kontrolu nespouští
delete from roles where name = 'Manažer';
do $$ begin assert not exists (select 1 from roles where name = 'Manažer'); end $$;

-- ---------------------------------------------------------------- správce SVAZ
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', false);
do $$ begin assert (select count(*) from budgets) = 1, 'správce vidí jen svůj rozpočet'; end $$;
do $$ begin assert not is_admin(); end $$;
do $$ begin assert (select array_agg(access) from my_budget_access(2026)) = array['manage'], 'my_budget_access'; end $$;
-- správce smí založit rozpočet (028), ale ne s kódem cizího rozpočtu
select expect_error($q$ insert into budgets (year, code, name) values (2027, 'REPRE', 'x') $q$, '42501');
-- správce nesmí měnit role ani práva
select expect_error($q$ insert into roles (name) values ('Hacker') $q$, '42501');
select expect_error($q$ insert into role_permissions (role_id, budget_code, access) select id, 'REPRE', 'edit' from roles where name = 'Správce svazu' $q$, '42501');
select expect_error($q$ insert into user_budget_access (user_id, budget_code, access) values ('00000000-0000-0000-0000-00000000000b', 'REPRE', 'manage') $q$, '42501');
select expect_error($q$ insert into user_roles (user_id, role_id) select '00000000-0000-0000-0000-00000000000b', id from roles where is_admin $q$, '42501');
select expect_error($q$ select set_user_roles('00000000-0000-0000-0000-00000000000b', array(select id from roles)) $q$, '42501');
update role_permissions set access = 'read';
update roles set is_admin = true;
do $$ begin
    assert not exists (select 1 from roles where is_admin and name <> 'Administrátor'), 'RLS brání změně rolí';
    assert (select count(*) from role_permissions) = 1, 'vidí jen práva své role';
    assert (select count(*) from user_roles) = 1, 'vidí jen své role';
end $$;
do $$
declare
    b uuid := (select id from budgets where code = 'SVAZ');
    c1 uuid; c2 uuid; sub uuid; inc uuid; i1 uuid; i2 uuid; i3 uuid; v int; v2 int;
begin
    c1 := (add_chapter(b, 'expense', null, 'Zaměstnanci')).id;
    c2 := (add_chapter(b, 'expense', null, 'Služby')).id;
    inc := (add_chapter(b, 'income', null, 'Dotace')).id;
    perform add_item(inc, null, 'Dotace stát', 100000, 0); -- příjmy první: výdaje nesmí přesáhnout příjmy
    i1 := (add_item(c1, null, 'Mzdy', 1000, 400)).id;
    i2 := (add_item(c1, null, 'Odvody', 300, 100)).id;
    i3 := (add_item(c1, 0, 'Nová první', 1, 0)).id;
    assert (select array_agg(name order by position) from items where chapter_id = c1) = array['Nová první', 'Mzdy', 'Odvody'],
        'vložení na pozici 0';
    assert (select position from chapters where id = inc) = 0, 'příjmy mají vlastní pořadí';

    -- úprava s verzí
    v := (select version from items where id = i1);
    perform update_item(i1, v, 'Mzdy hrubé', 1200, 500, 'pozn', '{}');
    assert (select version from items where id = i1) = v + 1, 'verze se zvýší';
    assert (select updated_by from items where id = i1) = '00000000-0000-0000-0000-00000000000b', 'autor změny';
    -- druhý uživatel se starou verzí → konflikt
    perform expect_error(format('select update_item(%L, %s, %L, 1, 1, %L, %L)', i1, v, 'Přepis', '', '{}'), 'RB409');
    perform expect_error(format('select delete_item(%L, %s)', i1, v), 'RB409');
    assert (select name from items where id = i1) = 'Mzdy hrubé', 'konflikt nic nezměnil';

    -- přeřazení nemění verzi
    v := (select version from items where id = i2);
    perform move_item(i3, null, c1, 2);
    assert (select array_agg(name order by position) from items where chapter_id = c1) = array['Mzdy hrubé', 'Odvody', 'Nová první'],
        'posun dolů';
    assert (select version from items where id = i2) = v, 'přečíslování nemění verzi sousedů';
    -- přesun do jiné kapitoly (verze se zvýší, mění se chapter_id)
    v := (select version from items where id = i3);
    perform move_item(i3, v, c2, 0);
    assert (select chapter_id from items where id = i3) = c2;
    assert (select array_agg(position order by position) from items where chapter_id = c1) = array[0, 1], 'zdroj přečíslován';
    perform expect_error(format('select move_item(%L, %s, %L, 0)', i3, v, c1), 'RB409');

    -- podkapitoly a přesuny kapitol
    sub := (add_chapter(b, null, c1, 'Mzdy podrobně')).id;
    assert (select kind from chapters where id = sub) = 'expense', 'podkapitola dědí druh';
    perform expect_error(format('select move_chapter(%L, null, %L, null, null)', c1, sub), 'RB400');
    perform expect_error(format('select move_chapter(%L, null, %L, null, null)', c1, c1), 'RB400');
    perform move_chapter(c2, null, c1, null, null);
    assert (select parent_id from chapters where id = c2) = c1;
    -- c1 je teď jediná kořenová výdajová → nelze smazat ani přesunout do příjmů
    perform expect_error(format('select delete_chapter(%L, %s)', c1, (select version from chapters where id = c1)), 'RB400');
    perform expect_error(format('select move_chapter(%L, null, null, %L, null)', c1, 'income'), 'RB400');
    perform expect_error(format('select delete_chapter(%L, %s)', inc, (select version from chapters where id = inc)), 'RB400');
    -- c2 zpět na hlavní úroveň do příjmů: druh se změní i u podstromu
    perform add_chapter(b, null, c2, 'Pod službami');
    perform move_chapter(c2, null, null, 'income', 0);
    assert (select count(*) from chapters where kind = 'income') = 3, 'druh převzal podstrom';
    assert (select position from chapters where id = inc) = 1, 'Dotace posunuty za vloženou';
    -- smazání kapitoly smaže podstrom i položky
    v2 := (select count(*) from items);
    perform delete_chapter(c2, (select version from chapters where id = c2));
    assert (select count(*) from chapters where id = c2 or parent_id = c2) = 0;
    assert (select count(*) from items) = v2 - 1, 'položka v podstromu smazána';
    -- úprava kapitoly s konfliktem
    v := (select version from chapters where id = c1);
    perform update_chapter(c1, v, 'Lidé');
    perform expect_error(format('select update_chapter(%L, %s, %L)', c1, v, 'x'), 'RB409');
end $$;

-- ---------------------------------------------------------------- vyčerpáno ≤ naplánováno a vlastní sloupce
reset role;
grant execute on function _plan_totals(uuid) to authenticated; -- jen pro test
set role authenticated;
do $$
declare
    b uuid := (select id from budgets where code = 'SVAZ');
    c1 uuid := (select id from chapters where name = 'Lidé');
    inc uuid := (select id from chapters where name = 'Dotace');
    it uuid; ii uuid; k1 uuid; k2 uuid; k3 uuid; v int; e jsonb; sub uuid;
begin
    -- skutečnost smí přesáhnout plán (migrace 030)
    it := (add_item(c1, null, 'Přečerpáno', 100, 101)).id;
    assert (select spent from items where id = it) = 101, 'přečerpání je povolené';
    delete from items where id = it;
    it := (add_item(c1, null, 'Hrana', 100, 100)).id;
    v := (select version from items where id = it);
    perform update_item(it, v, 'Hrana', 50, 100, '', '{}');
    assert (select allocated from items where id = it) = 50, 'plán smí klesnout pod skutečnost';
    -- příjmy: čerpáno se ručně nezadává, je to součet čerpání výdajů ze zdroje (migrace 013)
    ii := (add_item(inc, null, 'Dar', 0, 500)).id;
    assert (select spent from items where id = ii) = 0, 'čerpáno příjmu = součet z výdajů';
    update items set allocated = 100 where id = it;

    -- naplánované výdaje ≤ příjmy (migrace 002)
    declare
        t record; room numeric; inc2 uuid; dar uuid; big uuid;
    begin
        t := _plan_totals(b);
        room := t.income - t.expense;
        assert room > 0, 'výchozí stav v limitu';
        perform expect_error(format('select add_item(%L, null, %L, %s, 0)', c1, 'Moc', room + 1), 'RB400');
        big := (add_item(c1, null, 'Přesně', room, 0)).id; -- přesně na hraně
        v := (select version from items where id = big);
        perform expect_error(format('select update_item(%L, %s, %L, %s, 0, %L, %L)', big, v, 'Přesně', room + 0.01, '', '{}'), 'RB400');
        perform expect_error(format('update items set allocated = allocated + 1 where id = %L', big), 'RB400');
        -- snížení / smazání příjmu
        perform expect_error(format('update items set allocated = allocated - 1 where chapter_id = %L', inc), 'RB400');
        perform expect_error(format('delete from items where chapter_id = %L and allocated > 0', inc), 'RB400');
        -- příjmová kapitola s penězi: smazat ani přesunout do výdajů nejde
        inc2 := (add_chapter(b, 'income', null, 'Dary')).id;
        dar := (add_item(inc2, null, 'Dar', 50, 0)).id;
        perform add_item(c1, null, 'Za dar', 50, 0);
        perform expect_error(format('select delete_chapter(%L, %s)', inc2, (select version from chapters where id = inc2)), 'RB400');
        perform expect_error(format('select move_chapter(%L, null, %L, null, null)', inc2, c1), 'RB400');
        perform expect_error(format('select move_item(%L, null, %L, null)', dar, c1), 'RB400');
        perform expect_error(format('select delete_item(%L, %s)', dar, (select version from items where id = dar)), 'RB400');
        assert (select count(*) from chapters where id = inc2) = 1 and (select chapter_id from items where id = dar) = inc2, 'nic se nezměnilo';
        -- zlepšení projde vždy, i když je rozpočet přes limit (starší data)
        reset role;
        alter table items disable trigger items_plan;
        update items set allocated = allocated + 1000 where id = big;
        alter table items enable trigger items_plan;
        set role authenticated;
        assert (select (expense > income) from _plan_totals(b)), 'rozpočet je přes limit';
        v := (select version from items where id = big);
        perform update_item(big, v, 'Přesně', room + 500, 0, '', '{}'); -- snížení výdaje
        perform update_item(dar, (select version from items where id = dar), 'Dar', 60, 0, '', '{}'); -- navýšení příjmu
        perform expect_error(format('select add_item(%L, null, %L, 1, 0)', c1, 'Další'), 'RB400');
        perform delete_item(big, (select version from items where id = big));
        perform delete_chapter((select id from chapters where name = 'Dary'), (select version from chapters where name = 'Dary')); -- po snížení výdajů už jde
        perform delete_item((select id from items where name = 'Za dar'), (select version from items where name = 'Za dar'));
    end;

    -- sloupce kapitol: role „úpravy“ je měnit nesmí (migrace 003)
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
    update role_permissions set access = 'edit' where role_id = (select id from roles where name = 'Správce svazu');
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', false);
    perform expect_error(format('select add_column(%L, %L)', c1, 'x'), '42501');
    perform expect_error(format('select set_amount_order(%L, %L)', c1, '{spent,allocated,remaining}'), '42501');
    perform expect_error(format('update chapters set amount_order = %L where id = %L', '{spent,allocated,remaining}', c1), '42501');
    assert budget_access(b) = 'edit';
    -- admin dá roli právo „úpravy + sloupce“
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
    update role_permissions set access = 'manage' where role_id = (select id from roles where name = 'Správce svazu');
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', false);
    assert budget_access(b) = 'manage' and can_edit_budget(b) and can_manage_columns(b), 'manage = úpravy + sloupce';
    assert (select array_agg(access) from my_budget_access(2026)) = array['manage'];

    sub := (select id from chapters where name = 'Mzdy podrobně');
    k1 := (add_column(c1, 'Smlouva')).id;
    k2 := (add_column(sub, 'Počet osob', 'number')).id; -- podkapitola → patří hlavní kapitole
    k3 := (add_column(c1, 'Smazat', 'text', 0)).id;     -- vložení na pozici
    assert (select array_agg(chapter_id) from chapter_columns where budget_id = b) = array[c1, c1, c1], 'sloupce má hlavní kapitola';
    assert (select array_agg(name order by position) from chapter_columns where chapter_id = c1) = array['Smazat', 'Smlouva', 'Počet osob'];
    perform add_column(inc, 'Smlouva'); -- jiná hlavní kapitola smí stejný název
    perform expect_error(format('select add_column(%L, %L)', c1, ' smlouva '), '23505');
    perform expect_error(format('select add_column(%L, %L, %L)', c1, 'X', 'datum'), '23514');
    v := (select version from items where id = it);
    perform update_item(it, v, 'Hrana', 100, 100, '',
        jsonb_build_object(k1::text, 'S-1', k2::text, 3, k3::text, 'x', gen_random_uuid()::text, 'cizí', 'neni-sloupec', 'y',
                           (select id from chapter_columns where chapter_id = inc)::text, 'jiná kapitola'));
    e := (select extra from items where id = it);
    assert e = jsonb_build_object(k1::text, 'S-1', k2::text, '3', k3::text, 'x'), 'jen sloupce vlastní hlavní kapitoly, jako text: ' || e::text;
    perform move_column(k3, 2);
    assert (select array_agg(name order by position) from chapter_columns where chapter_id = c1) = array['Smlouva', 'Počet osob', 'Smazat'];
    perform delete_column(k3);
    assert (select extra from items where id = it) = jsonb_build_object(k1::text, 'S-1', k2::text, '3'), 'hodnoty smazaného sloupce odstraněny';
    assert (select array_agg(position order by position) from chapter_columns where chapter_id = c1) = array[0, 1];
    perform update_column(k1, 'Číslo smlouvy', 'text');
    -- šířka sloupce (migrace 006)
    assert (select width from chapter_columns where id = k1) is null, 'výchozí šířka';
    assert (set_column_width(k1, 150)).width = 150;
    perform set_column_width(k2, 70);
    perform set_column_width(k2, null);
    assert (select width from chapter_columns where id = k2) is null, 'null = výchozí';
    perform expect_error(format('select set_column_width(%L, 30)', k1), 'RB400');
    perform expect_error(format('select set_column_width(%L, 601)', k1), 'RB400');
    perform expect_error(format('update chapter_columns set width = 39 where id = %L', k1), '23514');
    perform expect_error(format('select set_column_width(%L, 100)', gen_random_uuid()), 'RB409');
    -- pořadí částek
    v := (select version from chapters where id = c1);
    perform set_amount_order(sub, array['spent', 'allocated', 'remaining']);
    assert (select amount_order from chapters where id = c1) = array['spent', 'allocated', 'remaining'], 'pořadí patří hlavní kapitole';
    assert (select version from chapters where id = c1) = v, 'pořadí nemění verzi';
    assert (select amount_order from chapters where id = inc) = array['spent', 'allocated', 'remaining'], 'pořadí je společné pro rozpočet (migrace 004)';
    assert (select amount_order from chapters where budget_id = b and name = 'Lidé') = (select amount_order from chapters where budget_id = b and parent_id is null and kind = 'income' limit 1);
    perform expect_error(format('select set_amount_order(%L, %L)', c1, '{spent,spent,remaining}'), 'RB400');
    perform expect_error(format('select set_amount_order(%L, %L)', c1, '{spent,allocated}'), 'RB400');

    -- přesun položky do jiné hlavní kapitoly: hodnoty podle názvu sloupce
    declare
        r2 uuid; pc uuid; moved uuid; e2 jsonb; r3 uuid; pc3 uuid; sc3 uuid;
    begin
        r2 := (add_chapter(b, 'expense', null, 'Akce')).id;
        assert (select amount_order from chapters where id = r2) = array['spent', 'allocated', 'remaining'], 'nová hlavní kapitola převezme pořadí';
        pc := (add_column(r2, 'počet OSOB', 'number')).id;
        moved := (add_item(c1, null, 'Přesouvaná', 0, 0, '', jsonb_build_object(k1::text, 'S-9', k2::text, '7'))).id;
        -- jiné sloupce cíle → položka má sloupce cíle s prázdnými hodnotami (migrace 011)
        perform move_item(moved, null, r2, null);
        assert (select extra from items where id = moved) = '{}'::jsonb, 'jiné sloupce: hodnoty prázdné';
        perform move_item(moved, null, sub, null);
        assert (select extra from items where id = moved) = '{}'::jsonb, 'zpět do podkapitoly: hodnoty se neobnoví';
        -- stejné sloupce (název bez ohledu na velikost písmen, typ, libovolné pořadí) → hodnoty zachovány
        r3 := (add_chapter(b, 'expense', null, 'Akce se stejnými sloupci')).id;
        pc3 := (add_column(r3, 'počet OSOB', 'number')).id;
        sc3 := (add_column(r3, 'číslo smlouvy')).id;
        perform update_item(moved, (select version from items where id = moved), 'Přesouvaná', 0, 0, '', jsonb_build_object(k1::text, 'S-9', k2::text, '7'));
        perform move_item(moved, null, r3, null);
        assert (select extra from items where id = moved) = jsonb_build_object(pc3::text, '7', sc3::text, 'S-9'), 'stejné sloupce: hodnoty zachovány';
        perform move_item(moved, null, sub, null);
        assert (select extra from items where id = moved) = jsonb_build_object(k1::text, 'S-9', k2::text, '7'), 'zpět se stejnými sloupci';
        perform delete_chapter(r3, (select version from chapters where id = r3));
        -- podkapitola se stane hlavní: dostane kopii sloupců a pořadí
        perform update_item(moved, (select version from items where id = moved), 'Přesouvaná', 0, 0, '', jsonb_build_object(k1::text, 'S-9', k2::text, '7'));
        perform move_chapter(sub, null, null, null, null);
        assert (select array_agg(name order by position) from chapter_columns where chapter_id = sub) = array['Číslo smlouvy', 'Počet osob'], 'kopie sloupců';
        assert (select width from chapter_columns where chapter_id = sub and name = 'Číslo smlouvy') = 150, 'kopie šířky';
        assert (select amount_order from chapters where id = sub) = array['spent', 'allocated', 'remaining'], 'kopie pořadí';
        e2 := (select extra from items where id = moved);
        assert e2 = jsonb_build_object((select id from chapter_columns where chapter_id = sub and name = 'Číslo smlouvy')::text, 'S-9',
                                       (select id from chapter_columns where chapter_id = sub and name = 'Počet osob')::text, '7'), 'hodnoty na nové sloupce: ' || e2::text;
        -- zpátky pod hlavní kapitolu se stejnými sloupci: vlastní sloupce zmizí, hodnoty zůstanou (migrace 024)
        perform move_chapter(sub, null, c1, null, 0);
        assert not exists (select 1 from chapter_columns where chapter_id = sub), 'podkapitola nemá vlastní sloupce';
        assert (select extra from items where id = moved) = jsonb_build_object(k1::text, 'S-9', k2::text, '7'), 'stejné sloupce: hodnoty zachovány';
        -- pod Akce (jiné sloupce): hodnoty celé podkapitoly se vyprázdní, i když se shoduje název „počet osob“
        perform move_chapter(sub, null, r2, null, null);
        assert not exists (select 1 from chapter_columns where chapter_id = sub), 'podkapitola nemá vlastní sloupce';
        assert (select extra from items where id = moved) = '{}'::jsonb, 'jiné sloupce: hodnoty prázdné (migrace 024)';
        -- úklid
        perform move_chapter(sub, null, c1, null, null);
        perform delete_item(moved, (select version from items where id = moved));
        perform delete_chapter(r2, (select version from chapters where id = r2));
    end;
end $$;

-- ---------------------------------------------------------------- čtenář SVAZ
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000c', false);
do $$
declare c uuid := (select id from chapters limit 1);
begin
    assert (select count(*) from items) > 0, 'čtenář vidí položky';
    perform expect_error(format('select add_item(%L, null, %L)', c, 'x'), '42501');
    perform expect_error(format('select update_item(%L, 1, %L, 0, 0, %L, %L)', (select id from items limit 1), 'x', '', '{}'), '42501');
    perform expect_error(format('select add_column(%L, %L)', c, 'x'), '42501');
    perform expect_error(format('select set_amount_order(%L, %L)', c, '{allocated,remaining,spent}'), '42501');
    perform expect_error(format('select set_column_width(%L, 200)', (select id from chapter_columns limit 1)), '42501'); -- migrace 006
    assert (select count(*) from chapter_columns) = 3, 'čtenář vidí sloupce';
    perform expect_error(format('select add_chapter(%L, %L, null, %L)', (select budget_id from chapters limit 1), 'expense', 'x'), '42501');
    perform expect_error('select create_year(2030)', '42501');
end $$;
-- přímý zápis obejitím funkcí zablokuje RLS
update items set spent = 999999;
do $$ begin assert not exists (select 1 from items where spent = 999999), 'RLS brání přímému zápisu'; end $$;
select expect_error($q$ insert into items (budget_id, chapter_id, name) select budget_id, id, 'x' from chapters limit 1 $q$, '42501');

-- ---------------------------------------------------------------- cizí uživatel
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000d', false);
do $$ begin
    assert (select count(*) from budgets) = 0, 'cizí nevidí rozpočty';
    assert (select count(*) from items) = 0, 'cizí nevidí položky';
    assert (select count(*) from app_users) = 1, 'vidí jen sebe';
    assert (select count(*) from user_roles) = 0;
    assert (select count(*) from role_permissions) = 0;
    assert not exists (select 1 from my_budget_access(2026));
end $$;

-- ---------------------------------------------------------------- více rolí: platí nejvyšší právo
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000e', false);
do $$
declare s uuid := (select id from budgets where code = 'SVAZ'); r uuid := (select id from budgets where code = 'REPRE');
begin
    assert (select count(*) from budgets) = 2, 'trenér vidí REPRE a SVAZ, ne MLADEZ';
    assert budget_access(r) = 'edit' and budget_access(s) = 'read';
    -- hlavní kapitolu zakládá jen správce rozpočtu (migrace 009)
    perform expect_error(format('select add_chapter(%L, %L, null, %L)', r, 'expense', 'Soustředění'), '42501');
    perform expect_error(format('select add_chapter(%L, %L, null, %L)', s, 'expense', 'x'), '42501');
end $$;
-- admin přidá Čtenáři svazu úpravy SVAZ a MLADEZ → trenér upravuje i SVAZ a vidí MLADEZ
-- ('*' = všechny rozpočty už neexistuje, migrace 040)
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
select expect_error($q$ insert into role_permissions (role_id, budget_code, access) select id, '*', 'edit' from roles where name = 'Čtenář svazu' $q$, '23514');
insert into role_permissions (role_id, budget_code, access) select id, 'MLADEZ', 'edit' from roles where name = 'Čtenář svazu';
update role_permissions set access = 'edit' where budget_code = 'SVAZ' and role_id = (select id from roles where name = 'Čtenář svazu');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000e', false);
do $$ begin
    assert (select count(*) from budgets) = 3;
    assert budget_access((select id from budgets where code = 'SVAZ')) = 'edit', 'max(read, edit) = edit';
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
delete from role_permissions where budget_code = 'MLADEZ' and role_id = (select id from roles where name = 'Čtenář svazu');
update role_permissions set access = 'read' where budget_code = 'SVAZ' and role_id = (select id from roles where name = 'Čtenář svazu');
-- smazání role odebere práva jejím uživatelům
delete from roles where name = 'Repre trenér';
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000e', false);
do $$ begin assert (select array_agg(code) from budgets) = array['SVAZ'], 'po smazání role zůstane jen SVAZ'; end $$;

-- ---------------------------------------------------------------- nepřihlášený
reset role;
grant execute on function expect_error(text, text) to anon; -- migrace ji odebrala
set role anon;
select set_config('request.jwt.claim.sub', '', false);
select expect_error('select * from items', '42501');
select expect_error('select add_item(null, null, null)', '42501');

-- ---------------------------------------------------------------- kopie roku
reset role;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
select create_year(2027, 2026, false);
-- pořadí rozpočtů (migrace 005): kopie roku zachová pořadí, přesun jen administrátor
do $$ begin
    assert (select array_agg(code order by position) from budgets where year = 2026) = array['SVAZ', 'REPRE', 'MLADEZ'], 'výchozí pořadí podle založení';
    assert (select array_agg(code order by position) from budgets where year = 2027) = array['SVAZ', 'REPRE', 'MLADEZ'], 'kopie roku zachová pořadí';
    perform move_budget((select id from budgets where year = 2026 and code = 'MLADEZ'), 0);
    assert (select array_agg(code order by position) from budgets where year = 2026) = array['MLADEZ', 'SVAZ', 'REPRE'], 'přesun na začátek';
    assert (select array_agg(position order by position) from budgets where year = 2026) = array[0, 1, 2];
    perform move_budget((select id from budgets where year = 2026 and code = 'MLADEZ'), 9);
    assert (select array_agg(code order by position) from budgets where year = 2026) = array['SVAZ', 'REPRE', 'MLADEZ'], 'přesun na konec';
    assert (select array_agg(code order by position) from budgets where year = 2027) = array['SVAZ', 'REPRE', 'MLADEZ'], 'jiný rok beze změny';
end $$;
-- správce rozpočtu smí přesouvat svůj rozpočet (027), čtenář ne
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', false);
select move_budget((select id from budgets where year = 2026 and code = 'SVAZ'), 0);
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000c', false);
select expect_error(format('select move_budget(%L, 1)', (select id from budgets where year = 2026 and code = 'SVAZ')), '42501');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
do $$
declare b26 uuid := (select id from budgets where year = 2026 and code = 'SVAZ');
        b27 uuid := (select id from budgets where year = 2027 and code = 'SVAZ');
begin
    assert b27 is not null and b27 <> b26;
    assert (select count(*) from chapters where budget_id = b27) = (select count(*) from chapters where budget_id = b26);
    assert (select count(*) from items where budget_id = b27) = (select count(*) from items where budget_id = b26);
    assert (select count(*) from chapters c27 where c27.budget_id = b27 and c27.parent_id is not null)
         = (select count(*) from chapters c26 where c26.budget_id = b26 and c26.parent_id is not null), 'hierarchie zachována';
    assert not exists (select 1 from chapters c join chapters p on p.id = c.parent_id where c.budget_id = b27 and p.budget_id <> b27),
        'rodiče ukazují do nového roku';
    assert (select sum(spent) from items where budget_id = b27) = 0, 'čerpání vynulováno';
    assert (select sum(allocated) from items where budget_id = b27) = (select sum(allocated) from items where budget_id = b26);
    assert (select array_agg(cc.name order by cc.position) from chapter_columns cc join chapters c on c.id = cc.chapter_id
            where cc.budget_id = b27 and c.name = 'Lidé') = array['Číslo smlouvy', 'Počet osob'], 'sloupce zkopírovány';
    assert (select array_agg(cc.width order by cc.position) from chapter_columns cc join chapters c on c.id = cc.chapter_id
            where cc.budget_id = b27 and c.name = 'Lidé') = array[150, null]::int[], 'šířky zkopírovány';
    assert (select amount_order from chapters where budget_id = b27 and name = 'Lidé') = array['spent', 'allocated', 'remaining'], 'pořadí zkopírováno';
    assert (select extra from items where budget_id = b27 and name = 'Hrana')
         = jsonb_build_object((select id from chapter_columns where budget_id = b27 and name = 'Číslo smlouvy')::text, 'S-1',
                              (select id from chapter_columns where budget_id = b27 and name = 'Počet osob')::text, '3'), 'hodnoty na nové sloupce';
end $$;
select expect_error('select create_year(2027)', 'RB400');
-- práva podle kódu platí i v novém roce
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', false);
do $$ begin assert (select array_agg(year order by year) from budgets) = array[2026, 2027], 'správce vidí SVAZ v obou letech'; end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
select create_year(2028, 2026, true);
do $$ begin assert (select sum(allocated) from items i join budgets b on b.id = i.budget_id where b.year = 2028) = 0; end $$;
-- smazání roku smaže vše pod ním
delete from years where year = 2028;
do $$ begin assert not exists (select 1 from budgets where year = 2028); end $$;

-- ---------------------------------------------------------------- duplikace rozpočtu (008)
do $$
declare
    b26 uuid := (select id from budgets where year = 2026 and code = 'SVAZ');
    d uuid;
begin
    d := duplicate_budget(b26, 2026, ' svaz_kopie ', 'Kopie svazu', 'all');
    assert (select code from budgets where id = d) = 'SVAZ_KOPIE';
    assert (select count(*) from chapters where budget_id = d) = (select count(*) from chapters where budget_id = b26);
    assert (select count(*) from items where budget_id = d) = (select count(*) from items where budget_id = b26);
    assert (select sum(spent) from items where budget_id = d) = (select sum(spent) from items where budget_id = b26), 'all = i čerpání';
    assert not exists (select 1 from chapters c join chapters p on p.id = c.parent_id where c.budget_id = d and p.budget_id <> d);
    assert (select extra from items where budget_id = d and name = 'Hrana')
         = jsonb_build_object((select id from chapter_columns where budget_id = d and name = 'Číslo smlouvy')::text, 'S-1',
                              (select id from chapter_columns where budget_id = d and name = 'Počet osob')::text, '3'), 'hodnoty na nové sloupce';
    assert (select position from budgets where id = d) = (select position from budgets where id = b26) + 1, 'kopie hned za zdrojem';
    assert (select array_agg(position order by position) from budgets where year = 2026)
         = (select array_agg(g - 1) from generate_series(1, (select count(*)::int from budgets where year = 2026)) g), 'pořadí bez děr';
    d := duplicate_budget(b26, 2027, 'SVAZ_B', '', 'none');
    assert (select name from budgets where id = d) = 'Svaz', 'prázdný název = název zdroje (026)';
    assert (select sum(allocated) + sum(spent) from items where budget_id = d) = 0, 'none = vše vynulováno';
    d := duplicate_budget(b26, 2027, 'SVAZ_C', 'C');
    assert (select sum(spent) from items where budget_id = d) = 0, 'výchozí = vynulovat čerpání';
    assert (select sum(allocated) from items where budget_id = d) = (select sum(allocated) from items where budget_id = b26);
end $$;
select expect_error($q$ select duplicate_budget((select id from budgets where year = 2026 and code = 'SVAZ'), 2026, 'SVAZ_KOPIE', 'x') $q$, 'RB400');
select expect_error($q$ select duplicate_budget((select id from budgets where year = 2026 and code = 'SVAZ'), 2026, 'a b', 'x') $q$, 'RB400');
select expect_error($q$ select duplicate_budget((select id from budgets where year = 2026 and code = 'SVAZ'), 2099, 'NOVY', 'x') $q$, 'RB400');
select expect_error($q$ select duplicate_budget((select id from budgets where year = 2026 and code = 'SVAZ'), 2026, 'NOVY', 'x', 'vse') $q$, 'RB400');
select expect_error($q$ select duplicate_budget(gen_random_uuid(), 2026, 'NOVY', 'x') $q$, 'RB409');
-- změna kódu (přejmenování) smí jen administrátor
update budgets set code = 'SVAZ_K2' where year = 2026 and code = 'SVAZ_KOPIE';
do $$ begin assert exists (select 1 from budgets where year = 2026 and code = 'SVAZ_K2'); end $$;
-- jen administrátor nebo správce rozpočtu (027) – čtenář ne
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000c', false);
select expect_error($q$ select duplicate_budget((select id from budgets where year = 2026 and code = 'SVAZ'), 2026, 'NOVY', 'x') $q$, '42501');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);

-- ---------------------------------------------------------------- podrobná práva po kapitolách (migrace 009)
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
insert into roles (name, position) values ('Trenér', 6), ('Trenér čtení', 7);
insert into role_permissions (role_id, budget_code, access)
    select id, 'REPRE', 'edit' from roles where name = 'Trenér'
    union all select id, 'REPRE', 'read' from roles where name = 'Trenér čtení';
select set_user_roles('00000000-0000-0000-0000-00000000000e', array(select id from roles where name = 'Trenér'));
do $$
declare
    b uuid := (select id from budgets where year = 2026 and code = 'REPRE');
    k1 uuid; k2 uuid; k3 uuid; inc uuid; col uuid;
begin
    inc := (add_chapter(b, 'income', null, 'Příjmy REPRE')).id;
    perform add_item(inc, null, 'Dotace', 100000, 0);
    k1 := (add_chapter(b, 'expense', null, 'K1 jen částky')).id;
    k2 := (add_chapter(b, 'expense', null, 'K2 sloupce')).id;
    k3 := (add_chapter(b, 'expense', null, 'K3 struktura')).id;
    perform add_item(k1, null, 'A1', 100, 50, 'pozn');
    col := (add_column(k2, 'Místo')).id;
    perform add_item(k2, null, 'B1', 100, 0, '', jsonb_build_object(col::text, 'Praha'));
    perform add_item(k3, null, 'C1', 100, 0);
    -- K1: jen naplánované částky, vyčerpáno skryté; K2: hodnoty sloupců ne, správa sloupců ano; K3: výchozí
    perform set_chapter_rights((select id from roles where name = 'Trenér'), k1, true, false, false, false, false, array['spent']);
    perform set_chapter_rights((select id from roles where name = 'Trenér'), k2, false, false, false, false, true, array[col::text, 'note']);
    perform expect_error(format('select set_chapter_rights(%L, %L, true, true, true, true, true, null)',
        (select id from roles where name = 'Trenér'), (add_chapter(b, null, k3, 'Pod K3')).id), 'RB400'); -- jen hlavní kapitola
    assert (select count(*) from role_chapter_rights) = 2;
end $$;

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000e', false);
do $$
declare
    b uuid := (select id from budgets where year = 2026 and code = 'REPRE');
    k1 uuid := (select id from chapters where name = 'K1 jen částky');
    k2 uuid := (select id from chapters where name = 'K2 sloupce');
    k3 uuid := (select id from chapters where name = 'K3 struktura');
    inc uuid := (select id from chapters where name = 'Příjmy REPRE');
    a1 uuid := (select id from items where name = 'A1');
    b1 uuid := (select id from items where name = 'B1');
    c1 uuid := (select id from items where name = 'C1');
    col uuid := (select id from chapter_columns where chapter_id = (select id from chapters where name = 'K2 sloupce'));
    sub uuid; c2 uuid; col2 uuid; r record;
    ver int;
begin
    assert budget_access(b) = 'edit';
    -- práva pro aplikaci
    select * into r from my_chapter_rights(2026) where chapter_id = k1;
    assert r.level = 'edit' and r.allocated and not r.spent and not r.extra and not r.note and not r.structure and not r.columns, 'K1';
    assert r.hidden = array['spent'], 'K1 skryté';
    select * into r from my_chapter_rights(2026) where chapter_id = k3;
    assert r.allocated and r.extra and r.note and r.structure and not r.columns and not r.spent and r.hidden = '{}', 'K3 výchozí';
    select * into r from my_chapter_rights(2026) where chapter_id = inc;
    assert not (r.allocated or r.spent or r.extra or r.note or r.structure or r.columns), 'příjmy jen správce';
    assert (select count(*) from my_chapter_rights(2026)) = 4, 'jen hlavní kapitoly REPRE';

    -- K1: naplánováno ano, nic jiného
    ver := (select version from items where id = a1);
    perform update_item(a1, ver, 'A1', 200, 50, 'pozn', '{}');
    assert (select allocated from items where id = a1) = 200;
    ver := (select version from items where id = a1);
    perform expect_error(format('select update_item(%L, %s, %L, 200, 60, %L, %L)', a1, ver, 'A1', 'pozn', '{}'), '42501'); -- vyčerpáno
    perform expect_error(format('select update_item(%L, %s, %L, 200, 50, %L, %L)', a1, ver, 'Jinak', 'pozn', '{}'), '42501'); -- název
    perform expect_error(format('select update_item(%L, %s, %L, 200, 50, %L, %L)', a1, ver, 'A1', 'jiná', '{}'), '42501'); -- poznámka
    perform expect_error(format('select add_item(%L, null, %L)', k1, 'x'), '42501');
    perform expect_error(format('select delete_item(%L, %s)', a1, ver), '42501');
    perform expect_error(format('select add_chapter(%L, null, %L, %L)', b, k1, 'x'), '42501');
    perform expect_error(format('select add_column(%L, %L)', k1, 'x'), '42501');
    perform expect_error(format('update items set name = %L where id = %L', 'Přímo', a1), '42501'); -- přímý zápis
    perform expect_error(format('update items set spent = 0 where id = %L', a1), '42501');
    update items set allocated = 210 where id = a1; -- přímý zápis povoleného pole projde
    assert (select allocated from items where id = a1) = 210;

    -- K2: správa sloupců ano, hodnoty a částky ne
    ver := (select version from items where id = b1);
    perform expect_error(format('select update_item(%L, %s, %L, 100, 0, %L, %L)', b1, ver, 'B1', '', jsonb_build_object(col::text, 'Brno')), '42501');
    perform expect_error(format('select update_item(%L, %s, %L, 150, 0, %L, %L)', b1, ver, 'B1', '', jsonb_build_object(col::text, 'Praha')), '42501');
    perform update_item(b1, ver, 'B1', 100, 0, '', jsonb_build_object(col::text, 'Praha')); -- beze změny projde
    col2 := (add_column(k2, 'Termín')).id;
    perform update_column(col2, 'Datum', 'text');
    perform set_column_width(col2, 120);
    perform move_column(col2, 0);
    perform delete_column(col);  -- smaže i hodnoty položek, i když hodnoty měnit nesmí
    assert (select extra from items where id = b1) = '{}'::jsonb, 'hodnoty smazaného sloupce odstraněny';
    perform expect_error(format('select set_amount_order(%L, %L)', k2, '{spent,allocated,remaining}'), '42501');
    perform expect_error(format('insert into chapter_columns (chapter_id, budget_id, name) values (%L, %L, %L)', k3, b, 'x'), '42501');

    -- K3: struktura ano (bez vyčerpáno), sloupce ne
    c2 := (add_item(k3, null, 'C2', 10, 0, 'p')).id;
    perform expect_error(format('select add_item(%L, null, %L, 10, 5)', k3, 'C3'), '42501'); -- vyčerpáno při přidání
    perform update_item(c2, (select version from items where id = c2), 'C2 nově', 20, 0, 'q', '{}');
    perform move_item(c2, null, k3, 0);
    sub := (add_chapter(b, null, k3, 'Podkapitola K3')).id;
    perform update_chapter(sub, (select version from chapters where id = sub), 'Podkapitola K3 nově');
    perform move_item(c2, null, sub, null);
    perform expect_error(format('select move_item(%L, null, %L, null)', c2, k1), '42501'); -- do K1 bez struktury
    perform expect_error(format('select move_item(%L, null, %L, null)', a1, k3), '42501'); -- z K1 bez struktury
    perform expect_error(format('select move_chapter(%L, null, %L, null, null)', sub, k1), '42501');
    perform expect_error(format('select move_chapter(%L, null, null, %L, null)', sub, 'expense'), '42501'); -- na hlavní úroveň
    perform update_chapter(k3, (select version from chapters where id = k3), 'K3 přejmenovaná'); -- název hlavní kapitoly
    perform expect_error(format('select delete_chapter(%L, %s)', k3, (select version from chapters where id = k3)), '42501');
    perform expect_error(format('select move_chapter(%L, null, null, %L, 0)', k3, 'expense'), '42501');
    perform expect_error(format('select add_chapter(%L, %L, null, %L)', b, 'expense', 'Nová hlavní'), '42501');
    perform expect_error(format('select update_chapter(%L, %s, %L)', k1, (select version from chapters where id = k1), 'x'), '42501');
    perform add_chapter(b, null, sub, 'Pod pod');
    perform delete_chapter(sub, (select version from chapters where id = sub)); -- i s položkou a podkapitolou
    assert not exists (select 1 from items where id = c2) and not exists (select 1 from chapters where name = 'Pod pod');

    -- příjmy: nic
    perform expect_error(format('select add_item(%L, null, %L)', inc, 'x'), '42501');
    perform expect_error(format('select update_item(%L, %s, %L, 100001, 0, %L, %L)', (select id from items where name = 'Dotace'),
        (select version from items where name = 'Dotace'), 'Dotace', '', '{}'), '42501');
    perform expect_error(format('select add_chapter(%L, null, %L, %L)', b, inc, 'x'), '42501');
    perform expect_error(format('select update_chapter(%L, %s, %L)', inc, (select version from chapters where id = inc), 'x'), '42501');
    perform expect_error(format('select move_item(%L, null, %L, null)', c1, inc), '42501');

    -- podrobná práva nastavuje jen administrátor
    perform expect_error(format('select set_chapter_rights(%L, %L, true, true, true, true, true, null)', (select id from roles where name = 'Trenér'), k1), '42501');
    perform expect_error(format('select reset_chapter_rights(%L, %L)', (select id from roles where name = 'Trenér'), k1), '42501');
    update role_chapter_rights set can_structure = true;
    assert not exists (select 1 from role_chapter_rights where can_structure), 'RLS brání změně';
    assert (select count(*) from role_chapter_rights) = 2, 'vidí práva své role';
end $$;

-- více rolí: smí, co smí aspoň jedna; skryté jen, co skrývají všechny
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
select set_user_roles('00000000-0000-0000-0000-00000000000e', array(select id from roles where name in ('Trenér', 'Trenér čtení')));
select set_chapter_rights((select id from roles where name = 'Trenér čtení'), (select id from chapters where name = 'K1 jen částky'),
    true, true, true, true, true, array['spent', 'note']);
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000e', false);
do $$
declare r record;
begin
    select * into r from my_chapter_rights(2026) where chapter_id = (select id from chapters where name = 'K1 jen částky');
    assert not r.structure, 'právo čtení nic nepřidá';
    assert r.hidden = array['spent'], 'průnik skrytých: ' || r.hidden::text;
end $$;
-- správce rozpočtu: podrobná práva se uplatní i na něj (029); bez nastavení smí vše
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
update role_permissions set access = 'manage' where role_id = (select id from roles where name = 'Trenér');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000e', false);
do $$
declare
    a1 uuid := (select id from items where name = 'A1');
    k1 uuid := (select id from chapters where name = 'K1 jen částky');
    r record;
begin
    select * into r from my_chapter_rights(2026) where chapter_id = k1;
    assert r.level = 'manage' and r.allocated and not r.spent and not r.structure and not r.columns, 'K1: platí podrobná práva';
    assert r.hidden = array['spent'], 'K1: skryté sloupce platí i pro správce';
    perform expect_error(format('select update_item(%L, %s, %L, 100, 50, %L, %L)', a1, (select version from items where id = a1), 'A1 správce', 'pozn', '{}'), '42501');
    perform expect_error(format('select add_item(%L, null, %L, 1, 0)', k1, 'Nová'), '42501');
    perform expect_error(format('delete from chapters where id = %L', k1), '42501');
    perform update_item(a1, (select version from items where id = a1), 'A1', 210, 50, 'pozn', '{}');
    -- K3 bez nastavení: vše včetně správy sloupců a čerpání; příjmy a nové hlavní kapitoly smí jen správce
    select * into r from my_chapter_rights(2026) where chapter_id = (select id from chapters where name = 'K3 přejmenovaná');
    assert r.allocated and r.spent and r.structure and r.columns and r.spending = 'edit' and r.hidden = '{}', 'K3: bez nastavení vše';
    perform add_item((select id from chapters where name = 'Příjmy REPRE'), null, 'Dar', 10, 10);
    perform add_chapter((select id from budgets where year = 2026 and code = 'REPRE'), 'expense', null, 'K4 od správce');
    delete from chapters where name = 'K4 od správce';
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
update role_permissions set access = 'edit' where role_id = (select id from roles where name = 'Trenér');
select reset_chapter_rights((select id from roles where name = 'Trenér čtení'), (select id from chapters where name = 'K1 jen částky'));
do $$ begin assert (select count(*) from role_chapter_rights) = 2; end $$;

-- kopie roku přenese podrobná práva (skrytý sloupec dostane nové id, neexistující se vynechá)
select set_chapter_rights((select id from roles where name = 'Trenér'), (select id from chapters where name = 'K2 sloupce'),
    false, false, false, false, true,
    array['note', gen_random_uuid()::text, (select id::text from chapter_columns where name = 'Datum')]);
select create_year(2029, 2026, false);
do $$
declare
    k2 uuid := (select c.id from chapters c join budgets b on b.id = c.budget_id where b.year = 2029 and c.name = 'K2 sloupce');
begin
    assert (select count(*) from role_chapter_rights x join budgets b on b.id = x.budget_id where b.year = 2029) = 2, 'práva zkopírována';
    assert (select hidden from role_chapter_rights where chapter_id = k2)
         = (select array_agg(h order by h) from unnest(array['note', (select id::text from chapter_columns where chapter_id = k2 and name = 'Datum')]) h),
        'skryté sloupce: ' || (select hidden from role_chapter_rights where chapter_id = k2)::text;
    assert (select can_columns from role_chapter_rights where chapter_id = k2), 'příznaky zkopírovány';
end $$;
-- hlavní kapitola přesunutá pod jinou ztratí podrobná práva
do $$
declare
    k1 uuid := (select c.id from chapters c join budgets b on b.id = c.budget_id where b.year = 2029 and c.name = 'K1 jen částky');
    k3 uuid := (select c.id from chapters c join budgets b on b.id = c.budget_id where b.year = 2029 and c.name = 'K3 přejmenovaná');
begin
    perform move_chapter(k1, null, k3, null, null);
    assert not exists (select 1 from role_chapter_rights where chapter_id = k1), 'práva podkapitoly odstraněna';
end $$;
delete from years where year = 2029;

-- přesun položky do kapitoly s jinými sloupci smí i role bez práva měnit hodnoty sloupců (migrace 011):
-- hodnoty se vyprázdní jako důsledek přesunu, ne úpravou
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
do $$
declare
    b uuid := (select id from budgets where year = 2026 and code = 'REPRE');
    k4 uuid; k5 uuid; col uuid;
begin
    k4 := (add_chapter(b, 'expense', null, 'K4 přesun ze sloupců')).id;
    k5 := (add_chapter(b, 'expense', null, 'K5 přesun do sloupců')).id;
    col := (add_column(k4, 'Místo')).id;
    perform add_column(k5, 'Místo');
    perform add_column(k5, 'Termín');
    perform add_item(k4, null, 'D1', 0, 0, '', jsonb_build_object(col::text, 'Praha'));
    perform set_chapter_rights((select id from roles where name = 'Trenér'), k4, false, false, false, true, false, null);
    perform set_chapter_rights((select id from roles where name = 'Trenér'), k5, false, false, false, true, false, null);
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000e', false);
do $$
declare d1 uuid := (select id from items where name = 'D1');
begin
    perform move_item(d1, null, (select id from chapters where name = 'K5 přesun do sloupců'), null);
    assert (select extra from items where id = d1) = '{}'::jsonb, 'jiné sloupce: prázdné hodnoty i bez práva k hodnotám';
    assert (select chapter_id from items where id = d1) = (select id from chapters where name = 'K5 přesun do sloupců');
end $$;

-- ---------------------------------------------------------------- čerpání po zdrojích (migrace 012)
reset role;
insert into auth.users (id, email) values
    ('00000000-0000-0000-0000-0000000000f1', 'pokladnik@example.org'),
    ('00000000-0000-0000-0000-0000000000f2', 'kontrolor@example.org'),
    ('00000000-0000-0000-0000-0000000000f3', 'divak@example.org');
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
do $$
declare
    b uuid;
    inc uuid; exp uuid; s1 uuid; s2 uuid; x uuid; y uuid;
    r_pok uuid; r_kon uuid; r_div uuid;
begin
    insert into budgets (year, code, name) values (2026, 'ZDROJE', 'Zdroje') returning id into b;
    inc := (add_chapter(b, 'income', null, 'Z příjmy')).id;
    exp := (add_chapter(b, 'expense', null, 'Z výdaje')).id;
    s1 := (add_item(inc, null, 'Z dotace', 1000, 100)).id;   -- ruční čerpáno u příjmu se nahradí součtem z výdajů (013)
    s2 := (add_item(inc, null, 'Z kraj', 500, 0)).id;
    x := (add_item(exp, null, 'Z mzdy', 800, 50)).id;        -- 50 = dosavadní čerpáno bez určení zdroje
    y := (add_item(exp, null, 'Z nájem', 100, 0)).id;
    insert into roles (name, position) values ('Pokladník', 10), ('Kontrolor', 11), ('Divák', 12);
    r_pok := (select id from roles where name = 'Pokladník');
    r_kon := (select id from roles where name = 'Kontrolor');
    r_div := (select id from roles where name = 'Divák');
    insert into role_permissions (role_id, budget_code, access) values
        (r_pok, 'ZDROJE', 'edit'), (r_kon, 'ZDROJE', 'read'), (r_div, 'ZDROJE', 'edit');
    perform set_chapter_rights(r_pok, exp, false, false, false, false, false, null, 'edit');
    perform set_chapter_rights(r_kon, exp, null, null, null, null, null, null, 'edit'); -- čtení → jen vidí
    perform set_user_roles('00000000-0000-0000-0000-0000000000f1', array[r_pok]);
    perform set_user_roles('00000000-0000-0000-0000-0000000000f2', array[r_kon]);
    perform set_user_roles('00000000-0000-0000-0000-0000000000f3', array[r_div]);
    assert (select spending from role_chapter_rights where role_id = r_pok and chapter_id = exp) = 'edit';
    -- set_chapter_rights bez p_spending (starší aplikace) právo ponechá
    perform set_chapter_rights(r_pok, exp, false, false, false, false, false, null);
    assert (select spending from role_chapter_rights where role_id = r_pok and chapter_id = exp) = 'edit';
    perform expect_error(format('select set_chapter_rights(%L, %L, null, null, null, null, null, null, %L)', r_pok, exp, 'vse'), 'RB400');

    -- administrátor rozdělí čerpání: 200 z dotace, 100 z kraje, 50 zůstává bez určení zdroje
    perform save_item(x, (select version from items where id = x), 'Z mzdy', 800, 350, '', '{}',
                      jsonb_build_object(s1::text, 200, s2::text, 100));
    assert (select spent from items where id = x) = 350;
    assert (select spent from items where id = s1) = 200, 'zdroj: součet čerpání výdajů';
    assert (select spent from items where id = s2) = 100;
    assert (select count(*) from item_spending where item_id = x) = 2;
    -- kontroly
    perform expect_error(format('select save_item(%L, %s, %L, 800, 200, %L, %L, %L)', x, (select version from items where id = x),
        'Z mzdy', '', '{}', jsonb_build_object(s1::text, 200, s2::text, 100)), 'RB400'); -- čerpáno < součet zdrojů
    -- čerpáno > naplánováno je povolené (migrace 030), pak vrátit zpět
    perform save_item(x, (select version from items where id = x), 'Z mzdy', 800, 900, '', '{}', jsonb_build_object(s1::text, 900));
    assert (select spent from items where id = x) = 900, 'přečerpání po zdrojích povoleno';
    perform save_item(x, (select version from items where id = x), 'Z mzdy', 800, 350, '', '{}',
                      jsonb_build_object(s1::text, 200, s2::text, 100));
    assert (select spent from items where id = s1) = 200 and (select spent from items where id = s2) = 100, 'vráceno';
    perform expect_error(format('select save_item(%L, %s, %L, 800, 400, %L, %L, %L)', x, (select version from items where id = x),
        'Z mzdy', '', '{}', jsonb_build_object(y::text, 50)), 'RB409'); -- zdrojem je jen příjmová položka
    perform expect_error(format('select save_item(%L, %s, %L, 800, 350, %L, %L, %L)', x, (select version from items where id = x) - 1,
        'Z mzdy', '', '{}', jsonb_build_object(s1::text, 200)), 'RB409'); -- stará verze
    update items set spent = 100 where id = s1; -- ruční zápis u příjmu se nahradí součtem z výdajů
    assert (select spent from items where id = s1) = 200, 'čerpáno příjmu nejde přepsat';
    perform expect_error(format('select delete_item(%L, %s)', s1, (select version from items where id = s1)), '23503');
    perform expect_error(format('select move_item(%L, null, %L, null)', x, inc), 'RB400');
    perform expect_error(format('select move_item(%L, null, %L, null)', s1, exp), 'RB400');
    assert (select spent from items where id = s1) = 200, 'nic se nezměnilo';
end $$;

-- pokladník: rozpad vidí a mění, jinak v kapitole nic
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000f1', false);
do $$
declare
    x uuid := (select id from items where name = 'Z mzdy');
    s1 uuid := (select id from items where name = 'Z dotace');
    s2 uuid := (select id from items where name = 'Z kraj');
    r record; v int;
begin
    select * into r from my_chapter_rights(2026) where chapter_id = (select id from chapters where name = 'Z výdaje');
    assert r.spending = 'edit' and r.spent and not r.allocated, 'pokladník: čerpání ano, naplánováno ne';
    select * into r from my_chapter_rights(2026) where chapter_id = (select id from chapters where name = 'Z příjmy');
    assert r.spending = 'none' and not r.spent, 'příjmy jen správce';
    assert (select count(*) from item_spending) = 2, 'pokladník rozpad vidí';
    v := (select version from items where id = x);
    -- přerozdělení se stejným součtem zvýší verzi položky
    perform save_item(x, v, 'Z mzdy', 800, 350, '', '{}', jsonb_build_object(s1::text, 250, s2::text, 50));
    assert (select version from items where id = x) > v, 'změna rozpadu = nová verze';
    assert (select spent from items where id = s1) = 250 and (select spent from items where id = s2) = 50;
    perform save_item(x, (select version from items where id = x), 'Z mzdy', 800, 300, '', '{}', jsonb_build_object(s1::text, 250));
    assert (select spent from items where id = x) = 300;
    assert (select spent from items where id = s2) = 0;
    perform expect_error(format('select save_item(%L, %s, %L, 900, 300, %L, %L, %L)', x, (select version from items where id = x),
        'Z mzdy', '', '{}', jsonb_build_object(s1::text, 250)), '42501'); -- naplánováno nesmí
    perform expect_error(format('select update_item(%L, %s, %L, 800, 200, %L, %L)', x, (select version from items where id = x),
        'Z mzdy', '', '{}'), 'RB400'); -- čerpáno pod součet zdrojů
    perform expect_error(format('insert into item_spending (item_id, source_id, budget_id, amount) values (%L, %L, %L, 1)',
        x, s2, (select budget_id from items where id = x)), '42501'); -- přímý zápis jen přes save_item
end $$;

-- kontrolor (čtení + právo k čerpání): vidí, nemění
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000f2', false);
do $$
declare
    x uuid := (select id from items where name = 'Z mzdy');
    s1 uuid := (select id from items where name = 'Z dotace');
begin
    assert (select spending from my_chapter_rights(2026) where chapter_id = (select id from chapters where name = 'Z výdaje')) = 'view';
    assert (select count(*) from item_spending) = 1, 'kontrolor rozpad vidí';
    perform expect_error(format('select save_item(%L, %s, %L, 800, 300, %L, %L, %L)', x, (select version from items where id = x),
        'Z mzdy', '', '{}', jsonb_build_object(s1::text, 200)), '42501');
end $$;

-- divák (úpravy bez práva k čerpání): vidí jen součty
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000f3', false);
do $$
declare
    x uuid := (select id from items where name = 'Z mzdy');
    s1 uuid := (select id from items where name = 'Z dotace');
begin
    assert (select spending from my_chapter_rights(2026) where chapter_id = (select id from chapters where name = 'Z výdaje')) = 'none';
    assert (select count(*) from item_spending) = 0, 'divák rozpad nevidí';
    assert (select spent from items where id = x) = 300, 'součet vidí';
    -- běžná úprava bez rozpadu projde a rozpad nezmění
    perform update_item(x, (select version from items where id = x), 'Z mzdy', 800, 300, 'pozn', '{}');
    perform expect_error(format('select save_item(%L, %s, %L, 800, 300, %L, %L, %L)', x, (select version from items where id = x),
        'Z mzdy', 'pozn', '{}', '{}'), '42501'); -- smazání rozpadu
    perform expect_error(format('select update_item(%L, %s, %L, 800, 290, %L, %L)', x, (select version from items where id = x),
        'Z mzdy', 'pozn', '{}'), '42501'); -- čerpáno nesmí
end $$;

-- historie změn: rozpad čerpání po zdrojích vidí jen ten, kdo ho smí vidět (migrace 015)
do $$
declare
    x uuid := (select id from items where name = 'Z mzdy');
begin
    assert (select count(*) from change_log where entity_id = x and field like 'source:%') = 0, 'divák historii zdrojů nevidí';
    assert exists (select 1 from change_log where entity_id = x and field = 'note' and new_value = '"pozn"'
                   and user_label = 'divak@example.org'), 'divák vidí svou změnu poznámky';
    assert exists (select 1 from change_log where entity_id = x and field = 'spent'), 'součet čerpáno v historii vidí';
    perform expect_error(format('insert into change_log (budget_id, entity, entity_id, action) values (%L, %L, %L, %L)',
        (select budget_id from items where id = x), 'item', x, 'update'), '42501'); -- do historie nikdo nezapisuje
    perform expect_error('delete from change_log where true', '42501');
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000f2', false);
do $$
declare
    x uuid := (select id from items where name = 'Z mzdy');
    s1 uuid := (select id from items where name = 'Z dotace');
    s2 uuid := (select id from items where name = 'Z kraj');
begin
    -- pokladník přerozdělil (dotace 200 → 250, kraj 100 → 50) a pak kraj odebral (50 → 0)
    assert (select count(*) from change_log where entity_id = x and field like 'source:%') = 3, 'kontrolor historii zdrojů vidí';
    assert exists (select 1 from change_log where entity_id = x and field = 'source:' || s1
                   and old_value = '200' and new_value = '250' and detail = 'Z dotace' and user_label = 'pokladnik@example.org');
    assert exists (select 1 from change_log where entity_id = x and field = 'source:' || s2 and old_value = '50' and new_value = '0');
    assert not exists (select 1 from change_log where entity_id in (s1, s2) and field = 'spent'), 'dopočet čerpáno příjmů se nezaznamenává';
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000d', false);
do $$ begin assert (select count(*) from change_log) = 0, 'bez přístupu k rozpočtu žádná historie'; end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
do $$ begin
    assert not exists (select 1 from change_log l join budgets b on b.id = l.budget_id where b.code = 'ZDROJE' and l.action = 'insert'),
        'obsah rozpočtu založeného v jedné transakci se nezaznamená';
end $$;

-- kopie rozpočtu se zachováním částek zkopíruje rozpad, součty zdrojů se nezdvojí; smazání výdaje vrátí čerpání zdroje
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
do $$
declare
    b uuid := (select id from budgets where year = 2026 and code = 'ZDROJE');
    nb uuid;
    x uuid := (select id from items where name = 'Z mzdy' and budget_id = (select id from budgets where year = 2026 and code = 'ZDROJE'));
    s1 uuid := (select id from items where name = 'Z dotace' and budget_id = (select id from budgets where year = 2026 and code = 'ZDROJE'));
begin
    nb := duplicate_budget(b, 2026, 'ZDROJE2', 'Kopie', 'all');
    assert (select count(*) from item_spending where budget_id = nb) = 1;
    assert (select spent from items where budget_id = nb and name = 'Z dotace') = 250, 'zdroj v kopii = součet z výdajů';
    assert (select s.source_id from item_spending s where s.budget_id = nb)
         = (select id from items where budget_id = nb and name = 'Z dotace'), 'kopie odkazuje na nový zdroj';
    nb := duplicate_budget(b, 2026, 'ZDROJE3', 'Kopie', 'allocated');
    assert (select count(*) from item_spending where budget_id = nb) = 0;
    perform delete_item(x, (select version from items where id = x));
    assert (select spent from items where id = s1) = 0, 'smazání výdaje vrátí čerpání zdroje';
    delete from budgets where code in ('ZDROJE', 'ZDROJE2', 'ZDROJE3'); -- celý rozpočet i se zdroji smazat jde
end $$;

-- kapitola přesunutá z výdajů do příjmů: čerpáno jejích položek = součet z výdajů (0) (migrace 013)
do $$
declare
    b uuid := (select id from budgets where year = 2026 and code = 'REPRE');
    k uuid; it uuid;
begin
    k := (add_chapter(b, 'expense', null, 'Z výdajů do příjmů')).id;
    it := (add_item(k, null, 'Vratka', 30, 30)).id;
    perform move_chapter(k, null, null, 'income', null);
    assert (select spent from items where id = it) = 0, 'v příjmech čerpáno = součet z výdajů';
    perform delete_chapter(k, (select version from chapters where id = k));
end $$;

-- čerpání ze zdroje nejvýš do výše přiděleno zdroje (migrace 014)
do $$
declare
    b uuid := (select id from budgets where year = 2026 and code = 'REPRE');
    inc uuid; exp uuid; src uuid; x uuid; y uuid;
begin
    inc := (add_chapter(b, 'income', null, 'L příjmy')).id;
    exp := (add_chapter(b, 'expense', null, 'L výdaje')).id;
    src := (add_item(inc, null, 'L zdroj', 300, 0)).id;
    x := (add_item(exp, null, 'L x', 200, 0)).id;
    y := (add_item(exp, null, 'L y', 200, 0)).id;
    perform save_item(x, (select version from items where id = x), 'L x', 200, 200, '', '{}', jsonb_build_object(src::text, 200));
    perform save_item(y, (select version from items where id = y), 'L y', 200, 100, '', '{}', jsonb_build_object(src::text, 100)); -- rovno projde
    perform expect_error(format('select save_item(%L, %s, %L, 200, 101, %L, %L, %L)', y, (select version from items where id = y),
        'L y', '', '{}', jsonb_build_object(src::text, 101)), 'RB400');
    perform expect_error(format('select update_item(%L, %s, %L, 299, 0, %L, %L)', src, (select version from items where id = src),
        'L zdroj', '', '{}'), 'RB400');
    perform save_item(y, (select version from items where id = y), 'L y', 200, 50, '', '{}', jsonb_build_object(src::text, 50)); -- snížení projde
    perform update_item(src, (select version from items where id = src), 'L zdroj', 250, 0, '', '{}');
    assert (select spent from items where id = src) = 250;
    perform delete_chapter(exp, (select version from chapters where id = exp));
    perform delete_chapter(inc, (select version from chapters where id = inc));
end $$;

-- historie změn položek a kapitol (migrace 015)
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
update app_users set display_name = 'Admin Adam' where email = 'admin@example.org';
insert into budgets (year, code, name) values (2026, 'HIST', 'Historie');
do $$
declare
    b uuid := (select id from budgets where year = 2026 and code = 'HIST');
    k uuid; k2 uuid; sub uuid; col uuid; it uuid; nb uuid; n int;
begin
    perform add_item((add_chapter(b, 'income', null, 'H příjmy')).id, null, 'H dotace', 1000, 0);
    k := (add_chapter(b, 'expense', null, 'H výdaje')).id;
    k2 := (add_chapter(b, 'expense', null, 'H další')).id;
    sub := (add_chapter(b, 'expense', k, 'H pod')).id;
    col := (add_column(k, 'Smlouva', 'text')).id;
    it := (add_item(k, null, 'H položka', 100, 0)).id;
    assert exists (select 1 from change_log where entity_id = it and action = 'insert' and new_value = '"H položka"'
                   and user_label = 'Admin Adam' and root_id = k and kind = 'expense');
    perform update_item(it, (select version from items where id = it), 'H položka 2', 150, 20, 'pozn', jsonb_build_object(col::text, 'S-1'));
    assert (select count(*) from change_log where entity_id = it and action = 'update') = 5, 'název, naplánováno, čerpáno, poznámka, sloupec';
    assert exists (select 1 from change_log where entity_id = it and field = 'allocated' and old_value = '100' and new_value = '150');
    assert exists (select 1 from change_log where entity_id = it and field = 'extra:' || col and old_value = '""' and new_value = '"S-1"' and detail = 'Smlouva');
    -- vrácení hodnoty = běžná úprava; zaznamená se jako další změna
    perform update_item(it, (select version from items where id = it), 'H položka 2', 100, 20, 'pozn', jsonb_build_object(col::text, 'S-1'));
    assert (select new_value from change_log where entity_id = it and field = 'allocated' order by id desc limit 1) = '100';
    -- přečíslování pořadí se nezaznamená, přesun ano
    n := (select count(*) from change_log where budget_id = b);
    perform add_item(k, 0, 'H první', 0, 0);
    assert (select count(*) from change_log where budget_id = b) = n + 1, 'jen přidání, ne posun sousední položky';
    perform move_item(it, null, sub, null);
    assert exists (select 1 from change_log where entity_id = it and action = 'move' and old_value ->> 'name' = 'H výdaje' and new_value ->> 'name' = 'H pod');
    assert not exists (select 1 from change_log where entity_id = it and action = 'update' and field like 'extra:%' and id > (
        select max(id) from change_log where entity_id = it and action = 'move' )), 'přesun v hlavní kapitole sloupce nemění';
    -- smazání sloupce: jen záznam o sloupci (migrace 016), ne vyprázdnění hodnot u položek
    n := (select count(*) from change_log where budget_id = b);
    perform delete_column(col);
    assert (select count(*) from change_log where budget_id = b) = n + 1;
    -- kapitoly
    perform update_chapter(sub, (select version from chapters where id = sub), 'H podkapitola');
    assert exists (select 1 from change_log where entity_id = sub and field = 'name' and old_value = '"H pod"' and new_value = '"H podkapitola"');
    perform move_chapter(sub, null, k2, null, null);
    assert exists (select 1 from change_log where entity_id = sub and action = 'move' and new_value ->> 'name' = 'H další');
    -- smazání kapitoly: jeden záznam (ne každá položka zvlášť)
    n := (select count(*) from change_log where budget_id = b);
    perform delete_chapter(k2, (select version from chapters where id = k2));
    assert (select count(*) from change_log where budget_id = b) = n + 1;
    assert exists (select 1 from change_log where entity_id = k2 and action = 'delete' and old_value = '"H další"');
    perform delete_item((select id from items where name = 'H první'), (select version from items where name = 'H první'));
    assert exists (select 1 from change_log where action = 'delete' and entity = 'item' and old_value = '"H první"');
    -- duplikace: nový rozpočet nemá historii; smazání rozpočtu smaže i jeho historii
    nb := duplicate_budget(b, 2026, 'HIST2', 'Kopie', 'all');
    assert not exists (select 1 from change_log where budget_id = nb);
    delete from budgets where id in (b, nb);
    assert not exists (select 1 from change_log where budget_id in (b, nb));
end $$;

-- poslední spuštění aplikace a aktivita uživatelů (migrace 015)
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000c', false);
do $$ begin
    assert app_opened() is null, 'první spuštění';
    assert app_opened() is not null, 'druhé spuštění vrátí čas prvního';
    perform expect_error('select * from user_activity()', '42501'); -- jen administrátor
    update app_users set last_opened_at = null where true; -- přímý zápis RLS nepustí (jen administrátor)
    assert (select last_opened_at from app_users where email = 'ctenar@example.org') is not null;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
do $$ begin
    assert (select last_opened_at from user_activity() where email = 'ctenar@example.org') is not null;
    assert (select count(*) from user_activity()) = (select count(*) from app_users);
end $$;

-- historie: čísla položek a kapitol, změny sloupců (migrace 016)
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
insert into budgets (year, code, name) values (2026, 'HIST3', 'Historie 3');
do $$
declare
    b uuid := (select id from budgets where year = 2026 and code = 'HIST3');
    k uuid; k2 uuid; sub uuid; col uuid; a uuid; x uuid;
begin
    perform add_item((add_chapter(b, 'income', null, 'Příjmy')).id, null, 'Dotace', 1000, 0);
    k := (add_chapter(b, 'expense', null, 'První')).id;
    k2 := (add_chapter(b, 'expense', null, 'Druhá')).id;
    a := (add_item(k2, null, 'A', 0, 0)).id;
    x := (add_item(k2, null, 'B', 0, 0)).id;
    sub := (add_chapter(b, 'expense', k2, 'Pod')).id;
    assert (select entity_number from change_log where entity_id = x and action = 'insert') = '2.2';
    assert (select entity_number from change_log where entity_id = sub and action = 'insert') = '2.3', 'podkapitola za položkami';
    perform update_item(x, (select version from items where id = x), 'B', 10, 0, '', '{}');
    assert (select entity_number from change_log where entity_id = x and field = 'allocated') = '2.2';
    perform delete_item(a, (select version from items where id = a));
    assert (select entity_number from change_log where entity_id = a and action = 'delete') = '2.1', 'číslo před smazáním';
    perform delete_chapter(sub, (select version from chapters where id = sub));
    assert (select entity_number from change_log where entity_id = sub and action = 'delete') = '2.2', 'B je teď 2.1, podkapitola byla 2.2';
    -- sloupce
    col := (add_column(k2, 'Termín', 'text')).id;
    assert exists (select 1 from change_log where entity = 'column' and entity_id = col and action = 'insert'
                   and entity_number = '2' and detail = 'Druhá' and root_id = k2);
    perform update_column(col, 'Datum', 'text');
    assert exists (select 1 from change_log where entity_id = col and field = 'name' and old_value = '"Termín"' and new_value = '"Datum"');
    perform update_column(col, 'Datum', 'number');
    assert exists (select 1 from change_log where entity_id = col and field = 'type' and new_value = '"number"');
    perform delete_column(col);
    assert exists (select 1 from change_log where entity_id = col and action = 'delete' and old_value = '"Datum"');
    perform delete_chapter(k, (select version from chapters where id = k));
    assert (select entity_number from change_log where entity_id = k and action = 'delete') = '1';
    delete from budgets where id = b;
end $$;

-- správa účtů: blokování, dočasné heslo (migrace 017)
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
do $$
declare
    svaz uuid := (select id from budgets where year = 2026 and code = 'SVAZ');
begin
    -- sebe ani posledního aktivního administrátora zablokovat nelze
    perform expect_error($q$ select admin_set_blocked('00000000-0000-0000-0000-00000000000a', true) $q$, 'RB400');
    perform expect_error($q$ select admin_set_blocked('00000000-0000-0000-0000-0000000000ff', true) $q$, 'RB400');
    -- dočasné heslo: povinná změna, jméno a role
    perform admin_prepare_user('00000000-0000-0000-0000-00000000000d', ' Cizí Člověk ', array(select id from roles where name = 'Čtenář svazu'));
    assert (select must_change_password and display_name = 'Cizí Člověk' from app_users where email = 'cizi@example.org');
    assert exists (select 1 from user_roles ur join roles r on r.id = ur.role_id where ur.user_id = '00000000-0000-0000-0000-00000000000d' and r.name = 'Čtenář svazu');
    perform admin_prepare_user('00000000-0000-0000-0000-00000000000d', null, null); -- jméno ani role nemění
    assert (select display_name = 'Cizí Člověk' from app_users where email = 'cizi@example.org');
    assert (select count(*) from user_roles where user_id = '00000000-0000-0000-0000-00000000000d') = 1;
    -- zablokovaný správce okamžitě ztratí přístup
    perform admin_set_blocked('00000000-0000-0000-0000-00000000000b', true);
    assert (select blocked_at is not null from user_activity() where email = 'spravce@example.org');
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', false);
    assert is_blocked() and budget_access(svaz) is null and not exists (select 1 from budgets), 'zablokovaný nic nevidí';
    perform expect_error($q$ select admin_set_blocked('00000000-0000-0000-0000-00000000000c', true) $q$, '42501');
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000d', false);
    perform expect_error($q$ select admin_prepare_user('00000000-0000-0000-0000-00000000000c') $q$, '42501');
    perform password_changed();
    assert (select not must_change_password from app_users where user_id = auth.uid());
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
    perform admin_set_blocked('00000000-0000-0000-0000-00000000000b', false);
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', false);
    assert budget_access(svaz) = 'manage', 'po odblokování práva zpět';
    -- zablokovaný administrátor není administrátor; poslední aktivní admin zůstane
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
    perform set_user_roles('00000000-0000-0000-0000-00000000000d', array(select id from roles where is_admin));
    perform admin_set_blocked('00000000-0000-0000-0000-00000000000d', true);
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000d', false);
    assert not is_admin();
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
    perform admin_set_blocked('00000000-0000-0000-0000-00000000000d', false);
    perform set_user_roles('00000000-0000-0000-0000-00000000000d', '{}');
end $$;

-- zobrazovaná jména pro výpisy (migrace 018)
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
update app_users set display_name = 'Trenér Repre' where email = 'trener@example.org';
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000c', false);
do $$ begin
    assert (select display_name from user_names() where user_id = '00000000-0000-0000-0000-00000000000e') = 'Trenér Repre', 'jméno vidí i běžný uživatel';
    assert not exists (select 1 from user_names() where display_name = ''), 'jen uživatelé se jménem';
end $$;

-- přejmenování a mazání roku (migrace 019)
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
select create_year(2040, 2026, false);
do $$
declare n int := (select count(*) from budgets where year = 2040);
        c int := (select count(*) from items i join budgets b on b.id = i.budget_id where b.year = 2040);
begin
    assert n > 0 and c > 0, 'kopie roku 2040 má rozpočty a položky';
    perform expect_error('select rename_year(2040, 2026)', 'RB400');
    perform expect_error('select rename_year(2040, 3500)', 'RB400');
    perform expect_error('select rename_year(1999, 2041)', 'RB400');
    perform rename_year(2040, 2041);
    assert not exists (select 1 from years where year = 2040), 'starý rok zmizel';
    assert (select count(*) from budgets where year = 2041) = n, 'rozpočty přešly do nového roku';
    assert (select count(*) from items i join budgets b on b.id = i.budget_id where b.year = 2041) = c, 'položky zůstaly';
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', false);
    perform expect_error('select rename_year(2041, 2042)', '42501');
    delete from years where year = 2041;
    assert exists (select 1 from years where year = 2041), 'neadmin rok nesmaže (RLS)';
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
    delete from years where year = 2041;
    assert not exists (select 1 from budgets where year = 2041), 'smazání roku smaže i rozpočty';
end $$;
-- kopie rozpočtu přenese i podrobná práva rolí (migrace 019)
do $$
declare src uuid; d uuid;
begin
    select budget_id into src from role_chapter_rights group by budget_id order by count(*) desc limit 1;
    assert src is not null, 'test potřebuje rozpočet s podrobnými právy';
    d := duplicate_budget(src, 2026, 'PRAVA_KOPIE', 'Kopie s právy', 'none');
    assert (select count(*) from role_chapter_rights where budget_id = d) = (select count(*) from role_chapter_rights where budget_id = src), 'práva zkopírována';
    assert not exists (select 1 from role_chapter_rights x, unnest(x.hidden) h
                       where x.budget_id = d and h not in ('allocated', 'spent', 'remaining', 'note')
                       and not exists (select 1 from chapter_columns c where c.budget_id = d and c.id::text = h)), 'skryté sloupce ukazují na kopii';
end $$;

-- uzavření roku a oprávnění Správa roků (migrace 020)
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
select create_year(2050, 2026, false);
do $$
declare it uuid; ch uuid; b uuid; root uuid; d uuid; n int;
begin
    select i.id, i.chapter_id, i.budget_id into it, ch, b
        from items i join budgets bb on bb.id = i.budget_id where bb.year = 2050 and bb.code = 'SVAZ' limit 1;
    assert it is not null, 'rok 2050 má položku ve SVAZ';
    select id into root from chapters where budget_id = b and parent_id is null limit 1;
    n := (select count(*) from items where budget_id = b);

    -- bez oprávnění rok neuzavře
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', false);
    assert not can_manage_years(), 'správce svazu zatím nemá Správu roků';
    perform expect_error('select set_year_locked(2050, true)', '42501');
    perform expect_error('select delete_year(2050)', '42501');
    -- admin přidělí roli právo Správa roků
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
    update roles set can_manage_years = true where name = 'Správce svazu';
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000c', false);
    update roles set can_manage_years = true where name = 'Čtenář svazu';
    assert not (select can_manage_years from roles where name = 'Čtenář svazu'), 'právo nastavuje jen admin (RLS)';
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', false);
    assert can_manage_years(), 'role má Správu roků';
    perform set_year_locked(2050, true);
    assert (select locked_at is not null and locked_by = '00000000-0000-0000-0000-00000000000b' from years where year = 2050), 'rok uzavřen';

    -- uzavřený rok: nic nejde změnit, ani administrátorem
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
    perform expect_error(format('update items set name = %L where id = %L', 'x', it), 'RB400');
    perform expect_error(format('delete from items where id = %L', it), 'RB400');
    perform expect_error(format('insert into items (budget_id, chapter_id, name) values (%L, %L, %L)', b, ch, 'nová'), 'RB400');
    perform expect_error(format('update chapters set name = %L where id = %L', 'x', ch), 'RB400');
    perform expect_error(format('select add_column(%L, %L)', root, 'Sloupec'), 'RB400');
    perform expect_error(format('update budgets set name = %L where id = %L', 'x', b), 'RB400');
    perform expect_error(format('delete from budgets where id = %L', b), 'RB400');
    perform expect_error($q$ insert into budgets (year, code, name) values (2050, 'NOVY', 'Nový') $q$, 'RB400');
    perform expect_error(format('select duplicate_budget(%L, 2050, %L, %L)', b, 'KOPIE', 'Kopie'), 'RB400');
    perform expect_error('select rename_year(2050, 2051)', 'RB400');
    perform expect_error('select delete_year(2050)', 'RB400');
    perform expect_error('delete from years where year = 2050', 'RB400');
    -- čtení a kopie do jiného (otevřeného) roku fungují
    d := duplicate_budget(b, 2026, 'Z_UZAVRENEHO', 'Kopie z uzavřeného', 'all');
    assert (select count(*) from items where budget_id = d) = n, 'kopie z uzavřeného roku';
    delete from budgets where id = d;
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000c', false);
    assert (select count(*) from items where budget_id = b) = n, 'čtenář dál vidí položky uzavřeného roku';
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', false);
    perform expect_error(format('update items set note = %L where id = %L', 'x', it), 'RB400');

    -- odemčení: zase lze upravovat; role se Správou roků smaže rok
    perform set_year_locked(2050, false);
    update items set note = 'po odemčení' where id = it;
    assert (select note from items where id = it) = 'po odemčení', 'odemčený rok lze měnit';
    perform rename_year(2050, 2051);
    perform delete_year(2051);
    assert not exists (select 1 from years where year in (2050, 2051)), 'rok smazán rolí se Správou roků';
    assert not exists (select 1 from budgets where year in (2050, 2051)), 'i s rozpočty';
    perform set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
    update roles set can_manage_years = false where name = 'Správce svazu';
end $$;

-- ---------------------------------------------------------------- nastavení aplikace (migrace 021)
reset role;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
do $$ begin
    assert (select count(*) from app_settings) = 1, 'jeden řádek nastavení';
    assert (select org_name = 'ČSMP' and warn_percent = 90 and idle_minutes = 0 and default_theme = 'system' from app_settings), 'výchozí hodnoty';
    update app_settings set org_name = '  Svaz  ', warn_percent = 80, announcement = 'Uzávěrka 15. 1.', admin_contact = 'admin@example.org' where true;
    assert (select org_name = 'Svaz' and warn_percent = 80 and announcement_at is not null
            and updated_by = '00000000-0000-0000-0000-00000000000a' from app_settings), 'admin mění nastavení';
    update app_settings set announcement = '' where true;
    assert (select announcement_at is null from app_settings), 'prázdné oznámení bez času';
end $$;
select expect_error($q$ update app_settings set warn_percent = 0 where true $q$, '23514');
select expect_error($q$ update app_settings set default_theme = 'modry' where true $q$, '23514');
select expect_error($q$ insert into app_settings (id) values (true) $q$, '42501');
select expect_error($q$ delete from app_settings where true $q$, '42501');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000c', false);
do $$ begin
    assert (select org_name from app_settings) = 'Svaz', 'čtenář nastavení vidí';
    update app_settings set org_name = 'Hack' where true;
    assert (select org_name from app_settings) = 'Svaz', 'ne-admin nastavení nezmění (RLS)';
end $$;
reset role;
set role anon;
do $$ begin
    assert (select org_name || '|' || admin_contact from login_settings()) = 'Svaz|admin@example.org', 'přihlašovací stránka';
end $$;
select expect_error('select * from app_settings', '42501');
reset role;

-- ---------------------------------------------------------------- založení roku s volbami (migrace 021)
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
select create_year(2060, 2026, false, array['SVAZ', 'MLADEZ'], true);
select create_year(2061, 2026, true, array['REPRE'], false);
select create_year(2062, 2026, false, null, true);
do $$ begin
    assert (select array_agg(code order by position) from budgets where year = 2060) = array['SVAZ', 'MLADEZ'], 'jen vybrané rozpočty';
    assert (select count(*) from items i join budgets b on b.id = i.budget_id where b.year = 2060 and b.code = 'SVAZ')
         = (select count(*) from items i join budgets b on b.id = i.budget_id where b.year = 2026 and b.code = 'SVAZ'), 'struktura zkopírována';
    assert (select array_agg(code) from budgets where year = 2061) = array['REPRE'], 'jeden rozpočet';
    assert not exists (select 1 from chapters c join budgets b on b.id = c.budget_id where b.year = 2061), 'bez struktury = prázdný rozpočet';
    assert (select count(*) from budgets where year = 2062) = (select count(*) from budgets where year = 2026), 'null = všechny';
    assert (select count(*) from chapters c join budgets b on b.id = c.budget_id where b.year = 2062)
         = (select count(*) from chapters c join budgets b on b.id = c.budget_id where b.year = 2026), 'mapování kapitol přes více rozpočtů';
end $$;
select delete_year(2060); select delete_year(2061); select delete_year(2062);
reset role;

-- ---------------------------------------------------------------- vzhled uživatele (migrace 022)
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000c', false);
do $$ begin
    assert (select theme is null from app_users where user_id = auth.uid()), 'bez volby = výchozí motiv';
    perform set_my_theme('dark');
    assert (select theme from app_users where user_id = auth.uid()) = 'dark', 'čtenář si uloží vlastní motiv';
    perform set_my_theme(null);
    assert (select theme is null from app_users where user_id = auth.uid()), 'návrat k výchozímu motivu';
    perform set_my_theme('light');
end $$;
select expect_error($q$ select set_my_theme('modry') $q$, '22023');
do $$ begin
    update app_users set theme = 'dark' where user_id = auth.uid();
    assert (select theme from app_users where user_id = auth.uid()) = 'light', 'přímý zápis do app_users jen admin (RLS)';
end $$;
reset role;
do $$ begin
    assert (select theme from app_users where user_id = '00000000-0000-0000-0000-00000000000c') = 'light', 'motiv uložen';
    assert (select count(*) from app_users where theme is not null) = 1, 'mění jen vlastní řádek';
end $$;
select expect_error($q$ update app_users set theme = 'modry' where true $q$, '23514');
set role anon;
select expect_error($q$ select set_my_theme('dark') $q$, '42501');
reset role;

-- ---------------------------------------------------------------- osobní nastavení (migrace 023)
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000c', false);
do $$ begin
    assert (select prefs = '{}'::jsonb from app_users where user_id = auth.uid()), 'výchozí prázdné nastavení';
    perform set_my_prefs('{"start": "fixed", "startYear": 2026, "density": "compact"}');
    assert (select prefs ->> 'density' from app_users where user_id = auth.uid()) = 'compact', 'uživatel si uloží nastavení';
    update app_users set prefs = '{}' where user_id = auth.uid();
    assert (select prefs ->> 'start' from app_users where user_id = auth.uid()) = 'fixed', 'přímý zápis jen admin (RLS)';
end $$;
select expect_error($q$ select set_my_prefs('[1, 2]') $q$, '22023');
select expect_error($q$ select set_my_prefs(null) $q$, '22023');
select expect_error($q$ select set_my_prefs(jsonb_build_object('x', repeat('a', 70000))) $q$, '23514');
reset role;
do $$ begin
    assert (select count(*) from app_users where prefs <> '{}'::jsonb) = 1, 'mění jen vlastní řádek';
end $$;
set role anon;
select expect_error($q$ select set_my_prefs('{}') $q$, '42501');
reset role;

-- ---------------------------------------------------------------- smazání a změna e-mailu uživatele (migrace 025)
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
do $$ begin
    perform expect_error($q$ select admin_prepare_delete('00000000-0000-0000-0000-00000000000a') $q$, 'RB400'); -- sebe ne
    perform expect_error($q$ select admin_prepare_delete('00000000-0000-0000-0000-0000000000ff') $q$, 'RB400'); -- neexistuje
    perform expect_error($q$ select admin_prepare_email('00000000-0000-0000-0000-00000000000d', 'spatny') $q$, 'RB400');
    perform expect_error($q$ select admin_prepare_email('00000000-0000-0000-0000-00000000000d', ' SPRAVCE@example.org ') $q$, 'RB400'); -- obsazený
    perform admin_prepare_email('00000000-0000-0000-0000-00000000000d', 'cizi@example.org'); -- vlastní e-mail smí zůstat
    perform admin_prepare_email('00000000-0000-0000-0000-00000000000d', 'novy@example.org');
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000c', false);
select expect_error($q$ select admin_prepare_delete('00000000-0000-0000-0000-00000000000d') $q$, '42501');
select expect_error($q$ select admin_prepare_email('00000000-0000-0000-0000-00000000000d', 'x@example.org') $q$, '42501');
reset role;
set role anon;
select expect_error($q$ select admin_prepare_delete('00000000-0000-0000-0000-00000000000d') $q$, '42501');
reset role;
-- změna e-mailu v Auth se propíše do app_users; smazání zachová historii se jménem
do $$
declare
    svaz uuid := (select id from budgets where year = 2026 and code = 'SVAZ');
begin
    update auth.users set email = 'novy@example.org' where id = '00000000-0000-0000-0000-00000000000d';
    assert (select email from app_users where user_id = '00000000-0000-0000-0000-00000000000d') = 'novy@example.org', 'trigger e-mailu';
    insert into change_log (budget_id, user_id, user_label, entity, entity_id, action)
        values (svaz, '00000000-0000-0000-0000-00000000000d', '', 'item', gen_random_uuid(), 'update');
end $$;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
-- jiného administrátora smazat lze (volající administrátor zůstává)
select set_user_roles('00000000-0000-0000-0000-00000000000d', array(select id from roles where is_admin));
select admin_prepare_delete('00000000-0000-0000-0000-00000000000d');
reset role;
do $$ begin
    assert (select user_label from change_log where user_id = '00000000-0000-0000-0000-00000000000d' order by id desc limit 1) = 'Cizí Člověk',
        'jméno autora v historii doplněno';
    delete from auth.users where id = '00000000-0000-0000-0000-00000000000d';
    assert not exists (select 1 from app_users where user_id = '00000000-0000-0000-0000-00000000000d');
    assert exists (select 1 from change_log where user_id = '00000000-0000-0000-0000-00000000000d'), 'historie zůstává';
end $$;
-- zablokovaný administrátor nikoho nesmaže
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
select set_user_roles('00000000-0000-0000-0000-00000000000e', array(select id from roles where is_admin));
select admin_set_blocked('00000000-0000-0000-0000-00000000000e', true);
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000e', false);
select expect_error($q$ select admin_prepare_delete('00000000-0000-0000-0000-00000000000c') $q$, '42501');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
select admin_set_blocked('00000000-0000-0000-0000-00000000000e', false);
select set_user_roles('00000000-0000-0000-0000-00000000000e', array(select id from roles where name in ('Repre trenér', 'Čtenář svazu')));
reset role;

-- ---------------------------------------------------------------- skrytý kód rozpočtu (026)
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
do $$
declare
    b uuid;
    d uuid;
    c text;
begin
    -- nový rozpočet bez kódu dostane vygenerovaný jedinečný kód
    insert into budgets (year, name) values (2026, 'Bez kódu') returning id, code into b, c;
    assert c ~ '^R[0-9A-F]{10}$', 'vygenerovaný kód: ' || c;
    insert into budgets (year, code, name) values (2026, '', 'Prázdný kód') returning code into c;
    assert c ~ '^R[0-9A-F]{10}$', 'prázdný kód doplněn';
    insert into role_permissions (role_id, budget_code, access)
        select id, (select code from budgets where id = b), 'read' from roles where name = 'Čtenář svazu';
    -- kopie ve stejném roce: nový kód = nový rozpočet, přístupy rolí se nekopírují (migrace 040)
    d := duplicate_budget(b, 2026, null, 'Kopie bez kódu');
    assert (select code from budgets where id = d) <> (select code from budgets where id = b), 'stejný rok = nový kód';
    assert not exists (select 1 from role_permissions where budget_code = (select code from budgets where id = d)),
        'kopie nepřevzala přístupy rolí';
    assert not exists (select 1 from user_budget_access where budget_code = (select code from budgets where id = d)),
        'administrátor osobní přístup nepotřebuje';
    -- kopie do jiného roku, kde rozpočet ještě není: stejný kód (pokračuje stejný rozpočet)
    d := duplicate_budget(b, 2027, '', '');
    assert (select code from budgets where id = d) = (select code from budgets where id = b), 'jiný rok = stejný kód';
    assert (select name from budgets where id = d) = 'Bez kódu', 'prázdný název = název zdroje';
    -- podruhé do téhož roku už nový kód
    d := duplicate_budget(b, 2027, null, 'Druhá');
    assert (select code from budgets where id = d) <> (select code from budgets where id = b), 'obsazený kód = nový';
end $$;
reset role;

-- ---------------------------------------------------------------- správce rozpočtu smí s rozpočtem totéž co admin (027)
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', false);
do $$
declare
    s uuid := (select id from budgets where year = 2026 and code = 'SVAZ');
    d uuid;
begin
    update budgets set name = 'Svaz přejmenovaný' where id = s;
    assert (select name from budgets where id = s) = 'Svaz přejmenovaný', 'správce přejmenuje';
    perform expect_error(format('update budgets set year = 2027 where id = %L', s), '42501');
    perform expect_error(format('update budgets set code = %L where id = %L', 'JINY', s), '42501');
    perform move_budget_before(s, null);
    perform move_budget(s, 0);
    d := duplicate_budget(s, 2026, null, 'Kopie správce');
    assert (select budget_access(d)) = 'manage', 'kopii dál spravuje';
    delete from budgets where id = d;
    assert not exists (select 1 from budgets where id = d), 'správce smaže';
    update budgets set name = 'Svaz' where id = s;
end $$;
reset role;
do $$ begin
    assert (select position from budgets where year = 2026 and code = 'SVAZ') = 0, 'správce přesunul na začátek';
end $$;
set role authenticated;
-- čtenář ani úpravy nic z toho nesmí
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000c', false);
select expect_error($q$ select move_budget((select id from budgets where year = 2026 and code = 'SVAZ'), 1) $q$, '42501');
select expect_error($q$ select duplicate_budget((select id from budgets where year = 2026 and code = 'SVAZ'), 2026, null, 'x') $q$, '42501');
update budgets set name = 'x' where code = 'SVAZ';
delete from budgets where code = 'SVAZ';
reset role;
do $$ begin assert (select name from budgets where year = 2026 and code = 'SVAZ') = 'Svaz', 'čtenář nic nezměnil'; end $$;

-- ---------------------------------------------------------------- správce zakládá rozpočty a roky (028)
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', false);
insert into budgets (year, name) values (2026, 'Od správce');
do $$ begin
    assert (select budget_access(id) from budgets where name = 'Od správce') = 'manage', 'nový rozpočet spravuje zakladatel';
end $$;
select create_year(2061, 2026, false);
do $$ begin
    assert exists (select 1 from years where year = 2061), 'správce založil rok';
    assert (select budget_access(id) from budgets where year = 2061 and name = 'Od správce') = 'manage', 'kopie roku zachová práva';
end $$;
select create_year(2062);
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000c', false);
select expect_error($q$ insert into budgets (year, name) values (2026, 'Od čtenáře') $q$, '42501');
select expect_error($q$ select create_year(2063) $q$, '42501');
reset role;
do $$ begin
    assert not exists (select 1 from role_permissions rp join roles r on r.id = rp.role_id
                       where r.name = 'Správce svazu' and rp.budget_code = 'REPRE'), 'kopie roku nepřidělila cizí práva';
    assert exists (select 1 from budgets where year = 2061 and code = 'REPRE'), 'kopie roku zkopírovala i rozpočty, které správce nevidí';
end $$;
delete from years where year in (2061, 2062);

-- ---------------------------------------------------------------- nový rozpočet vidí jen zakladatel (040)
do $$ begin
    assert not exists (select 1 from role_permissions where budget_code = '*'), 'práva „všechny rozpočty“ rozepsána';
    assert not exists (select 1 from role_permissions rp join roles r on r.id = rp.role_id
                       where r.name = 'Správce svazu' and rp.budget_code = (select code from budgets where name = 'Od správce' limit 1)),
        'nový rozpočet od správce nedostala jeho role';
    assert exists (select 1 from user_budget_access ua join budgets b on b.code = ua.budget_code
                   where b.name = 'Od správce' and ua.user_id = '00000000-0000-0000-0000-00000000000b' and ua.access = 'manage'),
        'zakladatel dostal osobní právo správce';
end $$;
-- druhý uživatel se stejnou rolí jako zakladatel
insert into auth.users (id, email) values ('00000000-0000-0000-0000-00000000000f', 'spravce2@example.org');
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
select set_user_roles('00000000-0000-0000-0000-00000000000f', array(select id from roles where name = 'Správce svazu'));
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', false);
do $$
declare n uuid; d uuid; ch uuid;
begin
    insert into budgets (year, name) values (2026, 'Jen můj'); -- bez returning, jako aplikace (RLS select)
    n := (select id from budgets where name = 'Jen můj');
    assert budget_access(n) = 'manage', 'zakladatel rozpočet spravuje';
    assert (select array_agg(access) from my_budget_access(2026) where budget_id = n) = array['manage'], 'my_budget_access';
    ch := (add_chapter(n, 'expense', null, 'Moje kapitola')).id;
    perform add_item(ch, null, 'Položka', 0, 0, '', '{}');
    assert (select allocated from my_chapter_rights(2026) where chapter_id = ch), 'osobní správce má plná práva v kapitole';
    d := duplicate_budget(n, 2026, null, 'Moje kopie');
    assert budget_access(d) = 'manage', 'kopii spravuje zakladatel';
    assert (select count(*) from user_budget_access ua join budgets b on b.code = ua.budget_code
            where b.name in ('Od správce', 'Jen můj', 'Moje kopie') and b.year = 2026) = 3, 'osobní přístupy zakladatele';
    assert not exists (select 1 from user_budget_access where user_id <> auth.uid()), 'vidí jen své osobní přístupy';
end $$;
-- kolega se stejnou rolí, čtenář ani trenér nový rozpočet ani kopii nevidí
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000f', false);
do $$ begin
    assert not exists (select 1 from budgets where name in ('Jen můj', 'Moje kopie', 'Od správce')), 'kolega nevidí';
    assert exists (select 1 from budgets where code = 'SVAZ'), 'kolega vidí rozpočet své role';
    assert not exists (select 1 from user_budget_access), 'kolega nevidí cizí osobní přístupy';
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000c', false);
do $$ begin assert not exists (select 1 from budgets where name in ('Jen můj', 'Moje kopie')), 'čtenář nevidí'; end $$;
-- administrátor vidí vše a přidá přístup roli; osobní přístup může upravit i odebrat
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
do $$ begin assert (select count(*) from budgets where name in ('Jen můj', 'Moje kopie')) = 2, 'admin vidí'; end $$;
insert into role_permissions (role_id, budget_code, access)
    select r.id, b.code, 'read' from roles r, budgets b where r.name = 'Čtenář svazu' and b.name = 'Jen můj';
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000c', false);
do $$ begin
    assert (select budget_access(id) from budgets where name = 'Jen můj') = 'read', 'po přidání přístupu čtenář vidí';
    assert not exists (select 1 from budgets where name = 'Moje kopie'), 'kopii pořád ne';
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
update user_budget_access set access = 'read'
    where user_id = '00000000-0000-0000-0000-00000000000b' and budget_code = (select code from budgets where name = 'Moje kopie');
delete from user_budget_access
    where user_id = '00000000-0000-0000-0000-00000000000b' and budget_code = (select code from budgets where name = 'Jen můj');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', false);
do $$ begin
    assert not exists (select 1 from budgets where name = 'Jen můj'), 'po odebrání osobního přístupu nevidí';
    assert (select budget_access(id) from budgets where name = 'Moje kopie') = 'read', 'osobní přístup změněn';
end $$;
-- správce nesmí kód rozpočtu, ke kterému má jen osobní čtení, použít pro nový rozpočet
select expect_error(format('insert into budgets (year, code, name) values (2027, %L, %L)',
    (select code from budgets where name = 'Moje kopie'), 'x'), '42501');
-- administrátor zakládá: osobní přístup nevzniká, nikdo jiný rozpočet nevidí
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
insert into budgets (year, name) values (2026, 'Od admina');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', false);
do $$ begin assert not exists (select 1 from budgets where name = 'Od admina'), 'rozpočet od admina správce nevidí'; end $$;
reset role;
do $$ begin
    assert not exists (select 1 from user_budget_access ua join budgets b on b.code = ua.budget_code where b.name = 'Od admina');
end $$;
delete from budgets where name in ('Jen můj', 'Moje kopie', 'Od admina');
delete from auth.users where id = '00000000-0000-0000-0000-00000000000f';

-- ---------------------------------------------------------------- typy sloupců: měna, datum, termín (031)
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
do $$
declare
    c uuid := (select id from chapters where parent_id is null and kind = 'expense' and budget_id in (select id from budgets b where not exists (select 1 from years y where y.year = b.year and y.locked_at is not null)) order by position limit 1);
    m uuid; d uuid; r uuid;
begin
    m := (add_column(c, 'Částka EUR', 'currency:EUR')).id;
    d := (add_column(c, 'Datum akce', 'date')).id;
    r := (add_column(c, 'Termín akce', 'range')).id;
    assert (select type from chapter_columns where id = m) = 'currency:EUR', 'měna se uloží s kódem';
    perform update_column(m, 'Částka USD', 'currency:USD');
    assert (select type from chapter_columns where id = m) = 'currency:USD', 'změna měny';
    perform expect_error(format('select add_column(%L, %L, %L)', c, 'Y', 'currency:eur'), '23514');
    perform expect_error(format('select add_column(%L, %L, %L)', c, 'Y', 'currency'), '23514');
    perform delete_column(m); perform delete_column(d); perform delete_column(r);
end $$;
reset role;

-- ---------------------------------------------------------------- konečné položky a vyrovnání alokace (032)
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
select create_year(2070);
insert into budgets (year, code, name) values (2070, 'SVAZ', 'Svaz'), (2070, 'REPRE', 'Reprezentace');
do $$
declare
    b uuid := (select id from budgets where year = 2070 and code = 'SVAZ');
    inc uuid; e uuid; e2 uuid;
begin
    inc := (add_chapter(b, 'income', null, 'Příjmy')).id;
    perform add_item(inc, null, 'Dotace', 10000, 0, '', '{}');
    e := (add_chapter(b, 'expense', null, 'Výdaje')).id;
    e2 := (add_chapter(b, 'expense', null, 'Jiné')).id;
    perform add_item(e, null, 'A', 100, 120, '', '{}');
    perform add_item(e, null, 'B', 300, 50, '', '{}');
    perform add_item(e, null, 'C', 200, 150, '', '{}');
    perform add_item(e2, null, 'X', 500, 0, '', '{}');
end $$;
-- správce rozpočtu (výchozí právo uzamykat)
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', false);
do $$
declare
    a uuid := (select id from items where name = 'A' and budget_id in (select id from budgets where year = 2070));
    bb uuid := (select id from items where name = 'B' and budget_id in (select id from budgets where year = 2070));
    c uuid := (select id from items where name = 'C' and budget_id in (select id from budgets where year = 2070));
    x uuid := (select id from items where name = 'X' and budget_id in (select id from budgets where year = 2070));
    d uuid; e2 uuid;
begin
    assert (select bool_and(finalize) from my_chapter_rights(2070) r join budgets bu on true where bu.year = 2070 and bu.code = 'SVAZ'
            and r.chapter_id in (select id from chapters where budget_id = bu.id)), 'správce smí uzamykat';
    perform set_item_final(c, null, true);
    assert (select final_at is not null and final_by = auth.uid() from items where id = c), 'uzamčeno';
    assert exists (select 1 from change_log where entity_id = c and field = 'final' and new_value = 'true'::jsonb), 'historie uzamčení';
    perform expect_error(format('select update_item(%L, %s, %L, 200, 150, %L, %L)', c, (select version from items where id = c), 'C2', '', '{}'), 'RB400');
    perform expect_error(format('select update_item(%L, %s, %L, 150, 150, %L, %L)', c, (select version from items where id = c), 'C', '', '{}'), 'RB400');
    perform expect_error(format('select delete_item(%L, %s)', c, (select version from items where id = c)), 'RB400');
    -- konečnou položku lze přesouvat (034), obsah zůstává
    perform move_item(c, null, (select chapter_id from items where id = x), null);
    perform move_item(c, null, (select chapter_id from items where id = a), 2);
    assert (select chapter_id from items where id = c) = (select chapter_id from items where id = a) and (select final_at is not null from items where id = c), 'přesun konečné';
    -- přečerpané položce nelze alokaci snížit (034)
    perform expect_error(format('select update_item(%L, %s, %L, 90, 120, %L, %L)', a, (select version from items where id = a), 'A', '', '{}'), 'RB400');
    perform expect_error(format('update items set note = %L where id = %L', 'x', c), 'RB400');
    -- přečerpaná A: navýšit alokaci z B
    perform settle_item(a, null, bb, null);
    assert (select allocated from items where id = a) = 120 and (select allocated from items where id = bb) = 280, 'vyrovnání přečerpané';
    assert (select count(*) from change_log where entity_id in (a, bb) and field = 'allocated') = 2, 'historie vyrovnání';
    perform expect_error(format('select settle_item(%L, null, %L, null)', a, bb), 'RB400'); -- už vyrovnaná
    perform expect_error(format('select settle_item(%L, null, %L, null)', bb, a), 'RB400'); -- ani konečná, ani přečerpaná
    perform expect_error(format('select settle_item(%L, null, %L, null)', c, x), 'RB400'); -- jiná kapitola
    perform expect_error(format('select settle_item(%L, null, %L, null)', c, c), 'RB400');
    perform expect_error(format('select settle_item(%L, 999, %L, null)', c, bb), 'RB409');
    -- konečná C: přebytek 50 do B
    perform settle_item(c, null, bb, null);
    assert (select allocated from items where id = c) = 150 and (select allocated from items where id = bb) = 330, 'vyrovnání konečné';
    assert (select final_at is not null from items where id = c), 'zůstává konečná';
    -- do konečné položky alokaci převést nelze; chybějící částku jen z nevyčerpané alokace
    d := (add_item((select chapter_id from items where id = a), null, 'D', 10, 500, '', '{}')).id;
    perform expect_error(format('select settle_item(%L, null, %L, null)', d, c), 'RB400');
    -- B má volných jen 280: převede se jen to (033), deficit se zmenší
    perform settle_item(d, null, bb, null);
    assert (select allocated from items where id = d) = 290 and (select allocated from items where id = bb) = 50, 'částečné vyrovnání';
    perform expect_error(format('select settle_item(%L, null, %L, null)', d, bb), 'RB400'); -- B už nemá nic volného
    -- zbytek z další položky, i u konečné položky
    e2 := (add_item((select chapter_id from items where id = a), null, 'E2', 100, 0, '', '{}')).id;
    perform set_item_final(d, null, true);
    perform settle_item(d, null, e2, null);
    assert (select allocated from items where id = d) = 390 and (select allocated from items where id = e2) = 0, 'částečné u konečné';
    perform set_item_final(d, null, false);
    perform delete_item(e2, (select version from items where id = e2));
    -- odemčení vrátí úpravy
    perform set_item_final(c, null, false);
    perform update_item(c, (select version from items where id = c), 'C2', 150, 150, '', '{}');
    perform delete_item(d, (select version from items where id = d));
    assert not exists (select 1 from items where id = d), 'smazáno';
end $$;
-- právo úprav: bez nastavení uzamykat nesmí, s nastavením ano
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
insert into roles (name, position) values ('Úpravy REPRE', 20);
insert into role_permissions (role_id, budget_code, access) select id, 'REPRE', 'edit' from roles where name = 'Úpravy REPRE';
select set_user_roles('00000000-0000-0000-0000-00000000000e', array(select id from roles where name = 'Úpravy REPRE'));
do $$
declare
    b uuid := (select id from budgets where year = 2070 and code = 'REPRE');
    inc uuid; e uuid;
begin
    inc := (add_chapter(b, 'income', null, 'Příjmy')).id;
    perform add_item(inc, null, 'Dotace', 1000, 0, '', '{}');
    e := (add_chapter(b, 'expense', null, 'Výdaje')).id;
    perform add_item(e, null, 'R1', 100, 100, '', '{}');
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000e', false);
select expect_error($q$ select set_item_final((select id from items where name = 'R1'), null, true) $q$, '42501');
select expect_error($q$ update items set final_at = now() where name = 'R1' $q$, '42501');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
select set_chapter_rights((select id from roles where name = 'Úpravy REPRE'),
    (select c.id from chapters c join budgets b on b.id = c.budget_id where b.year = 2070 and b.code = 'REPRE' and c.kind = 'expense'),
    true, true, true, true, false, '{}', null, true);
-- změna jiných práv bez p_finalize právo uzamykat ponechá
select set_chapter_rights((select id from roles where name = 'Úpravy REPRE'),
    (select c.id from chapters c join budgets b on b.id = c.budget_id where b.year = 2070 and b.code = 'REPRE' and c.kind = 'expense'),
    true, true, true, true, false, '{}');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000e', false);
select set_item_final((select id from items where name = 'R1'), null, true);
do $$ begin assert (select final_at is not null from items where name = 'R1'), 'trenér s právem uzamkl'; end $$;
-- kopie roku: práva i s uzamykáním, položky odemčené
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
select create_year(2071, 2070, false);
reset role;
do $$ begin
    assert not exists (select 1 from items i join budgets b on b.id = i.budget_id where b.year = 2071 and i.final_at is not null), 'kopie odemčená';
    assert exists (select 1 from role_chapter_rights x join budgets b on b.id = x.budget_id where b.year = 2071 and x.can_finalize), 'kopie práva uzamykat';
end $$;
delete from years where year in (2070, 2071);
delete from roles where name = 'Úpravy REPRE';

-- ---------------------------------------------------------------- podkapitoly mezi položkami (036)
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
select create_year(2072);
insert into budgets (year, code, name) values (2072, 'SVAZ', 'Svaz');
create or replace function pg_temp.poradi(p_chapter uuid) returns text language sql as $$
    select string_agg(n, ',' order by p) from (
        select position p, name n from items where chapter_id = p_chapter
        union all select position, '#' || name from chapters where parent_id = p_chapter) u
$$;
do $$
declare
    b uuid := (select id from budgets where year = 2072 and code = 'SVAZ');
    inc uuid; e uuid; e2 uuid; s1 uuid; s2 uuid; a uuid; bb uuid; c uuid; x uuid;
begin
    inc := (add_chapter(b, 'income', null, 'Příjmy')).id;
    perform add_item(inc, null, 'Dotace', 10000, 0, '', '{}');
    e := (add_chapter(b, 'expense', null, 'Výdaje')).id;
    e2 := (add_chapter(b, 'expense', null, 'Jiné')).id;
    a := (add_item(e, null, 'A', 1, 0, '', '{}')).id;
    s1 := (add_chapter(b, null, e, 'S1')).id;
    bb := (add_item(e, null, 'B', 1, 0, '', '{}')).id; -- bez místa: za poslední položku, před podkapitolu
    assert pg_temp.poradi(e) = 'A,B,#S1', 'nová položka před podkapitolou: ' || pg_temp.poradi(e);
    -- podkapitola mezi položky
    perform move_chapter(s1, null, e, null, 1);
    assert pg_temp.poradi(e) = 'A,#S1,B', 'podkapitola mezi položkami: ' || pg_temp.poradi(e);
    -- položka na konkrétní místo, i za podkapitolu
    c := (add_item(e, 0, 'C', 1, 0, '', '{}')).id;
    assert pg_temp.poradi(e) = 'C,A,#S1,B', pg_temp.poradi(e);
    perform move_item(c, null, e, 2);
    assert pg_temp.poradi(e) = 'A,#S1,C,B', 'přesun za podkapitolu: ' || pg_temp.poradi(e);
    -- přesun podkapitoly ve stejné kapitole dolů (dřív se místo posunulo o jedno)
    s2 := (add_chapter(b, null, e, 'S2')).id;
    assert pg_temp.poradi(e) = 'A,#S1,C,B,#S2', 'nová podkapitola na konec: ' || pg_temp.poradi(e);
    perform move_chapter(s1, null, e, null, 3);
    assert pg_temp.poradi(e) = 'A,C,B,#S1,#S2', 'posun podkapitoly dolů: ' || pg_temp.poradi(e);
    perform move_chapter(s2, null, e, null, 0);
    assert pg_temp.poradi(e) = '#S2,A,C,B,#S1', 'posun podkapitoly nahoru: ' || pg_temp.poradi(e);
    -- přesun do jiné kapitoly na místo mezi položkami, smazání drží souvislé pořadí
    x := (add_item(e2, null, 'X', 1, 0, '', '{}')).id;
    perform add_item(e2, null, 'Y', 1, 0, '', '{}');
    perform move_chapter(s1, null, e2, null, 1);
    assert pg_temp.poradi(e2) = 'X,#S1,Y', 'do jiné kapitoly mezi položky: ' || pg_temp.poradi(e2);
    assert pg_temp.poradi(e) = '#S2,A,C,B', pg_temp.poradi(e);
    perform delete_item(x, (select version from items where id = x));
    assert (select string_agg(position::text, ',' order by position) from (
        select position from items where chapter_id = e2 union all select position from chapters where parent_id = e2) u) = '0,1',
        'souvislé pořadí po smazání';
    perform delete_chapter(s2, (select version from chapters where id = s2));
    assert (select min(position) from items where chapter_id = e) = 0, 'přečíslováno po smazání podkapitoly';
    -- hlavní kapitoly dál zvlášť
    perform move_chapter(e2, null, null, 'expense', 0);
    assert (select position from chapters where id = e2) = 0 and (select position from chapters where id = e) = 1, 'hlavní kapitoly';
end $$;
reset role;
do $$
declare
    e2 uuid := (select c.id from chapters c join budgets b on b.id = c.budget_id where b.year = 2072 and c.name = 'Jiné');
begin
    -- Jiné: S1, Y → podkapitola 1.1, položka za ní 1.2 (historie čísluje stejně jako aplikace)
    assert _chapter_number((select id from chapters where parent_id = e2)) = '1.1', 'číslo podkapitoly';
    assert _item_number_at(e2, (select position from items where chapter_id = e2)) = '1.2', 'číslo položky za podkapitolou';
end $$;
delete from years where year = 2072;
