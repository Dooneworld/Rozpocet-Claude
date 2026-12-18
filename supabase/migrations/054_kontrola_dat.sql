-- =============================================================================
-- Rozpočet ČSMP – migrace 054: noční kontrola konzistence dat
--
-- Spouští se automaticky po sloučení do test a do main (workflow Migrace databáze).
--
-- Uživatel (2026-12-18): úloha jednou denně ověří, že
--   * součty kapitol odpovídají položkám (každá položka se do součtů kapitol započte právě jednou:
--     kapitola i nadřazené kapitoly existují, patří do stejného rozpočtu, strom nemá cyklus
--     a podkapitola je stejného druhu – výdaje/zdroje – jako její hlavní kapitola),
--   * alokace výdajů nepřesahuje zdroje (Alokováno výdajů ≤ Alokováno zdrojů, jen neuzavřené roky),
--   * čerpání po zdrojích dává součet Vyčerpáno (výdaj: čerpání ze zdrojů ≤ Vyčerpáno, zbytek je
--     „bez určení zdroje“; zdroj: Vyčerpáno = součet čerpání výdajů z něj a nepřesahuje Přiděleno;
--     čerpání vede jen z výdaje na zdroj téhož rozpočtu),
--   * žádná položka nemá neexistujícího rodiče (kapitolu, rozpočet).
-- Odhalí chyby po migracích, souběžných úpravách nebo ručních zásazích v SQL (např. s vypnutými triggery).
--
-- * integrity_runs – výsledky běhů (posledních 60 dní); nálezy vidí administrátor v Nastavení →
--   Notifikace → Stav odesílání (notify_status().integrity) a může kontrolu spustit hned (integrity_run()).
-- * Upozornění (nový typ události 'integrity', jen administrátor) přijde, když noční kontrola najde
--   NOVÝ nález – trvající nález se nehlásí každou noc znovu. Administrátorům se volba v Nastavení →
--   Upozornění zapne stejnými kanály jako „Neúspěšná noční záloha“ (bez ní e-mailem).
-- * pg_cron 'rozpocet-kontrola-dat' ve 2:30 UTC (3:30 našeho času, v létě 4:30). Kde pg_cron není
--   (lokální testy), se nenaplánuje.
-- Data rozpočtů kontrola nikdy nemění.
-- =============================================================================

-- ----------------------------------------------------------------- výsledky běhů

create table if not exists public.integrity_runs (
    id        bigint generated always as identity primary key,
    at        timestamptz not null default now(),
    manual    boolean not null default false,  -- spustil administrátor tlačítkem
    findings  jsonb not null default '[]'::jsonb,
    new_count int not null default 0           -- nálezy, které v minulém běhu nebyly
);
alter table public.integrity_runs enable row level security;
revoke all on public.integrity_runs from anon, authenticated;

-- ----------------------------------------------------------------- pomocné funkce

-- Částka pro text nálezu: „1 234,50 Kč“.
create or replace function public._integrity_money(p numeric) returns text
language sql immutable as $$
    select translate(to_char(coalesce(p, 0), 'FM999,999,999,990.00'), ',.', ' ,') || ' Kč'
$$;

-- Popis položky nebo kapitoly: „Název“ (kapitola „…“).
create or replace function public._integrity_label(p_name text, p_chapter text default null) returns text
language sql immutable as $$
    select '„' || coalesce(nullif(btrim(p_name), ''), '(bez názvu)') || '“'
        || case when p_chapter is not null then ' (kapitola „' || coalesce(nullif(btrim(p_chapter), ''), '(bez názvu)') || '“)' else '' end
$$;

-- ----------------------------------------------------------------- nálezy

-- Všechny nálezy jako pole { key, check, year, budget, budget_id, text } (key = stejný nález v dalším běhu).
create or replace function public._integrity_findings() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
    v jsonb;
