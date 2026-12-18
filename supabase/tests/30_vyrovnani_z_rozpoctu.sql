-- Testy migrace 053: vyrovnání alokace výdajové položky z kterékoli výdajové položky téhož rozpočtu.
\set QUIET on

-- příprava (vlastník databáze): ff08 má k rozpočtu VYROV úpravy, ale v kapitole „Akce“ nesmí měnit alokaci
insert into auth.users (id, email) values ('00000000-0000-0000-0000-00000000ff08', 'vyrov@example.org');
insert into roles (name, position) values ('Vyrovnání úpravy', 63);
insert into role_permissions (role_id, budget_code, access) select id, 'VYROV', 'edit' from roles where name = 'Vyrovnání úpravy';
insert into user_roles (user_id, role_id) select '00000000-0000-0000-0000-00000000ff08', id from roles where name = 'Vyrovnání úpravy';
insert into years (year) values (2095);
insert into budgets (year, code, name) values (2095, 'VYROV', 'Vyrovnání'), (2095, 'VYROV2', 'Jiný');

set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
do $$
declare
    b uuid := (select id from budgets where year = 2095 and code = 'VYROV');
    b2 uuid := (select id from budgets where year = 2095 and code = 'VYROV2');
    inc uuid; inc2 uuid; e uuid; e2 uuid; s uuid; o uuid; a uuid; x uuid; y uuid; z uuid; w uuid; q uuid; i1 uuid; i2 uuid;
begin
    inc := (add_chapter(b, 'income', null, 'Zdroje')).id;
    inc2 := (add_chapter(b, 'income', null, 'Dary')).id;
    i1 := (add_item(inc, null, 'Dotace', 100000, 0, '', '{}')).id;
    i2 := (add_item(inc2, null, 'Dar', 1000, 0, '', '{}')).id;
    e := (add_chapter(b, 'expense', null, 'Provoz')).id;
    e2 := (add_chapter(b, 'expense', null, 'Akce')).id;
    s := (add_chapter(b, 'expense', e2, 'Tábor')).id;
    a := (add_item(e, null, 'Nájem', 100, 160, '', '{}')).id;   -- přečerpaná o 60
    x := (add_item(s, null, 'Strava', 500, 0, '', '{}')).id;    -- jiná hlavní kapitola, podkapitola
    y := (add_item(e2, null, 'Doprava', 40, 0, '', '{}')).id;

    -- z jiné kapitoly (i podkapitoly) téhož rozpočtu
    perform settle_item(a, null, x, null);
    assert (select allocated from items where id = a) = 160 and (select allocated from items where id = x) = 440, 'z jiné kapitoly';

    -- částečně z jedné, zbytek z další kapitoly
    perform update_item(a, (select version from items where id = a), 'Nájem', 160, 230, '', '{}');
    perform settle_item(a, null, y, null);
    assert (select allocated from items where id = a) = 200 and (select allocated from items where id = y) = 0, 'částečně';
    perform settle_item(a, null, x, null);
    assert (select allocated from items where id = a) = 230 and (select allocated from items where id = x) = 410, 'zbytek';

    -- konečná položka: přebytek do jiné kapitoly
    z := (add_item(e, null, 'Energie', 300, 250, '', '{}')).id;
    perform set_item_final(z, null, true);
    perform settle_item(z, null, y, null);
    assert (select allocated from items where id = z) = 250 and (select allocated from items where id = y) = 50, 'konečná do jiné kapitoly';

    -- zamčená kapitola cíle se nemění
    perform update_item(a, (select version from items where id = a), 'Nájem', 230, 240, '', '{}');
    perform set_chapter_final(s, null, true);
    perform expect_error(format('select settle_item(%L, null, %L, null)', a, x), 'RB400');
    perform set_chapter_final(s, null, false);

    -- ne mezi výdaji a zdroji, ne do jiného rozpočtu, zdroje dál jen v rámci kapitoly
    perform expect_error(format('select settle_item(%L, null, %L, null)', a, i1), 'RB400');
    perform add_item((add_chapter(b2, 'income', null, 'Zdroje')).id, null, 'Dotace', 1000, 0, '', '{}');
    w := (add_chapter(b2, 'expense', null, 'Cizí')).id;
    q := (add_item(w, null, 'Cizí', 500, 0, '', '{}')).id;
    perform expect_error(format('select settle_item(%L, null, %L, null)', a, q), 'RB400');
    perform update_item(i1, (select version from items where id = i1), 'Dotace', 100000, 0, '', '{}');
    perform set_item_final(i1, null, true);
    perform expect_error(format('select settle_item(%L, null, %L, null)', i1, i2), 'RB400');
end $$;

-- uživateli ff08 v kapitole Akce právo alokace chybí (vlastník databáze)
reset role;
insert into role_chapter_rights (role_id, chapter_id, budget_id, can_allocated)
    select r.id, c.id, c.budget_id, false from roles r, chapters c join budgets x on x.id = c.budget_id
    where r.name = 'Vyrovnání úpravy' and x.year = 2095 and x.code = 'VYROV' and c.name = 'Akce';
set role authenticated;

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000ff08', false);
do $$
declare
    a uuid := (select id from items where name = 'Nájem' and budget_id in (select id from budgets where year = 2095));
    x uuid := (select id from items where name = 'Strava' and budget_id in (select id from budgets where year = 2095));
begin
    perform expect_error(format('select settle_item(%L, null, %L, null)', a, x), '42501');
end $$;
reset role;
