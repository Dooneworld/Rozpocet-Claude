-- Testy migrace 056: hlídání limitů bezplatných plánů (měření, upozornění při 80 %, úklid fronty).
\set QUIET on

create temporary table t_l as select
    (select ur.user_id from user_roles ur join roles r on r.id = ur.role_id where r.is_admin order by ur.user_id limit 1) as admin_id,
    (select u.user_id from app_users u where not exists (
        select 1 from user_roles ur join roles r on r.id = ur.role_id where ur.user_id = u.user_id and r.is_admin)
     order by u.user_id limit 1) as user_id,
    coalesce((select max(id) from notify_events), 0) as mark;
grant select on t_l to authenticated;

do $$
declare
    s jsonb := usage_stats();
begin
    assert s ->> 'env' = 'prod', 'bez only_test je to ostrá databáze';
    assert (s ->> 'db_bytes')::bigint > 0 and (s ->> 'history_bytes')::bigint > 0, 'velikosti změřené';
    assert s ->> 'day' = to_char(now() at time zone 'UTC', 'YYYY-MM-DD'), 'den v UTC';
end $$;

-- pod limitem: nic se nehlásí
select limits_record('prod', true, jsonb_build_object('db_bytes', 100 * 1048576, 'emails_today', 10, 'day', to_char(now() at time zone 'UTC', 'YYYY-MM-DD')));
select limits_record('test', true, jsonb_build_object('db_bytes', 50 * 1048576, 'emails_today', 5, 'day', to_char(now() at time zone 'UTC', 'YYYY-MM-DD')), null, 'ACTIVE_HEALTHY');
do $$ begin
    assert jsonb_array_length(limits_check()) = 0, 'pod 80 % nic';
    assert not exists (select 1 from notify_events where type = 'limits'), 'žádná událost';
end $$;

-- ostrá 410 MB (82 %), e-maily 200 + 45 = 245 (82 %), testovací uspaná
select limits_record('prod', true, jsonb_build_object('db_bytes', 410 * 1048576, 'emails_today', 200, 'day', to_char(now() at time zone 'UTC', 'YYYY-MM-DD')));
select limits_record('test', true, jsonb_build_object('db_bytes', 60 * 1048576, 'emails_today', 45, 'day', to_char(now() at time zone 'UTC', 'YYYY-MM-DD')));
do $$
declare
    v jsonb := limits_check();
    e jsonb;
begin
    assert (select array_agg(x ->> 'key' order by x ->> 'key') from jsonb_array_elements(v) x)
         = array['db:prod', 'email:' || to_char(now() at time zone 'UTC', 'YYYY-MM-DD')], 'databáze a e-maily: ' || v::text;
    select data into e from notify_events where type = 'limits' order by id desc limit 1;
    assert jsonb_array_length(e -> 'items') = 2, 'jedna událost se dvěma hlášeními';
    assert (e -> 'items' ->> 0) like '%410 MB z 500 MB (82 %)%' or (e -> 'items' ->> 1) like '%410 MB z 500 MB (82 %)%', e::text;
    -- opakovaně se nehlásí
    assert jsonb_array_length(limits_check()) = 0, 'podruhé nic';
    assert (select count(*) from notify_events where type = 'limits') = 1, 'stále jedna událost';
end $$;

-- testovací neodpovídá → hlásí se uspání; Brevo číslo má přednost před součtem fronty
select limits_record('test', false, '{}'::jsonb, 'connection refused', 'INACTIVE');
select limits_record('prod', true, jsonb_build_object('db_bytes', 410 * 1048576, 'emails_today', 1, 'brevo_today', 20, 'day', to_char(now() at time zone 'UTC', 'YYYY-MM-DD')));
do $$
declare
    v jsonb := limits_check();
begin
    assert jsonb_array_length(v) = 1 and v -> 0 ->> 'key' = 'test_down', 'uspaná testovací: ' || v::text;
    assert v -> 0 ->> 'text' like '%INACTIVE%', 'se stavem projektu';