begin
    with recursive
    -- strom kapitol od hlavních kapitol dolů (jen přes kapitoly téhož rozpočtu); root = hlavní kapitola
    tree as (
        select c.id, c.budget_id, c.kind as root_kind, c.id as root_id
          from chapters c where c.parent_id is null
        union all
        select c.id, c.budget_id, t.root_kind, t.root_id
          from chapters c join tree t on t.id = c.parent_id and t.budget_id = c.budget_id
    ),
    bud as (select b.id, b.year, b.name, y.locked_at from budgets b left join years y on y.year = b.year),
    f as (
        -- 1) položka v neexistující kapitole nebo v kapitole jiného rozpočtu
        select 'item_chapter:' || i.id as key, 'item_chapter' as chk, i.budget_id,
               'Položka ' || _integrity_label(i.name) || ' patří do kapitoly, která '
                   || case when c.id is null then 'neexistuje' else 'je v jiném rozpočtu' end
                   || ' – v součtech kapitol se nezobrazí.' as text
          from items i left join chapters c on c.id = i.chapter_id
         where c.id is null or c.budget_id <> i.budget_id
        union all
        -- 1b) položka v neexistujícím rozpočtu
        select 'item_budget:' || i.id, 'item_budget', i.budget_id,
               'Položka ' || _integrity_label(i.name) || ' patří do rozpočtu, který neexistuje.'
          from items i where not exists (select 1 from budgets b where b.id = i.budget_id)
        union all
        -- 2) podkapitola s neexistující nadřazenou kapitolou nebo z jiného rozpočtu
        select 'chapter_parent:' || c.id, 'chapter_parent', c.budget_id,
               'Podkapitola ' || _integrity_label(c.name) || ' má nadřazenou kapitolu, která '
                   || case when p.id is null then 'neexistuje' else 'je v jiném rozpočtu' end
                   || ' – její položky se do součtů nezapočtou.'
          from chapters c left join chapters p on p.id = c.parent_id
         where c.parent_id is not null and (p.id is null or p.budget_id <> c.budget_id)
        union all
        -- 3) kapitola, ze které se nedá dojít k hlavní kapitole (cyklus nebo chybějící kapitola výš ve stromu)
        select 'chapter_cycle:' || c.id, 'chapter_cycle', c.budget_id,
               'Podkapitola ' || _integrity_label(c.name) || ' nenavazuje na žádnou hlavní kapitolu (zacyklení nebo chybějící kapitola výš) – její položky se do součtů nezapočtou.'
          from chapters c join chapters p on p.id = c.parent_id and p.budget_id = c.budget_id
         where not exists (select 1 from tree t where t.id = c.id)
        union all
        -- 4) podkapitola jiného druhu než hlavní kapitola
        select 'chapter_kind:' || c.id, 'chapter_kind', c.budget_id,
               'Podkapitola ' || _integrity_label(c.name) || ' je vedená jako '
                   || case c.kind when 'income' then 'zdroje' else 'výdaje' end || ', ale její hlavní kapitola '
                   || _integrity_label(r.name) || ' jako ' || case t.root_kind when 'income' then 'zdroje' else 'výdaje' end
                   || ' – čerpání jejích položek se počítá podle špatného druhu.'
          from tree t join chapters c on c.id = t.id join chapters r on r.id = t.root_id
         where c.kind <> t.root_kind
        union all
        -- 5) součty kapitol (jak je počítá aplikace přes strom) proti součtu všech položek rozpočtu
        select 'chapter_sums:' || s.budget_id, 'chapter_sums', s.budget_id,
               'Součty kapitol neodpovídají položkám: ' || s.lost || case when s.lost = 1 then ' položka' when s.lost between 2 and 4 then ' položky' else ' položek' end
                   || ' (Alokováno ' || _integrity_money(s.alloc) || ', Vyčerpáno ' || _integrity_money(s.spent)
                   || ') se do součtů kapitol nezapočítá.'
          from (select i.budget_id, count(*) as lost, sum(i.allocated) as alloc, sum(i.spent) as spent
                  from items i
                 where not exists (select 1 from tree t where t.id = i.chapter_id and t.budget_id = i.budget_id)
                 group by i.budget_id) s
        union all
        -- 6) alokace výdajů přesahuje zdroje (jen neuzavřené roky)
        select 'allocation:' || x.budget_id, 'allocation', x.budget_id,
               'Alokace výdajů ' || _integrity_money(x.exp) || ' přesahuje zdroje ' || _integrity_money(x.inc)
                   || ' o ' || _integrity_money(x.exp - x.inc) || ' (K rozdělení je záporné).'
          from (select t.budget_id,
                       coalesce(sum(i.allocated) filter (where t.root_kind = 'expense'), 0) as exp,
                       coalesce(sum(i.allocated) filter (where t.root_kind = 'income'), 0) as inc
                  from items i join tree t on t.id = i.chapter_id and t.budget_id = i.budget_id
                 group by t.budget_id) x
          join bud b on b.id = x.budget_id
         where b.locked_at is null and x.exp > x.inc
        union all
        -- 7) výdaj: čerpání ze zdrojů je vyšší než Vyčerpáno (část „bez určení zdroje“ by byla záporná)
        select 'expense_sources:' || i.id, 'expense_sources', i.budget_id,
               'Výdaj ' || _integrity_label(i.name, c.name) || ': čerpání ze zdrojů ' || _integrity_money(s.total)
                   || ' je vyšší než Vyčerpáno ' || _integrity_money(i.spent) || '.'
          from items i join chapters c on c.id = i.chapter_id
          join (select item_id, sum(amount) as total from item_spending group by item_id) s on s.item_id = i.id
         where c.kind = 'expense' and s.total > i.spent
        union all
        -- 8) zdroj: Vyčerpáno neodpovídá součtu čerpání výdajů z něj
        select 'income_spent:' || i.id, 'income_spent', i.budget_id,
               'Zdroj ' || _integrity_label(i.name, c.name) || ': Vyčerpáno ' || _integrity_money(i.spent)
                   || ' neodpovídá součtu čerpání výdajů z tohoto zdroje ' || _integrity_money(coalesce(s.total, 0)) || '.'
          from items i join chapters c on c.id = i.chapter_id
          left join (select source_id, sum(amount) as total from item_spending group by source_id) s on s.source_id = i.id
         where c.kind = 'income' and i.spent <> coalesce(s.total, 0)
        union all
        -- 9) zdroj: čerpání z něj přesahuje Přiděleno
        select 'source_over:' || i.id, 'source_over', i.budget_id,
               'Zdroj ' || _integrity_label(i.name, c.name) || ': výdaje z něj čerpají ' || _integrity_money(s.total)
                   || ', víc než Přiděleno ' || _integrity_money(i.allocated) || '.'
          from items i join chapters c on c.id = i.chapter_id
          join (select source_id, sum(amount) as total from item_spending group by source_id) s on s.source_id = i.id
         where c.kind = 'income' and s.total > i.allocated
        union all
        -- 10) čerpání po zdrojích, které nevede z výdaje na zdroj téhož rozpočtu
        select 'spending_link:' || s.item_id || ':' || s.source_id, 'spending_link', coalesce(i.budget_id, s.budget_id),
               'Čerpání ' || _integrity_money(s.amount) || ' výdaje ' || _integrity_label(i.name) || ' ze zdroje '
                   || _integrity_label(src.name) || ' je neplatné: '
                   || case when ic.kind is distinct from 'expense' then 'čerpající položka není výdaj'
                           when sc.kind is distinct from 'income' then 'zdroj není položka ve zdrojích'
                           else 'položky jsou v různých rozpočtech' end || '.'
          from item_spending s
          left join items i on i.id = s.item_id left join chapters ic on ic.id = i.chapter_id
          left join items src on src.id = s.source_id left join chapters sc on sc.id = src.chapter_id
         where ic.kind is distinct from 'expense' or sc.kind is distinct from 'income'
            or i.budget_id is distinct from s.budget_id or src.budget_id is distinct from s.budget_id
    )
    select coalesce(jsonb_agg(jsonb_build_object(
               'key', f.key, 'check', f.chk, 'budget_id', f.budget_id,
               'year', b.year, 'budget', b.name, 'text', f.text)
             order by b.year desc nulls first, b.name, f.chk, f.text), '[]'::jsonb)
      into v
      from f left join bud b on b.id = f.budget_id;
    return v;
