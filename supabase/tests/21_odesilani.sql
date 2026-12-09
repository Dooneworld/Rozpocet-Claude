-- Testy odesílání upozornění (migrace 038): registrace funkce, vyzvednutí zpráv, denní limit, výsledek.
\set QUIET on

select set_config('request.jwt.claim.sub', (select ur.user_id::text from user_roles ur join roles r on r.id = ur.role_id where r.is_admin order by ur.user_id limit 1), false);
set role authenticated;
select expect_error($q$ select notify_register('http://evil.example/x') $q$, '22023');
select notify_register('https://abc.supabase.co/functions/v1/notify-send');
select expect_error($q$ select notify_take('email', 10, 0) $q$, '42501');
select expect_error($q$ select notify_auth('x') $q$, '42501');
select expect_error($q$ select * from notify_config $q$, '42501');
do $$ begin assert (select count(*) from login_settings()) = 1 and not (select password_reset from login_settings()), 'obnova hesla vypnutá'; end $$;
reset role;
-- běžný uživatel adresu nezmění
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000c', false);
set role authenticated;
select expect_error($q$ select notify_register('https://abc.supabase.co/functions/v1/notify-send') $q$, '42501');
-- zkušební upozornění: jen jednou za minutu
select notify_test('email');
select expect_error($q$ select notify_test('email') $q$, 'RB400');
select expect_error($q$ select notify_test('sms') $q$, '22023');
reset role;
do $$ begin
    assert (select count(*) from notify_outbox where payload ->> 'test' = 'true' and user_id = '00000000-0000-0000-0000-00000000000c') = 1, 'zkušební zpráva';
end $$;
select set_config('request.jwt.claim.sub', '', false);

do $$
declare
    u uuid := (select user_id from app_users order by user_id limit 1);
    r record;
    n int;
begin
    assert (select endpoint from notify_config) = 'https://abc.supabase.co/functions/v1/notify-send', 'adresa zapsaná';
    assert length((select secret from notify_config)) = 64, 'tajný klíč';
    assert notify_auth((select secret from notify_config)) and not notify_auth('') and not notify_auth('spatne'), 'ověření klíče';

    delete from notify_outbox where true;
    insert into notify_outbox (user_id, channel, payload) select u, 'email', jsonb_build_object('entries', '[]'::jsonb, 'n', g) from generate_series(1, 5) g;
    insert into notify_outbox (user_id, channel, payload, created_at) values (u, 'email', '{}', now() - interval '4 days');
    -- denní limit 3, už odeslané dnes: 1
    insert into notify_outbox (user_id, channel, payload, sent_at) values (u, 'email', '{}', now());
    select count(*) into n from notify_take('email', 50, 3);
    assert n = 2, 'limit 3 − 1 odeslaný = 2: ' || n;
    assert (select last_error from notify_outbox where created_at < now() - interval '3 days') like 'neodesláno%', 'stará zahozena';
    -- rozpracované se znovu nevydají
    select count(*) into n from notify_take('email', 50, 0);
    assert n = 3, 'zbývající 3 bez limitu: ' || n;
    select count(*) into n from notify_take('email', 50, 0);
    assert n = 0, 'nic dalšího';
    -- výsledek: odesláno, chyba k opakování, trvalá chyba
    perform notify_done(id) from notify_outbox where payload ->> 'n' = '1';
    perform notify_done(id, 'dočasná chyba') from notify_outbox where payload ->> 'n' = '2';
    perform notify_done(id, 'neplatná adresa', false) from notify_outbox where payload ->> 'n' = '3';
    assert (select sent_at is not null and last_error is null from notify_outbox where payload ->> 'n' = '1'), 'odesláno';
    assert (select sent_at is null and claimed_at is null from notify_outbox where payload ->> 'n' = '2'), 'zkusí se znovu';
    assert (select sent_at is not null and attempts = 5 from notify_outbox where payload ->> 'n' = '3'), 'trvalá chyba';
    select * into r from notify_take('email', 50, 0) limit 1;
    assert r.payload ->> 'n' = '2' and r.email <> '' and r.org_name <> '', 'znovu vydaná zpráva s e-mailem a názvem organizace';
    -- tick bez pg_net: zprávy připraví, volání funkce přeskočí jen bez adresy
    update notify_config set endpoint = '' where id;
    perform notify_tick();
    delete from notify_outbox where true;
end $$;
