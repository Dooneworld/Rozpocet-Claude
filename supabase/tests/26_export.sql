-- Testy migrace 044: tisk / PDF a export do Excelu v historii změn.
\set QUIET on

-- příprava (vlastník databáze): uživatel ff02 čte jen rozpočet NOTIF roku 2082, JINY nevidí
insert into auth.users (id, email) values ('00000000-0000-0000-0000-00000000ff02', 'export@example.org');
insert into roles (name, position) values ('Export role', 51);
insert into role_permissions (role_id, budget_code, access) select id, 'NOTIF', 'read' from roles where name = 'Export role';
insert into user_roles (user_id, role_id) select '00000000-0000-0000-0000-00000000ff02', id from roles where name = 'Export role';
insert into years (year) values (2082);
insert into budgets (year, code, name) values (2082, 'NOTIF', 'Sledovaný'), (2082, 'JINY', 'Jiný');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000ff02', false);
set role authenticated;
do $$
declare
    v_notif uuid := (select id from budgets where code = 'NOTIF' and year = 2082);
    v_jiny uuid := '00000000-0000-0000-0000-000000000000';
begin
    assert log_export(array[v_notif], 'print', 'budget') = 1, 'tisk jednoho rozpočtu';
end $$;
reset role;
do $$
declare
    v_notif uuid := (select id from budgets where code = 'NOTIF' and year = 2082);
begin
    assert (select count(*) from change_log where budget_id = v_notif and action = 'export' and entity = 'budget'
            and field = 'export:print' and detail = 'budget' and entity_id = v_notif and entity_name = 'Sledovaný'
            and user_id = '00000000-0000-0000-0000-00000000ff02') = 1, 'záznam v historii';
end $$;
-- rozpočet, který uživatel nevidí, se nezapíše
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000ff02', false);
set role authenticated;
create temporary table t_exp as select log_export((select array_agg(id) from budgets where year = 2082), 'xlsx', 'year') as n;
reset role;
do $$ begin
    assert (select n from t_exp) = 1, 'celý rok: jen čitelné rozpočty';
    assert not exists (select 1 from change_log c join budgets b on b.id = c.budget_id where b.code = 'JINY' and c.action = 'export'), 'JINY bez záznamu';
    assert public._notify_hidden(null, 'export:print'), 'export se neposílá';
    assert not public._notify_hidden(null, 'note'), 'poznámka se posílá';
end $$;
set role authenticated;
select expect_error($q$ select log_export(null, 'csv', 'budget') $q$, '22023');
select expect_error($q$ select log_export(null, 'print', 'all') $q$, '22023');
select set_config('request.jwt.claim.sub', '', false);
select expect_error($q$ select log_export(null, 'print', 'budget') $q$, '42501');
reset role;

delete from years where year = 2082;
delete from user_roles where role_id in (select id from roles where name = 'Export role');
delete from roles where name = 'Export role';

-- migrace 051: záznamy o exportu vidí jen administrátor
insert into auth.users (id, email) values ('00000000-0000-0000-0000-00000000ff0e', 'export2@example.org');
insert into roles (name, position) values ('Export role 2', 52);
insert into role_permissions (role_id, budget_code, access) select id, 'EXP2', 'read' from roles where name = 'Export role 2';
insert into user_roles (user_id, role_id) select '00000000-0000-0000-0000-00000000ff0e', id from roles where name = 'Export role 2';
insert into years (year) values (2088);
insert into budgets (year, code, name) values (2088, 'EXP2', 'Export');
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000ff0e', false);
set role authenticated;
do $$
declare v uuid := (select id from budgets where code = 'EXP2' and year = 2088);
begin
    assert log_export(array[v], 'print', 'budget') = 1, 'zápis jde i bez admina';
    assert not exists (select 1 from change_log where budget_id = v and action = 'export'), 'běžný uživatel export nevidí';
end $$;
reset role;
select set_config('request.jwt.claim.sub', (select ur.user_id::text from user_roles ur join roles r on r.id = ur.role_id where r.is_admin order by ur.user_id limit 1), false);
set role authenticated;
do $$ begin
    assert exists (select 1 from change_log c join budgets b on b.id = c.budget_id where b.code = 'EXP2' and c.action = 'export'), 'administrátor export vidí';
end $$;
reset role;
select set_config('request.jwt.claim.sub', '', false);
delete from years where year = 2088;
delete from user_roles where role_id in (select id from roles where name = 'Export role 2');
delete from roles where name = 'Export role 2';
