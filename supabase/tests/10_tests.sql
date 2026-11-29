-- Testy schématu, oprávnění a kontroly souběžných úprav. Spouští run.sh.
\set QUIET on

-- uživatelé
insert into auth.users (id, email) values
    ('00000000-0000-0000-0000-00000000000a', 'admin@example.org'),
    ('00000000-0000-0000-0000-00000000000b', 'spravce@example.org'),
    ('00000000-0000-0000-0000-00000000000c', 'ctenar@example.org'),
    ('00000000-0000-0000-0000-00000000000d', 'cizi@example.org');
do $$ begin assert (select count(*) from app_users) = 4, 'trigger má založit app_users'; end $$;
do $$ begin assert not exists (select 1 from app_users where is_admin), 'nikdo nesmí být admin automaticky'; end $$;
update app_users set is_admin = true where email = 'admin@example.org';

-- ---------------------------------------------------------------- admin
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
select create_year(2026);
insert into budgets (year, code, name) values (2026, 'SVAZ', 'Svaz'), (2026, 'REPRE', 'Reprezentace');
insert into budget_members (budget_id, user_id, role)
    select id, '00000000-0000-0000-0000-00000000000b'::uuid, 'manager' from budgets where code = 'SVAZ'
    union all
    select id, '00000000-0000-0000-0000-00000000000c'::uuid, 'viewer' from budgets where code = 'SVAZ';
select expect_error($q$ insert into budgets (year, code, name) values (2026, 'bad code', 'x') $q$, '23514');

-- ---------------------------------------------------------------- správce SVAZ
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000b', false);
do $$ begin assert (select count(*) from budgets) = 1, 'správce vidí jen svůj rozpočet'; end $$;
select expect_error($q$ insert into budgets (year, code, name) values (2026, 'X', 'x') $q$, '42501');
do $$
declare
    b uuid := (select id from budgets where code = 'SVAZ');
    c1 uuid; c2 uuid; sub uuid; inc uuid; i1 uuid; i2 uuid; i3 uuid; v int; v2 int;
begin
    c1 := (add_chapter(b, 'expense', null, 'Zaměstnanci')).id;
    c2 := (add_chapter(b, 'expense', null, 'Služby')).id;
    inc := (add_chapter(b, 'income', null, 'Dotace')).id;
    i1 := (add_item(c1, null, 'Mzdy', 1000, 400)).id;
    i2 := (add_item(c1, null, 'Odvody', 300, 100)).id;
    i3 := (add_item(c1, 0, 'Nová první', 1, 0)).id;
    assert (select array_agg(name order by position) from items where chapter_id = c1) = array['Nová první', 'Mzdy', 'Odvody'],
        'vložení na pozici 0';
    assert (select position from chapters where id = inc) = 0, 'příjmy mají vlastní pořadí';

    -- úprava s verzí
    v := (select version from items where id = i1);
    perform update_item(i1, v, 'Mzdy hrubé', 1200, 500, 'pozn', '', '');
    assert (select version from items where id = i1) = v + 1, 'verze se zvýší';
    assert (select updated_by from items where id = i1) = '00000000-0000-0000-0000-00000000000b', 'autor změny';
    -- druhý uživatel se starou verzí → konflikt
    perform expect_error(format('select update_item(%L, %s, %L, 1, 1, %L, %L, %L)', i1, v, 'Přepis', '', '', ''), 'RB409');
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
    perform update_chapter(c1, v, 'Zaměstnanci', 'Termín', '');
    perform expect_error(format('select update_chapter(%L, %s, %L, %L, %L)', c1, v, 'x', '', ''), 'RB409');
end $$;

-- ---------------------------------------------------------------- čtenář SVAZ
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000c', false);
do $$
declare c uuid := (select id from chapters limit 1);
begin
    assert (select count(*) from items) > 0, 'čtenář vidí položky';
    perform expect_error(format('select add_item(%L, null, %L)', c, 'x'), '42501');
    perform expect_error(format('select update_item(%L, 1, %L, 0, 0, %L, %L, %L)', (select id from items limit 1), 'x', '', '', ''), '42501');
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
    assert (select count(*) from budget_members) = 0;
end $$;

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
    assert (select count(*) from budget_members where budget_id = b27) = 2, 'přístupy zkopírovány';
end $$;
select expect_error('select create_year(2027)', 'RB400');
select create_year(2028, 2026, true);
do $$ begin assert (select sum(allocated) from items i join budgets b on b.id = i.budget_id where b.year = 2028) = 0; end $$;
-- smazání roku smaže vše pod ním
delete from years where year = 2028;
do $$ begin assert not exists (select 1 from budgets where year = 2028); end $$;
