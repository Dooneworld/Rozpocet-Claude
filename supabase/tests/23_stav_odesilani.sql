-- Testy stavu odesílání (migrace 041): chyby nastavení služby, stav a opakování pro administrátora.
\set QUIET on

do $$
declare
    u uuid := (select user_id from app_users order by user_id limit 1);
    n int;
begin
    delete from notify_outbox where true;
    insert into notify_outbox (user_id, channel, payload) select u, 'email', jsonb_build_object('n', g) from generate_series(1, 3) g;
    perform notify_take('email', 50, 0);
    -- 401 (blokovaná IP, špatný klíč): pokus se nepočítá, zpráva čeká 5 minut
    perform notify_done(id, 'HTTP 401: {"code":"unauthorized","message":"unrecognised IP address"}') from notify_outbox where payload ->> 'n' = '1';
    assert (select sent_at is null and attempts = 0 and claimed_at is not null and last_error like 'HTTP 401%'
              from notify_outbox where payload ->> 'n' = '1'), 'chyba nastavení čeká';
    select count(*) into n from notify_take('email', 50, 0);
    assert n = 0, 'čekající se hned nevydá: ' || n;
    update notify_outbox set claimed_at = now() - interval '6 minutes' where payload ->> 'n' = '1';
    select count(*) into n from notify_take('email', 50, 0);
    assert n = 1, 'po 5 minutách znovu: ' || n;
    -- 500: běžná dočasná chyba se počítá; po 5 pokusech je zpráva vyřazená
    perform notify_done(id, 'HTTP 500: výpadek') from notify_outbox where payload ->> 'n' = '2';
    assert (select attempts = 1 and claimed_at is null from notify_outbox where payload ->> 'n' = '2'), 'dočasná chyba';
    update notify_outbox set attempts = 5 where payload ->> 'n' = '2';
    -- push chyba „push HTTP 403“ není chyba nastavení e-mailu
    perform notify_done(id, 'push HTTP 403: x') from notify_outbox where payload ->> 'n' = '3';
    assert (select attempts = 1 and claimed_at is null from notify_outbox where payload ->> 'n' = '3'), 'push 403 se počítá';
end $$;

-- stav a opakování jen pro administrátora
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000c', false);
set role authenticated;
select expect_error($q$ select notify_status() $q$, '42501');
select expect_error($q$ select notify_retry() $q$, '42501');
reset role;
select set_config('request.jwt.claim.sub', (select ur.user_id::text from user_roles ur join roles r on r.id = ur.role_id where r.is_admin order by ur.user_id limit 1), false);
set role authenticated;
do $$
declare
    s jsonb := notify_status();
begin
    assert (s ->> 'failed')::int = 1, 'vyřazená zpráva: ' || s;
    assert jsonb_array_length(s -> 'errors') = 3, 'poslední chyby: ' || s;
    assert (s -> 'errors' -> 0 ->> 'error') is not null, 'text chyby';
    assert s ? 'registered' and s ? 'http' and s ? 'last_email', 'položky stavu';
    assert notify_retry() = 1, 'znovu poslat 1';
    assert (notify_status() ->> 'failed')::int = 0, 'nic vyřazeného';
end $$;
reset role;
select set_config('request.jwt.claim.sub', '', false);
delete from notify_outbox where true;