end $$;

-- ----------------------------------------------------------------- běh kontroly

-- Spustí kontrolu, uloží výsledek a při novém nálezu (jen noční běh) pošle administrátorům upozornění.
create or replace function public.integrity_check(p_manual boolean default false) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
    v_findings jsonb := public._integrity_findings();
    v_prev jsonb;
    v_new jsonb;
    v_run public.integrity_runs;
begin
    select r.findings into v_prev from integrity_runs r order by r.id desc limit 1;
    select coalesce(jsonb_agg(x), '[]'::jsonb) into v_new
      from jsonb_array_elements(v_findings) x
     where not exists (select 1 from jsonb_array_elements(coalesce(v_prev, '[]'::jsonb)) p where p ->> 'key' = x ->> 'key');
    insert into integrity_runs (manual, findings, new_count)
    values (p_manual, v_findings, jsonb_array_length(v_new))
    returning * into v_run;
    if not p_manual and jsonb_array_length(v_new) > 0 then
        insert into notify_events (type, data) values ('integrity', jsonb_build_object(
            'count', jsonb_array_length(v_findings),
            'new_count', jsonb_array_length(v_new),
            'samples', (select coalesce(jsonb_agg(
                            coalesce(x ->> 'budget', '') || case when x ->> 'year' is not null then ' ' || (x ->> 'year') else '' end
                            || case when x ->> 'budget' is not null then ': ' else '' end || (x ->> 'text')), '[]'::jsonb)
                          from (select x from jsonb_array_elements(v_new) x limit 3) s)));
    end if;
    delete from integrity_runs where at < now() - interval '60 days';
    return jsonb_build_object('at', v_run.at, 'count', jsonb_array_length(v_findings), 'new_count', v_run.new_count);
