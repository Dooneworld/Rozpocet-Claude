-- Testy upozornění (migrace 037): události, výběr podle nastavení a oprávnění, souhrn v nastavený čas.
-- Spouští run.sh po 10_tests.sql (jako vlastník databáze; uživatele napodobuje request.jwt.claim.sub).
\set QUIET on

insert into auth.users (id, email) values ('00000000-0000-0000-0000-00000000ff01', 'notif@example.org');
create temporary table t_ids as select
    (select ur.user_id from user_roles ur join roles r on r.id = ur.role_id where r.is_admin order by ur.user_id limit 1) as admin_id,
    '00000000-0000-0000-0000-00000000ff01'::uuid as user_id;
grant select on t_ids to authenticated;

-- příprava jako administrátor: rok, rozpočty NOTIF (uživatel čte) a JINY (nevidí)
select set_config('request.jwt.claim.sub', (select admin_id::text from t_ids), false);
insert into roles (name, position) values ('Notif role', 50);
insert into role_permissions (role_id, budget_code, access) select id, 'NOTIF', 'read' from roles where name = 'Notif role';
insert into user_roles (user_id, role_id) select (select user_id from t_ids), id from roles where name = 'Notif role';
insert into years (year) values (2080);
insert into budgets (year, code, name) values (2080, 'NOTIF', 'Sledovaný'), (2080, 'JINY', 'Jiný');
insert into chapters (budget_id, kind, name, position)
    select id, k, n, 0 from budgets, (values ('income', 'Zdroje'), ('expense', 'Výdaje')) v(k, n) where year = 2080;
insert into items (budget_id, chapter_id, name, allocated)
    select c.budget_id, c.id, 'Dotace', 100000 from chapters c join budgets b on b.id = c.budget_id
    where b.year = 2080 and c.kind = 'income';
insert into items (budget_id, chapter_id, name, allocated, spent)
    select c.budget_id, c.id, 'Cestovné', 1000, 0 from chapters c join budgets b on b.id = c.budget_id
    where b.year = 2080 and c.kind = 'expense';

-- nastavení: uživatel (e-mail ihned, push jen čerpání), administrátor (souhrn v 7:00, všechny rozpočty)
select set_config('request.jwt.claim.sub', (select user_id::text from t_ids), false);
set role authenticated;
select set_my_notify('{"events": {"changes": ["email"], "spending": ["push"], "new": ["email"], "rights": ["email"], "backup": ["email"]},
                       "follow": {"budgets": ["NOTIF"]}, "thresholds": [80, 100], "email": {"mode": "instant"}}');
select expect_error($q$ select set_my_notify('[]') $q$, '22023');
select expect_error($q$ select notify_build() $q$, '42501');
select expect_error($q$ select * from notify_outbox $q$, '42501');
reset role;
select set_config('request.jwt.claim.sub', (select admin_id::text from t_ids), false);
select set_my_notify('{"events": {"changes": ["email"], "backup": ["email", "push"]}, "follow": {"all": true},
                       "email": {"mode": "digest", "time": "07:00", "days": [1,2,3,4,5,6,7]}}');
do $$ begin
    assert (select count(*) from notify_cursor where user_id in (select user_id from t_ids union select admin_id from t_ids)) = 4,
        'ukazatele e-mail + push pro oba';
end $$;
-- push jen pro uživatele s přihlášeným zařízením (migrace 039)
do $$ begin
    if to_regclass('public.push_subscriptions') is not null then
        insert into push_subscriptions (endpoint, user_id, p256dh, auth)
        select 'https://push.example/' || x, x, repeat('A', 87), repeat('B', 22) from (
            select user_id x from t_ids union select admin_id from t_ids) u;
    end if;
end $$;
-- dosavadní události (příprava) se neposílají
update notify_cursor set change_id = (select max(id) from change_log), event_id = (select max(id) from notify_events) where true;
create temporary table t_mark as select (select max(id) from notify_events) as m;

