-- Testy migrace 047: vlastní barva kapitol a právo role „Barvy kapitol“.
\set QUIET on

-- příprava (vlastník databáze): ff05 má úpravy bez práva barev, ff06 úpravy s právem barev, ff07 jen čtení s právem barev
insert into auth.users (id, email) values
    ('00000000-0000-0000-0000-00000000ff05', 'barva1@example.org'),
    ('00000000-0000-0000-0000-00000000ff06', 'barva2@example.org'),
    ('00000000-0000-0000-0000-00000000ff07', 'barva3@example.org');
insert into roles (name, position) values ('Barva úpravy', 60), ('Barva malíř', 61), ('Barva čtení', 62);
update roles set can_color_chapters = true where name in ('Barva malíř', 'Barva čtení');
insert into role_permissions (role_id, budget_code, access) select id, 'BARVA', 'edit' from roles where name in ('Barva úpravy', 'Barva malíř');
insert into role_permissions (role_id, budget_code, access) select id, 'BARVA', 'read' from roles where name = 'Barva čtení';
insert into user_roles (user_id, role_id) select '00000000-0000-0000-0000-00000000ff05', id from roles where name = 'Barva úpravy';
insert into user_roles (user_id, role_id) select '00000000-0000-0000-0000-00000000ff06', id from roles where name = 'Barva malíř';
insert into user_roles (user_id, role_id) select '00000000-0000-0000-0000-00000000ff07', id from roles where name = 'Barva čtení';
insert into years (year) values (2090);
insert into budgets (year, code, name) values (2090, 'BARVA', 'Barvy');

-- administrátor: založí kapitoly a smí barvu vždy
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
do $$
declare
    b uuid := (select id from budgets where year = 2090 and code = 'BARVA');
    e uuid; s uuid; v int;
begin
    perform add_chapter(b, 'income', null, 'Zdroje');
    e := (add_chapter(b, 'expense', null, 'Provoz')).id;
    s := (add_chapter(b, 'expense', e, 'Kancelář')).id;
    assert can_color_chapters(), 'administrátor smí barvy';
    v := (select version from chapters where id = e);
    perform set_chapter_hue(e, 155);
    assert (select hue from chapters where id = e) = 155, 'barva uložena';
    assert (select version from chapters where id = e) > v, 'změna barvy mění verzi (souběžné úpravy)';
    assert not exists (select 1 from change_log where entity_id = e and field is not null and field not in ('name')), 'barva se nezapisuje do historie';
    perform expect_error(format('select set_chapter_hue(%L, 400)', e), 'RB400');
    perform set_chapter_hue(s, null);
end $$;

-- úpravy bez práva barev: ani funkcí, ani přímým zápisem
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000ff05', false);
do $$
declare
    e uuid := (select id from chapters where name = 'Provoz' and budget_id = (select id from budgets where year = 2090 and code = 'BARVA'));
begin
    assert not can_color_chapters(), 'bez práva';
    perform expect_error(format('select set_chapter_hue(%L, 25)', e), '42501');
    perform expect_error(format('update chapters set hue = 25 where id = %L', e), '42501');
    -- přejmenování dál funguje
    perform update_chapter(e, (select version from chapters where id = e), 'Provoz2');
end $$;

-- úpravy s právem barev
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000ff06', false);
do $$
declare
    e uuid := (select id from chapters where name = 'Provoz2' and budget_id = (select id from budgets where year = 2090 and code = 'BARVA'));
    s uuid := (select id from chapters where name = 'Kancelář' and budget_id = (select id from budgets where year = 2090 and code = 'BARVA'));
begin
    assert can_color_chapters(), 's právem';
    perform set_chapter_hue(s, 25);
    assert (select hue from chapters where id = s) = 25, 'barva podkapitoly';
end $$;

-- jen čtení: právo barev nestačí
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000ff07', false);
do $$
declare
    s uuid := (select id from chapters where name = 'Kancelář' and budget_id = (select id from budgets where year = 2090 and code = 'BARVA'));
begin
    perform expect_error(format('select set_chapter_hue(%L, 50)', s), '42501');
end $$;

-- zamčená kapitola a kopie roku / rozpočtu (administrátor)
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
do $$
declare
    b uuid := (select id from budgets where year = 2090 and code = 'BARVA');
    e uuid := (select id from chapters where name = 'Provoz2' and budget_id = b);
    s uuid := (select id from chapters where name = 'Kancelář' and budget_id = b);
    d uuid;
begin
    perform set_chapter_final(e, null, true);
    perform expect_error(format('select set_chapter_hue(%L, 80)', s), 'RB400');
    perform set_chapter_final(e, null, false);
    d := duplicate_budget(b, 2090, '', 'Barvy kopie', 'allocated');
    assert (select hue from chapters where budget_id = d and name = 'Provoz2') = 155, 'kopie rozpočtu: barva kapitoly';
    assert (select hue from chapters where budget_id = d and name = 'Kancelář') = 25, 'kopie rozpočtu: barva podkapitoly';
    perform create_year(2091, 2090);
    assert (select hue from chapters c join budgets x on x.id = c.budget_id where x.year = 2091 and x.code = 'BARVA' and c.name = 'Kancelář') = 25,
        'kopie roku: barva';
end $$;
reset role;