end $$;

-- Administrátor: „Zkontrolovat data teď“ (bez upozornění – výsledek vidí hned).
create or replace function public.integrity_run() returns jsonb
language plpgsql security definer set search_path = public as $$
begin
    if not public.is_admin() then
        raise exception 'Jen administrátor.' using errcode = '42501';
    end if;
    return public.integrity_check(true);
end $$;

revoke execute on function public._integrity_money(numeric), public._integrity_label(text, text),
    public._integrity_findings(), public.integrity_check(boolean) from public, anon, authenticated;
revoke execute on function public.integrity_run() from public, anon;
grant execute on function public.integrity_run() to authenticated;

-- ----------------------------------------------------------------- upozornění

alter table public.notify_events drop constraint if exists notify_events_type_check;
alter table public.notify_events add constraint notify_events_type_check
    check (type in ('spending', 'new_year', 'new_budget', 'rights', 'backup', 'integrity'));

-- Administrátorům zapnout upozornění na nálezy kontroly: stejnými kanály jako na neúspěšnou zálohu, jinak e-mailem.
update public.app_users a
   set notify = jsonb_set(case when jsonb_typeof(a.notify -> 'events') = 'object' then a.notify
                               else a.notify || '{"events": {}}'::jsonb end,
                          '{events,integrity}',
                          case when jsonb_typeof(a.notify -> 'events' -> 'backup') = 'array'
                                    and jsonb_array_length(a.notify -> 'events' -> 'backup') > 0
                               then a.notify -> 'events' -> 'backup' else '["email"]'::jsonb end)
 where not (coalesce(a.notify -> 'events', '{}'::jsonb) ? 'integrity')
   and exists (select 1 from user_roles ur join roles r on r.id = ur.role_id where ur.user_id = a.user_id and r.is_admin);

