-- Testy migrace 042: počty odeslaných e-mailů, vymazání chyb, úklid starých zpráv.
\set QUIET on

do $$
declare
    u uuid := (select user_id from app_users order by user_id limit 1);
begin
    delete from notify_outbox where true;
    -- odeslané dnes 2, minulý měsíc 1, chybné dnes 1 (nepočítá se)
    insert into notify_outbox (user_id, channel, payload, sent_at) values
        (u, 'email', '{"n":1}', now()), (u, 'email', '{"n":2}', now()),
        (u, 'email', '{"n":3}', date_trunc('month', now()) - interval '2 days'),
        (u, 'push', '{"n":4}', now());
    insert into notify_outbox (user_id, channel, payload) values (u, 'email', '{"n":5}');
    perform notify_done(id, 'neplatná adresa', false) from notify_outbox where payload ->> 'n' = '5';
    assert (select error_at is not null from notify_outbox where payload ->> 'n' = '5'), 'čas chyby';
    -- stará vyřízená zpráva se při dalším notify_done smaže, čekající zůstane
    insert into notify_outbox (user_id, channel, payload, created_at, sent_at) values (u, 'email', '{"n":6}', now() - interval '61 days', now() - interval '61 days');
    insert into notify_outbox (user_id, channel, payload, created_at) values (u, 'email', '{"n":7}', now() - interval '61 days');
    perform notify_done(id) from notify_outbox where payload ->> 'n' = '1';
    assert not exists (select 1 from notify_outbox where payload ->> 'n' = '6'), 'stará smazána';
    assert exists (select 1 from notify_outbox where payload ->> 'n' = '7'), 'čekající zůstala';
    delete from notify_outbox where payload ->> 'n' = '7';
end $$;

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000c', false);
set role authenticated;
select expect_error($q$ select notify_clear_errors() $q$, '42501');
reset role;
select set_config('request.jwt.claim.sub', (select ur.user_id::text from user_roles ur join roles r on r.id = ur.role_id where r.is_admin order by ur.user_id limit 1), false);
set role authenticated;
do $$
declare
    s jsonb := notify_status();
begin
    assert (s ->> 'sent_today')::int = 2, 'dnes 2: ' || s;
    assert (s ->> 'sent_month')::int = 2 or extract(day from now()) <= 2, 'měsíc 2: ' || s;
    assert jsonb_array_length(s -> 'errors') = 1, 'jedna chyba: ' || s;
    perform notify_clear_errors();
    s := notify_status();
    assert jsonb_array_length(s -> 'errors') = 0, 'chyby vymazány: ' || s;
    assert (s ->> 'sent_today')::int = 2, 'zahozené se nepočítají: ' || s;
end $$;
reset role;
select set_config('request.jwt.claim.sub', '', false);
delete from notify_outbox where true;