-- ---------------------------------------------------------------- události
-- administrátor mění sledovaný rozpočet: čerpání 0 → 85 % → 100 %, poznámka
update items set spent = 850 where name = 'Cestovné' and budget_id = (select id from budgets where code = 'NOTIF' and year = 2080);
update items set spent = 1000, note = 'hotovo' where name = 'Cestovné' and budget_id = (select id from budgets where code = 'NOTIF' and year = 2080);
-- změna v rozpočtu, který uživatel nevidí ani nesleduje
update items set allocated = 900 where name = 'Cestovné' and budget_id = (select id from budgets where code = 'JINY');
update items set spent = 900 where name = 'Cestovné' and budget_id = (select id from budgets where code = 'JINY');
-- nový rok (bez rozpočtů) a nový rozpočet, který uživatel nevidí
insert into years (year) values (2081);
insert into budgets (year, code, name) values (2081, 'JINY', 'Jiný');
-- změna oprávnění role uživatele
update role_permissions set access = 'edit' where budget_code = 'NOTIF';
update role_permissions set access = 'read' where budget_code = 'NOTIF';
-- neúspěšná záloha (jen administrátor)
reset role;
select set_config('request.jwt.claim.sub', '', false);
select notify_backup_failed('https://github.com/example/runs/1');

do $$ begin
    assert (select count(*) from notify_events where type = 'spending' and id > (select m from t_mark)) = 3, 'tři zvýšení čerpání (2× NOTIF, 1× JINY)';
    assert (select count(*) from notify_events where type = 'new_year' and id > (select m from t_mark)) = 1, 'nový rok';
    assert (select count(*) from notify_events where type = 'new_budget' and id > (select m from t_mark)) = 1, 'nový rozpočet';
    assert (select count(*) from notify_events where type = 'rights' and id > (select m from t_mark)) = 0, 'role a oprávnění se nehlásí (migrace 039)';
    assert (select actor_label from notify_events where type = 'new_year' and id > (select m from t_mark)) <> '', 'kdo založil rok';
end $$;

-- ---------------------------------------------------------------- příprava zpráv
-- „teď“ = za minutu (zpracovávají se jen záznamy starší 20 s); v 6:00 ještě není čas souhrnu administrátora
do $$
declare
    v_n int;
    v_e jsonb;
    v_p jsonb;
    u uuid := (select user_id from t_ids);
    a uuid := (select admin_id from t_ids);
    v_day timestamptz := ((date_trunc('day', now() at time zone 'Europe/Prague') + interval '1 day') at time zone 'Europe/Prague');
