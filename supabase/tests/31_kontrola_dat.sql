-- Testy migrace 054: noční kontrola konzistence dat (nálezy, upozornění administrátora, stav odesílání).
-- Spouští run.sh po ostatních testech (jako vlastník databáze; uživatele napodobuje request.jwt.claim.sub).
\set QUIET on

create temporary table t_k as select
    (select ur.user_id from user_roles ur join roles r on r.id = ur.role_id where r.is_admin order by ur.user_id limit 1) as admin_id;
grant select on t_k to authenticated;

-- nálezy jednoho rozpočtu (ostatní testy v databázi nechávají svá data)
create function pg_temp.kf(p_code text) returns setof text language sql as $$
    select x ->> 'check' from jsonb_array_elements(_integrity_findings()) x
     where x ->> 'budget_id' = (select id::text from budgets where year = 2096 and code = p_code)
     order by 1
$$;

-- příprava (vlastník databáze, jako administrátor): v pořádku = zdroj 1000, výdaj 800 čerpá 600 (500 ze zdroje)
select set_config('request.jwt.claim.sub', (select admin_id::text from t_k), false);
insert into years (year) values (2096);
insert into budgets (year, code, name) values (2096, 'KONTR', 'Kontrola'), (2096, 'OK', 'V pořádku');
insert into chapters (budget_id, kind, name, position)
    select id, k, n, p from budgets, (values ('income', 'Zdroje', 0), ('expense', 'Provoz', 0), ('expense', 'Akce', 1)) v(k, n, p)
     where year = 2096;
insert into chapters (budget_id, parent_id, kind, name)
    select c.budget_id, c.id, 'expense', s.n from chapters c join budgets b on b.id = c.budget_id,
           (values ('Tábor'), ('Kruh A'), ('Kruh B')) s(n)
     where b.year = 2096 and c.name = 'Akce';
insert into items (budget_id, chapter_id, name, allocated)
    select c.budget_id, c.id, 'Dotace', 1000 from chapters c join budgets b on b.id = c.budget_id where b.year = 2096 and c.name = 'Zdroje';
insert into items (budget_id, chapter_id, name, allocated, spent)
    select c.budget_id, c.id, 'Nájem', 800, 600 from chapters c join budgets b on b.id = c.budget_id where b.year = 2096 and c.name = 'Provoz';
insert into items (budget_id, chapter_id, name, allocated, spent)
    select c.budget_id, c.id, 'Strava ' || c.name, 0, 0 from chapters c join budgets b on b.id = c.budget_id
     where b.year = 2096 and c.parent_id is not null;
insert into item_spending (item_id, source_id, budget_id, amount)
    select e.id, s.id, e.budget_id, 500 from items e join items s on s.budget_id = e.budget_id and s.name = 'Dotace'
     where e.name = 'Nájem' and e.budget_id in (select id from budgets where year = 2096);

do $$ begin
    assert (select spent from items where name = 'Dotace' and budget_id = (select id from budgets where year = 2096 and code = 'OK')) = 500,
        'čerpání zdroje dopočítané';
    assert not exists (select 1 from pg_temp.kf('KONTR')) and not exists (select 1 from pg_temp.kf('OK')), 'zatím bez nálezů';
end $$;

-- první noční běh (výchozí stav ostatních testů – dál se počítají jen nové nálezy)
select set_config('request.jwt.claim.sub', '', false);
select integrity_check();
create temporary table t_mark as select coalesce((select max(id) from notify_events), 0) as m;

-- ---------------------------------------------------------------- ruční zásahy v SQL (bez triggerů a cizích klíčů)
set session_replication_role = replica;
do $$
declare
    b uuid := (select id from budgets where year = 2096 and code = 'KONTR');
begin
    -- alokace výdajů nad zdroje
    update items set allocated = 1500 where budget_id = b and name = 'Nájem';
    -- čerpání ze zdroje 700 > Vyčerpáno výdaje 600, Vyčerpáno zdroje zůstane 500, zdroj přidělil jen 650
    update item_spending set amount = 700 where budget_id = b;
    update items set allocated = 650 where budget_id = b and name = 'Dotace';
    -- podkapitola Tábor ve zdrojích pod výdajovou hlavní kapitolou
    update chapters set kind = 'income' where budget_id = b and name = 'Tábor';
    -- zacyklené podkapitoly Kruh A ↔ Kruh B
    update chapters set parent_id = (select id from chapters where budget_id = b and name = 'Kruh B') where budget_id = b and name = 'Kruh A';
    update chapters set parent_id = (select id from chapters where budget_id = b and name = 'Kruh A') where budget_id = b and name = 'Kruh B';
    -- položka v neexistující kapitole
    insert into items (budget_id, chapter_id, name, allocated, spent) values (b, gen_random_uuid(), 'Ztracená', 10, 5);
    -- čerpání výdaje z výdaje (ne ze zdroje)
    insert into item_spending (item_id, source_id, budget_id, amount)
        select (select id from items where budget_id = b and name = 'Nájem'), (select id from items where budget_id = b and name = 'Strava Kruh A'), b, 1;
end $$;
set session_replication_role = origin;

do $$
declare
    v text[] := array(select pg_temp.kf('KONTR'));
    f jsonb := (select jsonb_agg(x) from jsonb_array_elements(_integrity_findings()) x
                 where x ->> 'budget_id' = (select id::text from budgets where year = 2096 and code = 'KONTR'));