-- Jako v migraci 037, navíc událost 'integrity' (nález noční kontroly dat) – jen administrátor.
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
                from unnest(array['changes', 'spending', 'new', 'rights', 'backup', 'integrity']) t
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

-- ----------------------------------------------------------------- stav pro administrátora

-- Jako v migraci 042, navíc 'integrity': poslední běh kontroly dat a jeho nálezy (nejvýš 100).
create or replace function public.notify_status() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
    v jsonb;
    v_http jsonb := null;
    v_int jsonb := null;
begin
    if not public.is_admin() then
        raise exception 'Jen administrátor.' using errcode = '42501';
    end if;
    select jsonb_build_object(
        'registered', coalesce((select endpoint <> '' from notify_config where id), false),
        'pending_email', (select count(*) from notify_outbox where channel = 'email' and sent_at is null and attempts < 5),
        'pending_push', (select count(*) from notify_outbox where channel = 'push' and sent_at is null and attempts < 5),
        'failed', (select count(*) from notify_outbox where sent_at is null and attempts >= 5
                     and created_at > now() - interval '3 days'),
        'last_email', (select max(sent_at) from notify_outbox where channel = 'email' and last_error is null),
        -- odeslané e-maily: den v UTC (podle něj počítá denní limit Brevo), měsíc kalendářní v českém čase
        'sent_today', (select count(*) from notify_outbox where channel = 'email' and last_error is null
                         and sent_at >= date_trunc('day', now() at time zone 'UTC') at time zone 'UTC'),
        'sent_month', (select count(*) from notify_outbox where channel = 'email' and last_error is null
                         and sent_at >= date_trunc('month', now() at time zone 'Europe/Prague') at time zone 'Europe/Prague'),
        'last_push', (select max(sent_at) from notify_outbox where channel = 'push' and last_error is null),
        'errors', coalesce((select jsonb_agg(e order by e.at desc) from (
            select o.channel, coalesce(o.error_at, o.claimed_at, o.sent_at, o.created_at) as at, o.last_error as error,
                   o.attempts, o.sent_at is not null or o.attempts >= 5 as final
              from notify_outbox o
             where o.last_error is not null and o.last_error not like 'neodesláno:%'
               and o.created_at > now() - interval '3 days'
               and coalesce(o.error_at, o.created_at) > coalesce((select c.errors_cleared_at from notify_config c where c.id), '-infinity')
             order by o.id desc limit 5) e), '[]'::jsonb)
    ) into v;
    -- poslední odpověď serverové funkce (pg_net si odpovědi drží jen pár hodin)
    if to_regclass('net._http_response') is not null then
        begin
            execute $q$
                select jsonb_build_object('at', r.created, 'status', r.status_code,
                                          'body', left(r.content::text, 300), 'error', r.error_msg)
                  from net._http_response r order by r.id desc limit 1 $q$ into v_http;
        exception when others then
            v_http := null;
        end;
    end if;
    -- kontrola dat: poslední běh (noční i ruční) a kdy proběhl poslední noční
    select jsonb_build_object('at', r.at, 'manual', r.manual, 'count', jsonb_array_length(r.findings),
               'findings', coalesce((select jsonb_agg(x) from (select x from jsonb_array_elements(r.findings) x limit 100) s), '[]'::jsonb),
               'last_nightly', (select max(n.at) from integrity_runs n where not n.manual))
      into v_int
      from integrity_runs r order by r.id desc limit 1;
    return v || jsonb_build_object('http', v_http, 'integrity', coalesce(v_int, jsonb_build_object('at', null)));
end $$;

revoke execute on function public.notify_status() from public, anon;
grant execute on function public.notify_status() to authenticated;

-- ----------------------------------------------------------------- plánovač

do $$ begin
    if to_regclass('cron.job') is not null then
        perform cron.schedule('rozpocet-kontrola-dat', '30 2 * * *', $q$select public.integrity_check()$q$);
    else
        raise notice 'pg_cron není k dispozici – noční kontrola dat se nenaplánuje.';
    end if;
end $$;
