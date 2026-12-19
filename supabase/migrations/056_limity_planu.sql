-- =============================================================================
-- Rozpočet ČSMP – migrace 056: hlídání limitů bezplatných plánů
--
-- Uživatel (2026-12-19): v Administraci → Nastavení přehled čerpání bezplatných limitů pro obě databáze
-- (ostrou i testovací): velikost databáze vůči 500 MB (Supabase Free), velikost tabulky historie změn
-- a počet e-mailů z Brevo za den vůči 300, které sdílí ostrá i testovací aplikace. Hlídá se i to, že
-- testovací databáze není uspaná (Supabase Free projekt po 7 dnech bez provozu pozastaví).
-- Při 80 % limitu přijde administrátorovi upozornění s nabídkou pročistit staré záznamy fronty zpráv.
--
-- Jak to funguje:
-- * usage_stats() – změří tuto databázi (velikost, historie změn, fronta zpráv, e-maily dnes).
-- * Workflow .github/workflows/hlidani-limitu.yml (každou hodinu) změří OBĚ databáze, zjistí stav
--   testovacího projektu (Supabase Management API) a případně počet e-mailů dnes přímo z Brevo, a výsledek
--   zapíše do OBOU databází (limits_record) – každá aplikace tak vidí i tu druhou. Pak zavolá limits_check(),
--   které při 80 % limitu (nebo uspané testovací databázi) přidá událost 'limits' pro administrátory.
--   V testovací databázi se upozornění neposílají (notify_config.only_test, migrace 050), chodí z ostré.
-- * limits_status() – administrátor: živé měření vlastní databáze + poslední měření obou databází.
-- * limits_purge_outbox(dny) – administrátor: smaže odeslané a zahozené zprávy fronty starší než N dní
--   a staré události (neodeslané zprávy nikdy).
-- Data rozpočtů ani historie změn se nemění.
-- =============================================================================

-- ----------------------------------------------------------------- měření

create table if not exists public.limits_measurements (
    id      bigint generated always as identity primary key,
    at      timestamptz not null default now(),
    env     text not null check (env in ('prod', 'test')),
    ok      boolean not null,          -- databáze odpověděla
    status  text,                      -- stav projektu podle Supabase (ACTIVE_HEALTHY, INACTIVE…), když je znám
    error   text,                      -- proč se měření nepodařilo
    data    jsonb not null default '{}'::jsonb   -- výsledek usage_stats() (+ brevo_today)
);
create index if not exists limits_measurements_env_idx on public.limits_measurements (env, id desc);
alter table public.limits_measurements enable row level security;
revoke all on public.limits_measurements from anon, authenticated;

-- Kdy se který limit naposledy hlásil (aby upozornění nechodilo každou hodinu).
create table if not exists public.limits_alerts (
    key  text primary key,
    at   timestamptz not null default now(),
    text text not null
);
alter table public.limits_alerts enable row level security;
revoke all on public.limits_alerts from anon, authenticated;

-- 'prod' nebo 'test' podle notify_config.only_test (v testovací databázi true, migrace 050).
create or replace function public._limits_env() returns text
language sql stable security definer set search_path = public as $$
    select case when coalesce((select c.only_test from notify_config c where c.id), false) then 'test' else 'prod' end
$$;

-- Zprávy fronty, které smí úklid smazat: odeslané, vzdané (5 pokusů) nebo zahozené tlačítkem.
create or replace function public._limits_purgeable(p_days int) returns bigint
language sql stable security definer set search_path = public as $$
    select count(*) from notify_outbox o
     where o.created_at < now() - make_interval(days => greatest(p_days, 1))
       and (o.sent_at is not null or o.attempts >= 5 or o.last_error like 'zahozeno:%')
$$;