begin
    assert v @> array['allocation', 'expense_sources', 'income_spent', 'source_over', 'chapter_kind',
                      'chapter_cycle', 'item_chapter', 'chapter_sums', 'spending_link'], 'nálezy: ' || v::text;
    assert (select count(*) from unnest(v) x where x = 'chapter_cycle') = 2, 'obě zacyklené podkapitoly';
    assert not exists (select 1 from pg_temp.kf('OK')), 'rozpočet v pořádku bez nálezů';
    assert (select x ->> 'text' from jsonb_array_elements(f) x where x ->> 'check' = 'allocation')
        = 'Alokace výdajů 1 500,00 Kč přesahuje zdroje 650,00 Kč o 850,00 Kč (K rozdělení je záporné).', 'text alokace';
    -- součty kapitol: Ztracená (10/5) + položky obou zacyklených podkapitol (0/0)
    assert (select x ->> 'text' from jsonb_array_elements(f) x where x ->> 'check' = 'chapter_sums') like '3 položky (Alokováno 10,00 Kč, Vyčerpáno 5,00 Kč)%'
        or (select x ->> 'text' from jsonb_array_elements(f) x where x ->> 'check' = 'chapter_sums') like '%3 položky (Alokováno 10,00 Kč, Vyčerpáno 5,00 Kč)%',
        'text součtů: ' || (select x ->> 'text' from jsonb_array_elements(f) x where x ->> 'check' = 'chapter_sums');
    assert (select x ->> 'budget' from jsonb_array_elements(f) x limit 1) = 'Kontrola' and (select (x ->> 'year')::int from jsonb_array_elements(f) x limit 1) = 2096,
        'rozpočet a rok u nálezu';
end $$;

-- ---------------------------------------------------------------- noční běh: upozornění jen na nové nálezy
do $$
declare
    r jsonb;
begin
    r := integrity_check();
    assert (r ->> 'new_count')::int >= 9, 'nové nálezy: ' || r;
    assert (select count(*) from notify_events where type = 'integrity' and id > (select m from t_mark)) = 1, 'jedna událost';
    assert (select (data ->> 'new_count')::int from notify_events where type = 'integrity' and id > (select m from t_mark)) = (r ->> 'new_count')::int,
        'počet v události';
    assert (select jsonb_array_length(data -> 'samples') from notify_events where type = 'integrity' and id > (select m from t_mark)) = 3, 'ukázky';
    -- stejné nálezy další noc se znovu nehlásí
    r := integrity_check();
    assert (r ->> 'new_count')::int = 0, 'podruhé nic nového';
    assert (select count(*) from notify_events where type = 'integrity' and id > (select m from t_mark)) = 1, 'žádná další událost';
end $$;

-- ---------------------------------------------------------------- administrátor: stav a ruční spuštění
set role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000ff01', false);
select expect_error($q$ select integrity_run() $q$, '42501');
select expect_error($q$ select _integrity_findings() $q$, '42501');
select expect_error($q$ select integrity_check() $q$, '42501');
select expect_error($q$ select * from integrity_runs $q$, '42501');
select set_config('request.jwt.claim.sub', (select admin_id::text from t_k), false);
do $$
declare
    s jsonb;
begin
    perform integrity_run();
    s := notify_status() -> 'integrity';
    assert (s ->> 'manual')::boolean and (s ->> 'count')::int >= 9 and s ->> 'last_nightly' is not null, 'stav: ' || s;
    assert jsonb_array_length(s -> 'findings') = least((s ->> 'count')::int, 100), 'nálezy ve stavu';
    assert exists (select 1 from jsonb_array_elements(s -> 'findings') x where x ->> 'check' = 'chapter_kind'), 'nález ve stavu';
end $$;
reset role;
do $$ begin
    assert (select count(*) from notify_events where type = 'integrity' and id > (select m from t_mark)) = 1, 'ruční běh neupozorňuje';
end $$;

-- ---------------------------------------------------------------- zpráva administrátorovi
do $$
declare
    a uuid := (select admin_id from t_k);
    v_day timestamptz := ((date_trunc('day', now() at time zone 'Europe/Prague') + interval '3 days') at time zone 'Europe/Prague');
    v_e jsonb;
begin
    update app_users set notify = '{"events": {"integrity": ["email"]}, "email": {"mode": "instant"}}' where user_id = a;
    update notify_cursor set event_id = (select m from t_mark), last_email = null where user_id = a;
    perform notify_build(v_day);
    v_e := (select payload -> 'entries' from notify_outbox where user_id = a and channel = 'email' order by id desc limit 1);
    assert exists (select 1 from jsonb_array_elements(v_e) x where x ->> 't' = 'integrity' and (x ->> 'new_count')::int >= 9), 'e-mail: ' || v_e;
    -- obyčejný uživatel nález nedostane, i když si volbu uloží
    update app_users set notify = '{"events": {"integrity": ["email"]}, "email": {"mode": "instant"}}'
     where user_id = '00000000-0000-0000-0000-00000000ff01';
    update notify_cursor set event_id = (select m from t_mark), last_email = null where user_id = '00000000-0000-0000-0000-00000000ff01';
    perform notify_build(v_day + interval '1 hour');
    assert not exists (select 1 from notify_outbox o, jsonb_array_elements(o.payload -> 'entries') x
                        where o.user_id = '00000000-0000-0000-0000-00000000ff01' and x ->> 't' = 'integrity'), 'jen administrátor';
end $$;

-- úklid: poškozený rozpočet pryč (další testy ani databáze ho nepotřebují)
set session_replication_role = replica;
delete from item_spending where budget_id in (select id from budgets where year = 2096);
delete from items where budget_id in (select id from budgets where year = 2096);
delete from chapters where budget_id in (select id from budgets where year = 2096);
set session_replication_role = origin;
delete from years where year = 2096;
