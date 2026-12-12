-- Testy migrace 045: odkazy na rozpočet a položku (link_target, id ve zprávách upozornění).
\set QUIET on

-- příprava (vlastník databáze): uživatel ff03 čte jen rozpočet ODKAZ roku 2083, CIZI nevidí
insert into auth.users (id, email) values ('00000000-0000-0000-0000-00000000ff03', 'odkaz@example.org');
insert into roles (name, position) values ('Odkaz role', 52);
insert into role_permissions (role_id, budget_code, access) select id, 'ODKAZ', 'read' from roles where name = 'Odkaz role';
insert into user_roles (user_id, role_id) select '00000000-0000-0000-0000-00000000ff03', id from roles where name = 'Odkaz role';
insert into years (year) values (2083);
insert into budgets (year, code, name) values (2083, 'ODKAZ', 'Viditelný'), (2083, 'CIZI', 'Cizí');
insert into chapters (budget_id, kind, name, position)
    select id, 'expense', 'Výdaje', 0 from budgets where year = 2083;
insert into items (budget_id, chapter_id, name, allocated)
    select c.budget_id, c.id, 'Nájem', 0 from chapters c join budgets b on b.id = c.budget_id where b.year = 2083;
create temporary table t_link as select
    (select id from budgets where year = 2083 and code = 'ODKAZ') as own,
    (select id from budgets where year = 2083 and code = 'CIZI') as other;
grant select on t_link to authenticated;

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000ff03', false);
set role authenticated;
do $$
declare
    r jsonb;
begin
    r := link_target((select own from t_link));
    assert r ->> 'status' = 'ok' and (r ->> 'year')::int = 2083 and r ->> 'code' = 'ODKAZ', 'čitelný rozpočet: ' || r::text;
    r := link_target((select other from t_link));
    assert r = '{"status": "denied"}'::jsonb, 'cizí rozpočet nic neprozradí: ' || r::text;
    r := link_target('00000000-0000-0000-0000-0000000000aa');
    assert r = '{"status": "missing"}'::jsonb, 'smazaný rozpočet: ' || r::text;
end $$;
select set_config('request.jwt.claim.sub', '', false);
select expect_error($q$ select link_target(null) $q$, '42501');
reset role;
set role anon;
select expect_error($q$ select link_target(null) $q$, '42501');
reset role;

-- změna a událost ve zprávě upozornění nesou id pro odkaz
do $$
declare
    c public.change_log;
    b public.budgets;
    e jsonb;
    v_item uuid := (select i.id from items i join budgets x on x.id = i.budget_id where x.code = 'ODKAZ' and x.year = 2083);
begin
    perform set_config('request.jwt.claim.sub', (select ur.user_id::text from user_roles ur join roles r on r.id = ur.role_id
                                                 where r.is_admin order by ur.user_id limit 1), true);
    update items set name = 'Nájem a energie' where id = v_item;
    select * into c from change_log where entity_id = v_item order by id desc limit 1;
    select * into b from budgets where id = c.budget_id;
    e := public._notify_change_entry(c, b);
    assert e ->> 'budget_id' = b.id::text and e ->> 'entity_id' = v_item::text
        and e ->> 'chapter_id' = (select chapter_id::text from items where id = v_item), 'změna nese id: ' || e::text;
    perform public._notify_event('new_budget', b.id, null, null, null, jsonb_build_object('year', 2083, 'name', 'X'));
    assert (select data ->> 'budget_id' from notify_events order by id desc limit 1) = b.id::text, 'událost nese budget_id';
    perform public._notify_event('new_year', null, null, null, null, jsonb_build_object('year', 2083));
    assert not (select data ? 'budget_id' from notify_events order by id desc limit 1), 'nový rok bez rozpočtu';
    delete from notify_events where data ->> 'year' = '2083';
end $$;

delete from years where year = 2083;
delete from user_roles where role_id in (select id from roles where name = 'Odkaz role');
delete from roles where name = 'Odkaz role';
