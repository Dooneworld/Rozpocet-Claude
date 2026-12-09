-- =============================================================================
-- Rozpočet ČSMP – migrace 037: upozornění (e-mail a push) – nastavení, události, fronta
--
-- Spouští se automaticky po sloučení do main (workflow Migrace databáze).
--
-- 1) app_users.notify – co chce uživatel dostávat a jak (Nastavení → Upozornění, set_my_notify()):
--      {
--        "events":     { "changes": ["email","push"], "spending": [...], "new": [...], "rights": [...], "backup": [...] },
--        "follow":     { "all": false, "budgets": ["<kód rozpočtu>", ...], "chapters": ["<id hlavní kapitoly>", ...] },
--        "thresholds": [80, 100],
--        "email":      { "mode": "instant" | "digest", "time": "07:00", "days": [1,2,3,4,5] }   -- 1 = pondělí
--      }
--    Události: changes = změna ve sledovaném rozpočtu nebo kapitole (z historie změn change_log),
--    spending = čerpání položky nebo zdroje přes práh, new = nový rok nebo rozpočet,
--    rights = změna mých rolí a oprávnění, backup = neúspěšná noční záloha (jen administrátor).
--    Vlastní změny se nehlásí. Obsah ověřuje aplikace (model.js normalizeNotify), databáze čte opatrně.
--
-- 2) notify_events – události, které nejsou v historii změn (práh čerpání, nový rok/rozpočet, role
--    a oprávnění, záloha). Zapisují je triggery a funkce notify_backup_failed() (volá workflow zálohy).
--
-- 3) notify_build() – každou minutu (pg_cron, nastaví další migrace s odesíláním) projde uživatele,
--    vybere pro každého nové změny a události podle jeho nastavení a OPRÁVNĚNÍ (vyhodnocuje se jako
--    on sám, stejnými funkcemi jako v aplikaci) a připraví zprávy do fronty notify_outbox:
--      * push při každém běhu, e-mail „ihned“ nejvýš jednou za app_settings.notify_batch_minutes (výchozí 10;
--        změny mezitím v jednom e-mailu),
--      * e-mailový souhrn v nastavený čas (Europe/Prague) ve vybrané dny – obsahuje vše od minulého souhrnu.
--    Kde uživatel skončil, si pamatuje notify_cursor (zvlášť pro e-mail a push). Starší než 15 dní se neposílá.
--    Frontu vyprázdní serverová funkce (Edge Function), která zprávy odešle.
--
-- Tabulky notify_* nejsou přístupné z aplikace (RLS bez pravidel) – jen pro databázi a serverové funkce.
-- =============================================================================

-- ----------------------------------------------------------------- nastavení uživatele

alter table public.app_users add column if not exists notify jsonb not null default '{}'::jsonb;

do $$ begin
    if not exists (select 1 from pg_constraint where conname = 'app_users_notify_check') then
        alter table public.app_users add constraint app_users_notify_check
            check (jsonb_typeof(notify) = 'object' and pg_column_size(notify) <= 32768);
    end if;
end $$;

-- Administrace → Nastavení: e-mail „ihned“ nejvýš jednou za tolik minut (změny mezitím v jednom e-mailu).
alter table public.app_settings add column if not exists notify_batch_minutes int not null default 10
    check (notify_batch_minutes between 1 and 1440);

-- ----------------------------------------------------------------- události

create table if not exists public.notify_events (
    id          bigint generated always as identity primary key,
    at          timestamptz not null default now(),
    type        text not null check (type in ('spending', 'new_year', 'new_budget', 'rights', 'backup')),
    actor       uuid,                       -- kdo událost způsobil (null = systém)
    actor_label text not null default '',
    budget_id   uuid,                       -- bez cizího klíče: událost zůstane i po smazání rozpočtu
    chapter_id  uuid,                       -- hlavní kapitola (sledování, skryté sloupce)
    role_id     uuid,                       -- změna práv role → dotkne se všech jejích uživatelů
    target_user uuid,                       -- změna rolí konkrétního uživatele
    data        jsonb not null default '{}'::jsonb
);
create index if not exists notify_events_at_idx on public.notify_events (at);