create or replace function public.usage_stats() returns jsonb
language sql stable security definer set search_path = public as $$
    select jsonb_build_object(
        'env', _limits_env(),
        'at', now(),
        'db_bytes', pg_database_size(current_database()),
        'history_bytes', pg_total_relation_size('public.change_log'),
        'history_rows', (select count(*) from change_log),
        'history_oldest', (select min(at) from change_log),
        'outbox_bytes', pg_total_relation_size('public.notify_outbox') + pg_total_relation_size('public.notify_events'),
        'outbox_rows', (select count(*) from notify_outbox),
        'outbox_purgeable', _limits_purgeable(7),
        -- e-maily odeslané dnes (den v UTC, podle něj Brevo počítá denní limit), bez obnovy hesla
        'emails_today', (select count(*) from notify_outbox where channel = 'email' and last_error is null
                           and sent_at >= date_trunc('day', now() at time zone 'UTC') at time zone 'UTC'),
        'day', to_char(now() at time zone 'UTC', 'YYYY-MM-DD')
    )
$$;

-- Workflow zapíše měření jedné databáze (volá se jako vlastník databáze, aplikace k tomu přístup nemá).
create or replace function public.limits_record(p_env text, p_ok boolean, p_data jsonb,
                                                p_error text default null, p_status text default null)
returns void
language plpgsql security definer set search_path = public as $$
begin
    insert into limits_measurements (env, ok, status, error, data)
    values (p_env, p_ok, nullif(p_status, ''), nullif(left(p_error, 500), ''), coalesce(p_data, '{}'::jsonb));
    delete from limits_measurements where at < now() - interval '30 days';
end $$;

-- Poslední měření prostředí (nejvýš 3 hodiny staré), nebo null.
create or replace function public._limits_last(p_env text) returns public.limits_measurements
language sql stable security definer set search_path = public as $$
    select m.* from limits_measurements m
     where m.env = p_env and m.at > now() - interval '3 hours'
     order by m.id desc limit 1
$$;

-- Vyhodnotí poslední měření; při 80 % limitu přidá administrátorům událost 'limits'. Vrací nová hlášení.
create or replace function public.limits_check(p_now timestamptz default now()) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
    c_db constant numeric := 500 * 1024 * 1024;    -- Supabase Free: 500 MB na databázi
    c_mail constant numeric := 300;                -- Brevo Free: 300 e-mailů denně (sdílí obě aplikace)
    c_pct constant numeric := 80;
    v_env text;
    m public.limits_measurements;
    v_items jsonb := '[]'::jsonb;
    v_key text;
    v_text text;
    v_repeat interval;
    v_mail numeric := 0;
    v_mail_known boolean := false;
    v_brevo numeric;
    v_day text := to_char(p_now at time zone 'UTC', 'YYYY-MM-DD');
    v_pct numeric;
begin
    foreach v_env in array array['prod', 'test'] loop
        m := _limits_last(v_env);
        if m.id is null then continue; end if;
        if v_env = 'test' and (not m.ok or coalesce(m.status, 'ACTIVE_HEALTHY') <> 'ACTIVE_HEALTHY') then
            v_items := v_items || jsonb_build_object('key', 'test_down', 'repeat', '1 day',
                'text', 'Testovací databáze neodpovídá' || coalesce(' (stav projektu ' || m.status || ')', '')
                     || ' – pravděpodobně ji Supabase uspal. Obnovte ji v Supabase tlačítkem Resume project.');
        end if;
        if m.ok and (m.data ->> 'db_bytes') is not null then
            v_pct := round(100 * (m.data ->> 'db_bytes')::numeric / c_db);
            if v_pct >= c_pct then
                v_items := v_items || jsonb_build_object('key', 'db:' || v_env, 'repeat', '7 days',
                    'text', case v_env when 'prod' then 'Ostrá' else 'Testovací' end || ' databáze má '
                         || round((m.data ->> 'db_bytes')::numeric / 1048576) || ' MB z 500 MB (' || v_pct || ' %).');
            end if;
        end if;
        if m.ok and m.data ->> 'day' = v_day then
            v_mail := v_mail + coalesce((m.data ->> 'emails_today')::numeric, 0);
            v_mail_known := true;
            v_brevo := greatest(v_brevo, (m.data ->> 'brevo_today')::numeric);
        end if;
    end loop;
    if v_brevo is not null then v_mail := v_brevo; v_mail_known := true; end if;
    if v_mail_known and v_mail >= c_mail * c_pct / 100 then
        v_items := v_items || jsonb_build_object('key', 'email:' || v_day, 'repeat', '2 days',
            'text', 'Dnes odešlo ' || v_mail || ' e-mailů z 300 denního limitu Brevo (' || round(100 * v_mail / c_mail) || ' %).'
                 || ' Zbytek počká do zítřka.');
    end if;

    -- hlásit jen to, co se v posledních dnech nehlásilo
    select coalesce(jsonb_agg(x), '[]'::jsonb) into v_items
      from jsonb_array_elements(v_items) x
     where not exists (select 1 from limits_alerts a
                        where a.key = x ->> 'key' and a.at > p_now - (x ->> 'repeat')::interval);
    if jsonb_array_length(v_items) > 0 then
        insert into limits_alerts (key, at, text)
        select x ->> 'key', p_now, x ->> 'text' from jsonb_array_elements(v_items) x
        on conflict (key) do update set at = excluded.at, text = excluded.text;
        insert into notify_events (type, data) values ('limits', jsonb_build_object(
            'items', (select jsonb_agg(x ->> 'text') from jsonb_array_elements(v_items) x),
            'purgeable', _limits_purgeable(7)));
    end if;
    delete from limits_alerts where at < p_now - interval '60 days';
    return v_items;
