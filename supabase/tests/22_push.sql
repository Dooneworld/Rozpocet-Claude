-- Testy push oznámení (migrace 039): odběry zařízení, klíče VAPID, fronta jen pro uživatele se zařízením.
\set QUIET on

select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000c', false);
set role authenticated;
do $$ begin assert push_public_key() is null, 'klíč ještě není'; end $$;
select push_subscribe('https://fcm.example/abc', repeat('A', 87), repeat('B', 22), 'Chrome na Windows');
select push_subscribe('https://fcm.example/abc', repeat('C', 87), repeat('D', 22), 'Chrome na Windows'); -- obnovení odběru
select expect_error($q$ select push_subscribe('http://x', repeat('A', 87), repeat('B', 22)) $q$, '23514');
select expect_error($q$ select * from push_subscriptions $q$, '42501');
select expect_error($q$ select push_targets('00000000-0000-0000-0000-00000000000c') $q$, '42501');
do $$ begin
    assert (select devices from push_status('https://fcm.example/abc')) = 1 and (select this_device from push_status('https://fcm.example/abc')), 'stav';
    assert not (select this_device from push_status('https://jine.example/x')), 'jiné zařízení';
end $$;
select notify_test('push');
reset role;
-- jiný uživatel cizí zařízení neodhlásí
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000e', false);
set role authenticated;
select push_unsubscribe('https://fcm.example/abc');
select notify_test('push'); -- bez zařízení se zpráva nezařadí
reset role;
select set_config('request.jwt.claim.sub', '', false);
do $$ begin
    assert (select p256dh from push_subscriptions where endpoint = 'https://fcm.example/abc') = repeat('C', 87), 'obnovené klíče, nesmazáno cizím';
    assert (select count(*) from push_targets('00000000-0000-0000-0000-00000000000c')) = 1, 'cíle';
    assert exists (select 1 from notify_outbox where channel = 'push' and user_id = '00000000-0000-0000-0000-00000000000c'), 'push zařazen';
    assert not exists (select 1 from notify_outbox where channel = 'push' and user_id = '00000000-0000-0000-0000-00000000000e'), 'bez zařízení nic';
    -- klíče VAPID jen jednou
    assert notify_set_vapid('PUB', '{"d":"x"}') and not notify_set_vapid('PUB2', '{}'), 'klíče jen jednou';
    assert (select vapid_public from notify_vapid()) = 'PUB';
    perform push_result('https://fcm.example/abc', false);
    assert (select last_ok_at is not null from push_subscriptions where endpoint = 'https://fcm.example/abc'), 'doručeno';
    perform push_result('https://fcm.example/abc', true);
    assert not exists (select 1 from push_subscriptions where endpoint = 'https://fcm.example/abc'), 'neplatný odběr smazán';
    delete from notify_outbox where true;
end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000000c', false);
set role authenticated;
do $$ begin assert push_public_key() = 'PUB', 'veřejný klíč pro aplikaci'; end $$;
reset role;