-- kam kdo ve zpracování došel (zvlášť e-mail a push)
create table if not exists public.notify_cursor (
    user_id     uuid not null references public.app_users (user_id) on delete cascade,
    channel     text not null check (channel in ('email', 'push')),
    change_id   bigint not null default 0,  -- poslední zpracovaný change_log.id
    event_id    bigint not null default 0,  -- poslední zpracovaný notify_events.id
    last_email  timestamptz,                -- kdy se naposledy připravil e-mail (souhrn i „ihned“)
    primary key (user_id, channel)
);

-- připravené zprávy k odeslání
create table if not exists public.notify_outbox (
    id         bigint generated always as identity primary key,
    created_at timestamptz not null default now(),
    user_id    uuid not null references public.app_users (user_id) on delete cascade,
    channel    text not null check (channel in ('email', 'push')),
    digest     boolean not null default false,
    payload    jsonb not null,              -- { "entries": [...], "more": <počet nevypsaných> }
    sent_at    timestamptz,
    attempts   int not null default 0,
    last_error text
);
create index if not exists notify_outbox_pending_idx on public.notify_outbox (id) where sent_at is null;

alter table public.notify_events enable row level security;
alter table public.notify_cursor enable row level security;
alter table public.notify_outbox enable row level security;
revoke all on public.notify_events, public.notify_cursor, public.notify_outbox from anon, authenticated;

-- ----------------------------------------------------------------- pomocné funkce

create or replace function public._notify_event(
    p_type text, p_budget uuid, p_chapter uuid, p_role uuid, p_target uuid, p_data jsonb
) returns void
language sql security definer set search_path = public as $$
    insert into notify_events (type, actor, actor_label, budget_id, chapter_id, role_id, target_user, data)
    values (p_type, auth.uid(), _log_user_label(), p_budget, p_chapter, p_role, p_target, coalesce(p_data, '{}'::jsonb))
$$;

-- Kanály ('email' / 'push'), kterými chce uživatel dostávat daný typ události.
create or replace function public._notify_channels(p_notify jsonb, p_event text) returns text[]
language sql immutable as $$
    select coalesce(array_agg(distinct v), '{}') from (
        select jsonb_array_elements_text(case when jsonb_typeof(p_notify -> 'events' -> p_event) = 'array'
                                              then p_notify -> 'events' -> p_event else '[]'::jsonb end) v
    ) x where v in ('email', 'push')
$$;

create or replace function public._notify_texts(p_value jsonb) returns text[]
language sql immutable as $$
    select coalesce(array_agg(v), '{}') from (
        select jsonb_array_elements_text(case when jsonb_typeof(p_value) = 'array' then p_value else '[]'::jsonb end) v
    ) x
$$;