end $$;

-- ----------------------------------------------------------------- pro administrátora

create or replace function public.limits_status() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
    v_last jsonb := '{}'::jsonb;
    v_env text;
begin
    if not public.is_admin() then
        raise exception 'Jen administrátor.' using errcode = '42501';
    end if;
    foreach v_env in array array['prod', 'test'] loop
        v_last := v_last || jsonb_build_object(v_env, (
            select jsonb_build_object('at', m.at, 'ok', m.ok, 'status', m.status, 'error', m.error, 'data', m.data)
              from limits_measurements m where m.env = v_env order by m.id desc limit 1));
    end loop;
    return jsonb_build_object(
        'limits', jsonb_build_object('db_bytes', 500 * 1024 * 1024, 'emails', 300, 'pct', 80),
        'live', public.usage_stats(),
        'last', v_last,
        'alerts', coalesce((select jsonb_agg(jsonb_build_object('at', a.at, 'text', a.text) order by a.at desc)
                              from limits_alerts a where a.at > now() - interval '7 days'), '[]'::jsonb));
end $$;

-- Smaže odeslané a zahozené zprávy fronty starší než p_days dní (neodeslané nikdy) a události starší
-- než 15 dní (starší už se do zpráv nedostanou). Vrací počet smazaných zpráv.
create or replace function public.limits_purge_outbox(p_days int default 7) returns int
language plpgsql security definer set search_path = public as $$
declare
    v int;
begin
    if not public.is_admin() then
        raise exception 'Jen administrátor.' using errcode = '42501';
    end if;
    delete from notify_outbox o
     where o.created_at < now() - make_interval(days => greatest(coalesce(p_days, 7), 1))
       and (o.sent_at is not null or o.attempts >= 5 or o.last_error like 'zahozeno:%');
    get diagnostics v = row_count;
    delete from notify_events where at < now() - interval '15 days';
    return v;
end $$;

revoke execute on function public._limits_env(), public._limits_purgeable(int), public.usage_stats(),
    public.limits_record(text, boolean, jsonb, text, text), public._limits_last(text),
    public.limits_check(timestamptz) from public, anon, authenticated;
revoke execute on function public.limits_status(), public.limits_purge_outbox(int) from public, anon;
grant execute on function public.limits_status(), public.limits_purge_outbox(int) to authenticated;

-- ----------------------------------------------------------------- upozornění

alter table public.notify_events drop constraint if exists notify_events_type_check;
alter table public.notify_events add constraint notify_events_type_check
    check (type in ('spending', 'new_year', 'new_budget', 'rights', 'backup', 'integrity', 'limits'));