end $$;

-- staré měření (víc než 3 h) se nevyhodnocuje
update limits_measurements set at = now() - interval '4 hours';
delete from limits_alerts;
do $$ begin
    assert jsonb_array_length(limits_check()) = 0, 'staré měření nic nehlásí';
end $$;

-- administrátor: stav a úklid fronty; ostatní nesmí
insert into notify_outbox (user_id, channel, payload, created_at, sent_at)
    select admin_id, 'email', '{}'::jsonb, now() - interval '10 days', now() - interval '10 days' from t_l;
insert into notify_outbox (user_id, channel, payload, created_at, attempts, last_error)
    select admin_id, 'email', '{}'::jsonb, now() - interval '10 days', 0, null from t_l;   -- neodeslaná, zůstane
insert into notify_outbox (user_id, channel, payload, created_at, sent_at)
    select admin_id, 'email', '{}'::jsonb, now() - interval '1 day', now() - interval '1 day' from t_l;  -- novější, zůstane

set role authenticated;
select set_config('request.jwt.claim.sub', (select user_id::text from t_l), false);
do $$ begin
    begin
        perform limits_status();
        assert false, 'běžný uživatel stav limitů nevidí';
    exception when insufficient_privilege then null;
    end;
    begin
        perform limits_purge_outbox(7);
        assert false, 'běžný uživatel frontu nečistí';
    exception when insufficient_privilege then null;
    end;
    begin
        perform usage_stats();
        assert false, 'usage_stats jen pro vlastníka';
    exception when insufficient_privilege then null;
    end;
end $$;
select set_config('request.jwt.claim.sub', (select admin_id::text from t_l), false);
do $$
declare
    s jsonb := limits_status();
    n int;
begin
    assert s -> 'live' ->> 'env' = 'prod' and s -> 'last' -> 'test' ->> 'status' = 'INACTIVE', s::text;
    assert (s -> 'limits' ->> 'emails')::int = 300, 'limity';
    assert (s -> 'live' ->> 'outbox_purgeable')::int >= 1, 'nabídne úklid';
    n := limits_purge_outbox(7);
    assert n >= 1, 'smazáno';
end $$;
reset role;
select set_config('request.jwt.claim.sub', '', false);
do $$ begin
    assert exists (select 1 from notify_outbox where sent_at is null and created_at < now() - interval '9 days'), 'neodeslaná zůstala';
    assert exists (select 1 from notify_outbox where sent_at > now() - interval '2 days'), 'novější zůstala';
    assert not exists (select 1 from notify_outbox where sent_at < now() - interval '9 days'), 'stará odeslaná smazána';
end $$;

-- upozornění 'limits' se do zprávy dostane jen administrátorovi
-- (migrace volbu zapíná existujícím administrátorům; v testu účty vznikají až po migracích)
update app_users set notify = '{"events": {"limits": ["email"]}}'::jsonb where user_id in (select user_id from t_l union select admin_id from t_l);
delete from limits_alerts;
update limits_measurements set at = now();
delete from notify_cursor;
select notify_build(now() - interval '1 hour');  -- založí kurzory
select limits_check();
select notify_build(now() + interval '1 hour');
do $$ begin
    assert exists (select 1 from notify_outbox o, jsonb_array_elements(o.payload -> 'entries') e
                    where o.user_id = (select admin_id from t_l) and e ->> 't' = 'limits'), 'admin dostal zprávu';
    assert not exists (select 1 from notify_outbox o, jsonb_array_elements(o.payload -> 'entries') e
                        where o.user_id = (select user_id from t_l) and e ->> 't' = 'limits'), 'běžný uživatel ne';
end $$;

-- úklid po testu
delete from notify_outbox where payload -> 'entries' @> '[{"t": "limits"}]' or payload = '{}'::jsonb;
delete from limits_measurements;
delete from limits_alerts;
\echo '✓ limity bezplatných plánů'
