-- Testy migrace 055: zálohy smazaných položek a kapitol, budget_history_state() pro stav rozpočtu k datu.
\set QUIET on

-- příprava (vlastník databáze): ff10 čte rozpočet KDATU bez náhledu čerpání, JINY nevidí
insert into auth.users (id, email) values ('00000000-0000-0000-0000-00000000ff10', 'kdatu@example.org');
insert into roles (name, position) values ('K datu čtení', 70);
insert into role_permissions (role_id, budget_code, access) select id, 'KDATU', 'read' from roles where name = 'K datu čtení';
insert into user_roles (user_id, role_id) select '00000000-0000-0000-0000-00000000ff10', id from roles where name = 'K datu čtení';
insert into years (year) values (2093);
insert into budgets (year, code, name) values (2093, 'KDATU', 'K datu'), (2093, 'JINY', 'Jiný');

-- administrátor: zdroj, výdaje s čerpáním ze zdroje, pak smaže položku a kapitolu
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
do $$
declare
    b uuid := (select id from budgets where year = 2093 and code = 'KDATU');
    inc uuid; src uuid; e uuid; s uuid; x uuid; y uuid; z uuid;
begin
    inc := (add_chapter(b, 'income', null, 'Zdroje')).id;
    src := (add_item(inc, null, 'Dotace', 10000, 0)).id;
    e := (add_chapter(b, 'expense', null, 'Provoz')).id;
    s := (add_chapter(b, 'expense', e, 'Kancelář')).id;
    x := (add_item(e, null, 'Nájem', 1000, 0)).id;
    y := (add_item(s, null, 'Papír', 200, 0)).id;
    z := (add_item(s, null, 'Toner', 300, 0)).id;
    perform save_item(x, (select version from items where id = x), 'Nájem', 1000, 600, 'pozn', '{}', jsonb_build_object(src::text, 600));
    perform save_item(y, (select version from items where id = y), 'Papír', 200, 150, '', '{}', jsonb_build_object(src::text, 150));
    assert (select spent from items where id = src) = 750, 'zdroj vyčerpáno 750';
end $$;
reset role;
-- okamžik „k datu“ (vše výše je před ním)
create temporary table t_at as select clock_timestamp() as at;
grant select on t_at to authenticated;
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
do $$
declare
    b uuid := (select id from budgets where year = 2093 and code = 'KDATU');
    x uuid := (select id from items where budget_id = b and name = 'Nájem');
    s uuid := (select id from chapters where budget_id = b and name = 'Kancelář');
begin
    perform delete_item(x, (select version from items where id = x));
    perform delete_chapter(s, (select version from chapters where id = s));
    assert (select spent from items where budget_id = b and name = 'Dotace') = 0, 'zdroj po smazání 0';
end $$;
reset role;
do $$
declare
    b uuid := (select id from budgets where year = 2093 and code = 'KDATU');
    di jsonb; dc jsonb;
begin
    select s.data into di from change_log c join change_log_snapshot s on s.log_id = c.id
        where c.budget_id = b and c.entity = 'item' and c.action = 'delete';
    assert di ->> 'name' = 'Nájem' and (di ->> 'allocated')::numeric = 1000 and (di ->> 'spent')::numeric = 600
        and di ->> 'note' = 'pozn', 'záloha položky';
    assert (di -> 'sources' ->> (select id::text from items where name = 'Dotace' and budget_id = b))::numeric = 600, 'záloha čerpání po zdrojích';
    select s.data into dc from change_log c join change_log_snapshot s on s.log_id = c.id
        where c.budget_id = b and c.entity = 'chapter' and c.action = 'delete';
    assert jsonb_array_length(dc -> 'chapters') = 1 and jsonb_array_length(dc -> 'items') = 2, 'záloha kapitoly s obsahem';
    assert (select count(*) from change_log where budget_id = b and action = 'delete') = 2, 'jen dva záznamy smazání';
    assert (select count(*) from change_log_snapshot) >= 2, 'zálohy uloženy';
end $$;

-- čtenář bez náhledu čerpání: stav k datu i posun čerpání zdroje, bez rozpadu po zdrojích
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000ff10', false);
set role authenticated;
do $$
declare
    b uuid := (select id from budgets where year = 2093 and code = 'KDATU');
    st jsonb;
    src text;
begin
    perform expect_error('select * from change_log_snapshot', '42501');
    st := budget_history_state(b, (select at from t_at));
    src := (select id::text from items where budget_id = b and name = 'Dotace');
    assert (st -> 'shift' ->> src)::numeric = -750, 'posun čerpání zdroje ' || coalesce(st ->> 'shift', 'null');
    assert st ->> 'created_at' is not null, 'vznik rozpočtu';
    assert jsonb_array_length(st -> 'entries') > 0, 'záznamy';
    assert not exists (select 1 from jsonb_array_elements(st -> 'entries') e where e ->> 'field' like 'source:%'), 'bez rozpadu čerpání';
    assert not exists (select 1 from jsonb_array_elements(st -> 'entries') e where e -> 'snapshot' ? 'sources'
        or exists (select 1 from jsonb_array_elements(coalesce(e -> 'snapshot' -> 'items', '[]')) i where i ? 'sources')), 'zálohy bez rozpadu';
    assert exists (select 1 from jsonb_array_elements(st -> 'entries') e
        where e ->> 'action' = 'delete' and e ->> 'entity' = 'item' and (e -> 'snapshot' ->> 'allocated')::numeric = 1000), 'záloha položky ve výstupu';
    perform expect_error(format('select budget_history_state(%L, now())', (select id from budgets where year = 2093 and code = 'JINY')), '42501');
end $$;
reset role;
-- administrátor vidí i rozpad čerpání
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000a', false);
set role authenticated;
do $$
declare
    st jsonb := budget_history_state((select id from budgets where year = 2093 and code = 'KDATU'), (select at from t_at));
begin
    assert exists (select 1 from jsonb_array_elements(st -> 'entries') e where e ->> 'field' like 'source:%'), 'admin vidí rozpad';
end $$;
reset role;

-- smazání celého rozpočtu nic nezálohuje a projde
do $$
declare n int := (select count(*) from change_log_snapshot);
begin
    delete from budgets where year = 2093;
    assert (select count(*) from change_log_snapshot) < n, 'zálohy se smažou s historií';
end $$;
delete from years where year = 2093;
delete from user_roles where role_id in (select id from roles where name = 'K datu čtení');
delete from roles where name = 'K datu čtení';