-- Administrátorům zapnout upozornění na limity: stejnými kanály jako na neúspěšnou zálohu, jinak e-mailem.
update public.app_users a
   set notify = jsonb_set(case when jsonb_typeof(a.notify -> 'events') = 'object' then a.notify
                               else a.notify || '{"events": {}}'::jsonb end,
                          '{events,limits}',
                          case when jsonb_typeof(a.notify -> 'events' -> 'backup') = 'array'
                                    and jsonb_array_length(a.notify -> 'events' -> 'backup') > 0
                               then a.notify -> 'events' -> 'backup' else '["email"]'::jsonb end)
 where not (coalesce(a.notify -> 'events', '{}'::jsonb) ? 'limits')
   and exists (select 1 from user_roles ur join roles r on r.id = ur.role_id where ur.user_id = a.user_id and r.is_admin);

-- Jako v migraci 054, navíc událost 'limits' (blížící se limit bezplatných plánů) – jen administrátor.
create or replace function public.notify_build(p_now timestamptz default now())
returns int
language plpgsql security definer set search_path = public as $$
declare
    u record;
    cur record;
    v_ch text;
    v_change_max bigint;
    v_event_max bigint;
    v_old_sub text := current_setting('request.jwt.claim.sub', true);
    v_types text[];
    v_follow_all boolean;
    v_budgets text[];
    v_chapters text[];
    v_thresholds numeric[];
    v_mode text;
    v_time text;
    v_days numeric[];
    v_local timestamp;
    v_sched timestamp;
    v_due boolean;
    v_entries jsonb;
    v_total int;
    v_count int := 0;
    v_limit constant int := 200;
    v_batch interval := make_interval(mins => coalesce((select notify_batch_minutes from app_settings where id), 10));
