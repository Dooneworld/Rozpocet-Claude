-- Testy migrace 043: Vymazat chyby zahodí i neodeslané zprávy.
\set QUIET on

do $$
declare
    u uuid := (select user_id from app_users order by user_id limit 1);
begin
    delete from notify_outbox where true;
    insert into notify_outbox (user_id, channel, payload, attempts, last_error) values
        (u, 'email', '{"n":1}', 5, 'HTTP 500: výpadek'),          -- vyřazená
        (u, 'email', '{"n":2}', 1, 'HTTP 401: Key not found');    -- čeká po chybě
    insert into notify_outbox (user_id, channel, payload) values (u, 'email', '{"n":3}');  -- běžně čeká
end $$;
select set_config('request.jwt.claim.sub', (select ur.user_id::text from user_roles ur join roles r on r.id = ur.role_id where r.is_admin order by ur.user_id limit 1), false);
set role authenticated;
do $$ begin
    assert (notify_status() ->> 'failed')::int = 1, 'jedna vyřazená';
    assert notify_clear_errors() = 2, 'zahozeny 2';
    assert (notify_status() ->> 'failed')::int = 0, 'nic vyřazeného';
    assert (notify_status() ->> 'pending_email')::int = 1, 'bez chyby dál čeká';
    assert (notify_status() ->> 'sent_today')::int = 0, 'zahozené nejsou odeslané';
end $$;
reset role;
do $$ begin
    assert (select count(*) from notify_outbox where last_error like 'zahozeno: %' and sent_at is not null) = 2, 'označené jako zahozené';
end $$;
select set_config('request.jwt.claim.sub', '', false);
delete from notify_outbox where true;