create or replace function public._notify_numbers(p_value jsonb, p_min numeric, p_max numeric) returns numeric[]
language sql immutable as $$
    select coalesce(array_agg(distinct (e #>> '{}')::numeric), '{}') from (
        select jsonb_array_elements(case when jsonb_typeof(p_value) = 'array' then p_value else '[]'::jsonb end) e
    ) x where jsonb_typeof(e) = 'number' and (e #>> '{}')::numeric between p_min and p_max
$$;

-- Je pole změny skryté (podrobná práva – skryté sloupce) pro uživatele, jako kterého se právě vyhodnocuje?
create or replace function public._notify_hidden(p_root uuid, p_field text) returns boolean
language sql stable security definer set search_path = public as $$
    select p_root is not null and p_field is not null and coalesce((
        select (case when p_field in ('allocated', 'spent', 'note') then p_field
                     when p_field like 'extra:%' then substr(p_field, 7) end) = any (r.hidden)
        from public._chapter_rights(p_root) r
    ), false)
$$;

-- Poslední id, které už lze bezpečně zpracovat (souběžné transakce mohou mít nižší id a zapsat se později).
create or replace function public._notify_bound(p_table text, p_now timestamptz) returns bigint
language plpgsql stable security definer set search_path = public as $$
declare v bigint;
begin
    execute format('select coalesce(max(id), 0) from %I where at <= $1', p_table) into v using p_now - interval '20 seconds';
    return v;
end $$;

-- Založí ukazatele zpracování, pokud chybí (nové nastavení nezačne posílat starou historii).
create or replace function public._notify_init_cursor(p_user uuid, p_now timestamptz default now()) returns void
language sql security definer set search_path = public as $$
    insert into notify_cursor (user_id, channel, change_id, event_id)
    select p_user, ch, _notify_bound('change_log', p_now), _notify_bound('notify_events', p_now)
    from unnest(array['email', 'push']) ch
    on conflict (user_id, channel) do nothing
$$;

-- ----------------------------------------------------------------- uložení nastavení

create or replace function public.set_my_notify(p_notify jsonb)
returns void
language plpgsql security definer set search_path = public as $$
begin
    if auth.uid() is null then
        raise exception 'Nepřihlášený uživatel' using errcode = '42501';
    end if;
    if p_notify is null or jsonb_typeof(p_notify) <> 'object' then
        raise exception 'Nastavení upozornění musí být objekt' using errcode = '22023';
    end if;
    update app_users set notify = p_notify where user_id = auth.uid();
    perform _notify_init_cursor(auth.uid());
end $$;

-- ----------------------------------------------------------------- triggery událostí

-- Čerpání položky (výdaje i zdroje) stouplo: zaznamená starý a nový podíl z alokovaného v %.
-- Který práh byl překročen, se vyhodnocuje až pro každého uživatele zvlášť (má vlastní prahy).
create or replace function public.tg_notify_spending() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_old numeric;
    v_new numeric;
    v_kind text;
begin
    if new.allocated <= 0 then return null; end if;
    if _log_new_budget(new.budget_id) then return null; end if; -- kopie roku nebo rozpočtu
    v_new := round(new.spent * 100 / new.allocated, 2);
    v_old := case when old.allocated > 0 then round(old.spent * 100 / old.allocated, 2) else 0 end;
    if v_new <= v_old then return null; end if;
    select c.kind into v_kind from chapters c where c.id = new.chapter_id;
    perform _notify_event('spending', new.budget_id, _root_chapter(new.chapter_id), null, null, jsonb_build_object(
        'item_id', new.id, 'name', new.name, 'kind', v_kind, 'old_pct', v_old, 'new_pct', v_new,
        'allocated', new.allocated, 'spent', new.spent));
    return null;
end $$;
drop trigger if exists items_notify_spending on public.items;
create trigger items_notify_spending after update of spent, allocated on public.items
    for each row when (old.spent is distinct from new.spent or old.allocated is distinct from new.allocated)
    execute function public.tg_notify_spending();

create or replace function public.tg_notify_year() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    if new.created_at <> now() then return null; end if; -- přejmenování roku (rok se vloží se starým časem)
    perform _notify_event('new_year', null, null, null, null, jsonb_build_object('year', new.year));
    return null;
end $$;
drop trigger if exists years_notify on public.years;
create trigger years_notify after insert on public.years
    for each row execute function public.tg_notify_year();

-- Nový rozpočet (i duplikací); rozpočty zakládané spolu s novým rokem ohlásí událost „nový rok“.
create or replace function public.tg_notify_budget() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    if exists (select 1 from years where year = new.year and created_at = now()) then return null; end if;
    perform _notify_event('new_budget', new.id, null, null, null,
        jsonb_build_object('year', new.year, 'name', new.name, 'code', new.code));
    return null;
end $$;
drop trigger if exists budgets_notify on public.budgets;
create trigger budgets_notify after insert on public.budgets
    for each row execute function public.tg_notify_budget();

-- Přidaná nebo odebraná role uživatele.
create or replace function public.tg_notify_user_roles() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    r record;
begin
    if tg_op = 'INSERT' then r := new; else r := old; end if;
    if not exists (select 1 from app_users where user_id = r.user_id) then return null; end if; -- mazání účtu
    perform _notify_event('rights', null, null, null, r.user_id, jsonb_build_object(
        'what', case when tg_op = 'INSERT' then 'role_added' else 'role_removed' end,
        'role', coalesce((select name from roles where id = r.role_id), '')));
    return null;
end $$;
drop trigger if exists user_roles_notify on public.user_roles;
create trigger user_roles_notify after insert or delete on public.user_roles
    for each row execute function public.tg_notify_user_roles();

-- Změna přístupu role k rozpočtu (kód platí napříč roky).
create or replace function public.tg_notify_role_permissions() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_role uuid := coalesce(new.role_id, old.role_id);
    v_code text := coalesce(new.budget_code, old.budget_code);
begin
    if not exists (select 1 from roles where id = v_role) then return null; end if; -- mazání role
    perform _notify_event('rights', null, null, v_role, null, jsonb_build_object(
        'what', 'access', 'role', (select name from roles where id = v_role),
        'budget', case when v_code = '*' then '*' else coalesce(
            (select b.name from budgets b where b.code = v_code order by b.year desc limit 1), v_code) end,
        'old', case when tg_op = 'INSERT' then null else old.access end,
        'new', case when tg_op = 'DELETE' then null else new.access end));
    return null;
end $$;
drop trigger if exists role_permissions_notify on public.role_permissions;
create trigger role_permissions_notify after insert or update or delete on public.role_permissions
    for each row execute function public.tg_notify_role_permissions();

-- Změna podrobných práv role v hlavní kapitole (ne při kopii roku/rozpočtu a mazání).
create or replace function public.tg_notify_chapter_rights() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_role uuid := coalesce(new.role_id, old.role_id);
    v_budget uuid := coalesce(new.budget_id, old.budget_id);
    v_chapter uuid := coalesce(new.chapter_id, old.chapter_id);
begin
    if _log_new_budget(v_budget) then return null; end if;
    if not exists (select 1 from roles where id = v_role) or not exists (select 1 from chapters where id = v_chapter) then
        return null;
    end if;
    if tg_op = 'UPDATE' and to_jsonb(old) = to_jsonb(new) then return null; end if;
    perform _notify_event('rights', v_budget, v_chapter, v_role, null, jsonb_build_object(
        'what', 'chapter', 'role', (select name from roles where id = v_role),
        'budget', (select name from budgets where id = v_budget),
        'year', (select year from budgets where id = v_budget),
        'chapter', (select name from chapters where id = v_chapter)));
    return null;
end $$;
drop trigger if exists role_chapter_rights_notify on public.role_chapter_rights;
create trigger role_chapter_rights_notify after insert or update or delete on public.role_chapter_rights
    for each row execute function public.tg_notify_chapter_rights();

-- Změna administrátorství nebo práva Správa roků u role.
create or replace function public.tg_notify_roles() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    if new.is_admin is distinct from old.is_admin then
        perform _notify_event('rights', null, null, new.id, null, jsonb_build_object(
            'what', 'admin', 'role', new.name, 'new', new.is_admin));
    end if;
    if new.can_manage_years is distinct from old.can_manage_years then
        perform _notify_event('rights', null, null, new.id, null, jsonb_build_object(
            'what', 'years', 'role', new.name, 'new', new.can_manage_years));
    end if;
    return null;
end $$;
drop trigger if exists roles_notify on public.roles;
create trigger roles_notify after update on public.roles
    for each row execute function public.tg_notify_roles();

-- Neúspěšná noční záloha: volá workflow „Záloha databáze“ přímo přes připojení k databázi.
create or replace function public.notify_backup_failed(p_detail text default '') returns void
language sql security definer set search_path = public as $$
    insert into notify_events (type, data) values ('backup', jsonb_build_object('detail', left(coalesce(p_detail, ''), 500)))
$$;

-- ----------------------------------------------------------------- příprava zpráv

-- Jedna položka zprávy ze záznamu historie změn.
create or replace function public._notify_change_entry(c public.change_log, b public.budgets) returns jsonb
language sql stable as $$
    select jsonb_build_object('t', 'change', 'id', c.id, 'at', c.at, 'actor', c.user_label,
        'year', b.year, 'budget', b.name, 'entity', c.entity, 'name', c.entity_name, 'number', c.entity_number, 'kind', c.kind,
        'action', c.action, 'field', c.field, 'detail', c.detail, 'old', c.old_value, 'new', c.new_value)
$$;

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
                from unnest(array['changes', 'spending', 'new', 'rights', 'backup']) t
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

-- ----------------------------------------------------------------- práva k funkcím

revoke execute on function public._notify_event(text, uuid, uuid, uuid, uuid, jsonb),
    public._notify_channels(jsonb, text), public._notify_texts(jsonb), public._notify_numbers(jsonb, numeric, numeric),
    public._notify_hidden(uuid, text), public._notify_bound(text, timestamptz), public._notify_init_cursor(uuid, timestamptz),
    public._notify_change_entry(public.change_log, public.budgets),
    public.tg_notify_spending(), public.tg_notify_year(), public.tg_notify_budget(), public.tg_notify_user_roles(),
    public.tg_notify_role_permissions(), public.tg_notify_chapter_rights(), public.tg_notify_roles(),
    public.notify_backup_failed(text), public.notify_build(timestamptz)
    from public, anon, authenticated;
revoke execute on function public.set_my_notify(jsonb) from public, anon;
grant execute on function public.set_my_notify(jsonb) to authenticated;