begin
    -- dva souběžné běhy by připravily stejné zprávy dvakrát
    if not pg_try_advisory_xact_lock(hashtext('rozpocet.notify_build')) then return 0; end if;

    v_change_max := _notify_bound('change_log', p_now);
    v_event_max := _notify_bound('notify_events', p_now);
    v_local := p_now at time zone 'Europe/Prague';

    for u in select a.user_id, a.notify from app_users a
             where a.blocked_at is null and a.notify <> '{}'::jsonb order by a.user_id loop
        perform _notify_init_cursor(u.user_id, p_now);
        v_follow_all := coalesce(u.notify -> 'follow' ->> 'all', 'false') = 'true';
        v_budgets := _notify_texts(u.notify -> 'follow' -> 'budgets');
        v_chapters := _notify_texts(u.notify -> 'follow' -> 'chapters');
        v_thresholds := _notify_numbers(u.notify -> 'thresholds', 1, 1000);
        v_mode := coalesce(u.notify -> 'email' ->> 'mode', 'instant');
        v_time := coalesce(u.notify -> 'email' ->> 'time', '07:00');
        if v_time !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then v_time := '07:00'; end if;
        v_days := _notify_numbers(u.notify -> 'email' -> 'days', 1, 7);

        -- vyhodnocuje se jako tento uživatel: stejná oprávnění jako v aplikaci
        perform set_config('request.jwt.claim.sub', u.user_id::text, true);

        foreach v_ch in array array['email', 'push'] loop
            select * into cur from notify_cursor where user_id = u.user_id and channel = v_ch;
            select coalesce(array_agg(t), '{}') into v_types
                from unnest(array['changes', 'spending', 'new', 'rights', 'backup', 'integrity', 'limits']) t
                where v_ch = any (_notify_channels(u.notify, t));

            v_due := true;
            -- „ihned“: nejvýš jeden e-mail za app_settings.notify_batch_minutes (výchozí 10 minut), změny mezitím
            -- se sloučí do jednoho e-mailu (šetří denní limit služby)
            if v_ch = 'email' and v_mode <> 'digest' then
                v_due := cur.last_email is null or cur.last_email <= p_now - v_batch;
            end if;
            if v_ch = 'email' and v_mode = 'digest' then
                v_sched := date_trunc('day', v_local) + v_time::time;
                v_due := v_local >= v_sched
                     and extract(isodow from v_local)::numeric = any (v_days)
                     and (cur.last_email is null or (cur.last_email at time zone 'Europe/Prague') < v_sched);
            end if;
            if not v_due then continue; end if;

            v_entries := '[]'::jsonb;
            v_total := 0;
            if cardinality(v_types) > 0 then
                with ch as (
                    select public._notify_change_entry(c, b) e, c.at
                    from change_log c join budgets b on b.id = c.budget_id
                    where 'changes' = any (v_types)
                      and c.id > cur.change_id and c.id <= v_change_max and c.at > p_now - interval '15 days'
                      and c.user_id is distinct from u.user_id
                      and (v_follow_all or b.code = any (v_budgets) or c.root_id::text = any (v_chapters))
                      and public.can_read_budget(c.budget_id)
                      and (c.field is null or c.field not like 'source:%' or public._can(c.chapter_id, 'spending_view'))
                      and not public._notify_hidden(c.root_id, c.field)
                ), ev as (
                    select jsonb_build_object('t', e.type, 'id', e.id, 'at', e.at, 'actor', e.actor_label,
                               'year', coalesce(b.year, (e.data ->> 'year')::int), 'budget', coalesce(b.name, e.data ->> 'budget'))
                           || e.data
                           || case when e.type = 'spending' then jsonb_build_object('threshold',
                                  (select max(t) from unnest(v_thresholds) t
                                   where (e.data ->> 'old_pct')::numeric < t and (e.data ->> 'new_pct')::numeric >= t))
                              else '{}'::jsonb end e,
                           e.at
                    from notify_events e left join budgets b on b.id = e.budget_id
                    where e.id > cur.event_id and e.id <= v_event_max and e.at > p_now - interval '15 days'
                      and e.actor is distinct from u.user_id
                      and (case when e.type in ('new_year', 'new_budget') then 'new' else e.type end) = any (v_types)
                      and case e.type
                          when 'spending' then b.id is not null
                              and (v_follow_all or b.code = any (v_budgets) or e.chapter_id::text = any (v_chapters))
                              and public.can_read_budget(b.id)
                              and not public._notify_hidden(e.chapter_id, 'spent')
                              and exists (select 1 from unnest(v_thresholds) t
                                          where (e.data ->> 'old_pct')::numeric < t and (e.data ->> 'new_pct')::numeric >= t)
                          when 'new_year' then true
                          when 'new_budget' then b.id is not null and public.can_read_budget(b.id)
                          when 'rights' then e.target_user = u.user_id
                              or exists (select 1 from user_roles r where r.user_id = u.user_id and r.role_id = e.role_id)
                          when 'backup' then public.is_admin()
                          when 'integrity' then public.is_admin()
                          when 'limits' then public.is_admin()
                          else false end
                ), allx as (select * from ch union all select * from ev)
                select coalesce((select jsonb_agg(x.e order by x.at, x.e ->> 't', (x.e ->> 'id')::bigint)
                                 from (select * from allx order by at limit v_limit) x), '[]'::jsonb),
                       (select count(*) from allx)
                into v_entries, v_total;
            end if;

            if v_total > 0 then
                insert into notify_outbox (user_id, channel, digest, payload)
                values (u.user_id, v_ch, v_ch = 'email' and v_mode = 'digest',
                        jsonb_build_object('entries', v_entries, 'more', greatest(v_total - v_limit, 0)));
                v_count := v_count + 1;
            end if;
            update notify_cursor set change_id = greatest(change_id, v_change_max), event_id = greatest(event_id, v_event_max),
                   last_email = case when v_ch = 'email' and (v_mode = 'digest' or v_total > 0) then p_now else last_email end
             where user_id = u.user_id and channel = v_ch;
        end loop;
    end loop;

    perform set_config('request.jwt.claim.sub', coalesce(v_old_sub, ''), true);

    -- úklid: odeslané zprávy po 30 dnech, události po 60 dnech
    delete from notify_outbox where sent_at < p_now - interval '30 days';
    delete from notify_events where at < p_now - interval '60 days';
    return v_count;
end $$;

revoke execute on function public.notify_build(timestamptz) from public, anon, authenticated;