begin
    v_n := notify_build(v_day + interval '6 hours');
    assert current_setting('request.jwt.claim.sub', true) = '', 'přihlášení se po běhu vrátí';
    v_e := (select payload -> 'entries' from notify_outbox where user_id = u and channel = 'email');
    v_p := (select payload -> 'entries' from notify_outbox where user_id = u and channel = 'push');
    assert v_n = 3, 'uživatel e-mail a push, administrátor push (záloha), e-mail čeká na souhrn: ' || v_n;
    assert (select payload -> 'entries' -> 0 ->> 't' from notify_outbox where user_id = a and channel = 'push') = 'backup', 'push zálohy hned';
    assert not exists (select 1 from notify_outbox where user_id = a and channel = 'email'), 'souhrn ještě ne';
    -- e-mail: změny NOTIF (2× čerpání, poznámka), nový rok, 2× práva; ne JINY, ne nový rozpočet JINY, ne záloha
    assert (select count(*) from jsonb_array_elements(v_e) x where x ->> 't' = 'change') = 3, 'změny: ' || v_e;
    assert not exists (select 1 from jsonb_array_elements(v_e) x where x ->> 'budget' = 'Jiný'), 'nevidí JINY';
    assert (select count(*) from jsonb_array_elements(v_e) x where x ->> 't' = 'new_year') = 1, 'nový rok';
    assert not exists (select 1 from jsonb_array_elements(v_e) x where x ->> 't' in ('new_budget', 'backup', 'spending')), 'jen přihlášené typy';
    assert not exists (select 1 from jsonb_array_elements(v_e) x where x ->> 't' = 'rights'), 'práva se nehlásí';
    assert (select x ->> 'actor' from jsonb_array_elements(v_e) x where x ->> 't' = 'change' limit 1) <> '', 'kdo změnil';
    -- push: čerpání přes 80 a 100 %
    assert jsonb_array_length(v_p) = 2, 'push: ' || v_p;
    assert (select string_agg(x ->> 'threshold', ',' order by (x ->> 'threshold')::numeric) from jsonb_array_elements(v_p) x) = '80,100', 'prahy: ' || v_p;
    -- znovu nic
    assert notify_build(v_day + interval '6 hours 1 minute') = 0, 'podruhé se nic neposílá';
    -- „ihned“ nejvýš jednou za 10 minut: změna v 6:02 počká do 6:10
    update notify_cursor set change_id = (select max(c.id) - 1 from change_log c join budgets b on b.id = c.budget_id where b.code = 'NOTIF') where user_id = u and channel = 'email';
    assert notify_build(v_day + interval '6 hours 5 minutes') = 0, 'ještě ne (10 minut)';
    assert notify_build(v_day + interval '6 hours 11 minutes') = 1, 'po 10 minutách sloučeně';
    delete from notify_outbox where user_id = u and channel = 'email' and id > (select min(id) from notify_outbox where user_id = u and channel = 'email');

    -- 7:30: souhrn administrátora jen se zálohou (vlastní změny se nehlásí)
    assert notify_build(v_day + interval '7 hours 30 minutes') = 1, 'souhrn administrátora';
    v_e := (select payload -> 'entries' from notify_outbox where user_id = a and channel = 'email');
    assert jsonb_array_length(v_e) = 1 and v_e -> 0 ->> 't' = 'backup', 'souhrn: ' || v_e;
    assert (select digest from notify_outbox where user_id = a and channel = 'email'), 'označen jako souhrn';
    assert notify_build(v_day + interval '7 hours 45 minutes') = 0, 'další souhrn až zítra';
end $$;

-- skrytý sloupec (podrobná práva role): změna poznámky se uživateli nehlásí
select set_config('request.jwt.claim.sub', (select admin_id::text from t_ids), false);
insert into role_chapter_rights (role_id, chapter_id, budget_id, hidden)
    select r.id, c.id, c.budget_id, '{note}' from roles r, chapters c join budgets b on b.id = c.budget_id
    where r.name = 'Notif role' and b.code = 'NOTIF' and b.year = 2080 and c.kind = 'expense';
update items set note = 'tajné' where name = 'Cestovné' and budget_id = (select id from budgets where code = 'NOTIF' and year = 2080);
select set_config('request.jwt.claim.sub', '', false);
do $$
declare
    u uuid := (select user_id from t_ids);
    v_e jsonb;
    v_day timestamptz := ((date_trunc('day', now() at time zone 'Europe/Prague') + interval '1 day') at time zone 'Europe/Prague');
begin
    delete from notify_outbox where true;
    perform notify_build(v_day + interval '8 hours');
    v_e := (select payload -> 'entries' from notify_outbox where user_id = u and channel = 'email');
    assert v_e is null, 'skrytá poznámka se nehlásí: ' || v_e;
    -- zablokovaný uživatel
    update notify_cursor set change_id = 0, event_id = 0 where user_id = u;
    update app_users set blocked_at = now() where user_id = u;
    delete from notify_outbox where true;
    perform notify_build(v_day + interval '8 hours 1 minute');
    assert not exists (select 1 from notify_outbox where user_id = u), 'zablokovaný nic nedostane';
end $$;

delete from years where year in (2080, 2081);
