-- Testy migrace 056: přihlášená zařízení, odhlášení ze všech zařízení, zrušené přihlášení bez přístupu.
\set QUIET on

-- příprava (vlastník databáze): uživatel ff20 čte rozpočet PRIHL, má dvě přihlášení; admin jedno
insert into auth.users (id, email) values ('00000000-0000-0000-0000-00000000ff20', 'zarizeni@example.org');
insert into roles (name, position) values ('Zařízení čtení', 71);
insert into role_permissions (role_id, budget_code, access) select id, 'PRIHL', 'read' from roles where name = 'Zařízení čtení';
insert into user_roles (user_id, role_id) select '00000000-0000-0000-0000-00000000ff20', id from roles where name = 'Zařízení čtení';
insert into years (year) values (2094);
insert into budgets (year, code, name) values (2094, 'PRIHL', 'Přihlášení');
insert into auth.sessions (id, user_id, created_at, updated_at, refreshed_at, user_agent) values
    ('00000000-0000-0000-0000-0000000005a1', '00000000-0000-0000-0000-00000000ff20', now() - interval '3 days', now() - interval '3 days',
     (now() - interval '1 hour') at time zone 'UTC', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'),
    ('00000000-0000-0000-0000-0000000005a2', '00000000-0000-0000-0000-00000000ff20', now() - interval '1 day', now() - interval '1 day', null,
     'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'),
    ('00000000-0000-0000-0000-0000000005a3', '00000000-0000-0000-0000-00000000ff20', now() - interval '60 days', now() - interval '60 days', null, 'staré'),
    ('00000000-0000-0000-0000-0000000005b1', '00000000-0000-0000-0000-00000000000a', now(), now(), null, 'admin');
update auth.sessions set not_after = now() - interval '1 day' where id = '00000000-0000-0000-0000-0000000005a3'; -- vypršelé se neukazuje
insert into push_subscriptions (endpoint, user_id, p256dh, auth) values
    ('https://push.example/ff20', '00000000-0000-0000-0000-00000000ff20', repeat('A', 87), repeat('B', 22));

create function pg_temp.jako(p_user text, p_session text) returns void language sql as $$
    select set_config('request.jwt.claim.sub', p_user, false),
           set_config('request.jwt.claims', json_build_object('sub', p_user, 'role', 'authenticated', 'session_id', p_session)::text, false)
$$;

set role authenticated;

-- uživatel na iPhonu: vidí svá dvě platná přihlášení, iPhone je „toto zařízení“ a naposledy aktivní
select pg_temp.jako('00000000-0000-0000-0000-00000000ff20', '00000000-0000-0000-0000-0000000005a1');
do $$
begin
    assert public.session_status() = 'ok', 'přihlášení platí';
    assert (select count(*) from my_sessions()) = 2, 'dvě platná přihlášení (vypršelé ne, cizí ne)';
    assert (select id from my_sessions() limit 1) = '00000000-0000-0000-0000-0000000005a1', 'nejdřív naposledy aktivní';
    assert (select current from my_sessions() where id = '00000000-0000-0000-0000-0000000005a1'), 'toto zařízení';
    assert not (select current from my_sessions() where id = '00000000-0000-0000-0000-0000000005a2'), 'jiné zařízení';
    assert (select last_active from my_sessions() where id = '00000000-0000-0000-0000-0000000005a1') > now() - interval '2 hours', 'aktivita z refreshed_at';
    assert exists (select 1 from budgets where code = 'PRIHL' and year = 2094), 'čte rozpočet';
    perform expect_error($q$ select * from admin_sessions() $q$, '42501');
    perform expect_error($q$ select admin_sign_out_user('00000000-0000-0000-0000-00000000000a') $q$, '42501');
end $$;

-- administrátor: vidí přihlášení všech, sebe neodhlásí, uživatele odhlásí všude
select pg_temp.jako('00000000-0000-0000-0000-00000000000a', '00000000-0000-0000-0000-0000000005b1');
do $$
begin
    assert (select count(*) from admin_sessions() where user_id = '00000000-0000-0000-0000-00000000ff20') = 2, 'admin vidí 2 zařízení';
    perform expect_error($q$ select admin_sign_out_user('00000000-0000-0000-0000-00000000000a') $q$, 'RB400');
    perform expect_error($q$ select admin_sign_out_user('00000000-0000-0000-0000-0000000fffff') $q$, 'RB400');
    assert admin_sign_out_user('00000000-0000-0000-0000-00000000ff20') = 3, 'zrušena 3 přihlášení (i vypršelé)';
    assert (select count(*) from admin_sessions() where user_id = '00000000-0000-0000-0000-00000000ff20') = 0, 'nic nezbylo';
    assert public.session_status() = 'ok', 'admin dál přihlášen';
end $$;

-- zrušené přihlášení: token ještě „platí“, ale databáze nic nedá
select pg_temp.jako('00000000-0000-0000-0000-00000000ff20', '00000000-0000-0000-0000-0000000005a1');
do $$
begin
    assert public.session_status() = 'revoked', 'přihlášení zrušeno';
    assert public.is_blocked(), 'zrušené přihlášení = bez práv';
    assert not exists (select 1 from budgets where code = 'PRIHL' and year = 2094), 'rozpočet už nečte';
    perform expect_error($q$ select * from my_sessions() $q$, '42501');
end $$;

-- token bez session_id (serverové funkce, starší tokeny) se nekontroluje
select set_config('request.jwt.claims', '', false);
do $$
begin
    assert public.session_status() = 'ok', 'bez session_id platí';
    assert exists (select 1 from budgets where code = 'PRIHL' and year = 2094), 'bez session_id čte';
end $$;

reset role;
do $$
begin
    assert not exists (select 1 from push_subscriptions where user_id = '00000000-0000-0000-0000-00000000ff20'), 'push odběry smazány';
end $$;

-- vlastní odhlášení všude: push odběry pryč (přihlášení ruší Supabase Auth)
insert into auth.sessions (id, user_id) values ('00000000-0000-0000-0000-0000000005a4', '00000000-0000-0000-0000-00000000ff20');
insert into push_subscriptions (endpoint, user_id, p256dh, auth) values
    ('https://push.example/ff20b', '00000000-0000-0000-0000-00000000ff20', repeat('A', 87), repeat('B', 22));
set role authenticated;
select pg_temp.jako('00000000-0000-0000-0000-00000000ff20', '00000000-0000-0000-0000-0000000005a4');
select push_unsubscribe_all();
reset role;
do $$
begin
    assert not exists (select 1 from push_subscriptions where user_id = '00000000-0000-0000-0000-00000000ff20'), 'vlastní push odběry smazány';
end $$;
select set_config('request.jwt.claims', '', false), set_config('request.jwt.claim.sub', '', false);
