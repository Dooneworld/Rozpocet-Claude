-- =============================================================================
-- Rozpočet ČSMP – migrace 055: stav rozpočtu k datu (zpětný report z historie změn)
--
-- Spouští se automaticky po sloučení do test a do main (workflow Migrace databáze).
--
-- Uživatel (2026-12-19): volba „Zobrazit k datu“ ukáže rozpočet jen pro čtení tak, jak vypadal ke
-- zvolenému dni (např. k 30. 6. pro pololetní zprávu výboru), s tiskem a exportem do Excelu.
-- Stav dopočítá aplikace z historie změn: od dnešního stavu vrací změny provedené po zvoleném dni.
--
-- Historie u smazání ukládala jen název. Aby šlo smazanou položku nebo kapitolu (i s celým obsahem)
-- k dřívějšímu dni vrátit i s částkami, ukládá se od této migrace při smazání její záloha:
--   * change_log_snapshot (log_id → záznam smazání v change_log, data = položka nebo celý podstrom
--     kapitoly: podkapitoly, položky, sloupce, čerpání po zdrojích). Tabulku nikdo přímo nečte;
--     vydává ji jen funkce budget_history_state() a rozpad čerpání po zdrojích z ní neprozradí.
--   * Zálohu připraví trigger BEFORE DELETE (dokud řádky ještě existují) do proměnné transakce a
--     trigger na change_log ji připojí k záznamu smazání. Kopie roku, duplikace a mazání celého
--     rozpočtu se nezálohují (stejně jako se nezapisují do historie).
--
-- budget_history_state(rozpočet, okamžik) – pro každého, kdo smí rozpočet číst:
--   * entries: všechny záznamy historie rozpočtu od nejstaršího (bez záznamů o tisku a exportu;
--     čerpání po zdrojích jen kde ho smí vidět, stejně jako v historii), u smazání i se zálohou,
--   * shift: o kolik se od zvoleného okamžiku změnilo Vyčerpáno jednotlivých zdrojů
--     (Vyčerpáno zdroje = součet čerpání výdajů z něj; vidí ho každý, kdo vidí rozpočet),
--   * created_at: kdy rozpočet vznikl (dřív neexistoval).
-- Data rozpočtů se nemění.
-- =============================================================================

create table if not exists public.change_log_snapshot (
    log_id bigint primary key references public.change_log (id) on delete cascade,
    data   jsonb not null
);
alter table public.change_log_snapshot enable row level security;
revoke all on public.change_log_snapshot from anon, authenticated;

-- ----------------------------------------------------------------- záloha řádků

create or replace function public._snapshot_key(p_kind text, p_id uuid) returns text
language sql immutable set search_path = public as $$
    select 'rozpocet.snap_' || p_kind || '_' || replace(p_id::text, '-', '_')
$$;

create or replace function public._item_snapshot(p_item uuid) returns jsonb
language sql stable security definer set search_path = public as $$
    select jsonb_build_object(
        'id', i.id, 'chapter_id', i.chapter_id, 'name', i.name, 'allocated', i.allocated, 'spent', i.spent,
        'note', i.note, 'extra', coalesce(i.extra, '{}'::jsonb), 'position', i.position, 'final', i.final_at is not null,
        'sources', coalesce((select jsonb_object_agg(s.source_id::text, s.amount) from item_spending s where s.item_id = i.id), '{}'::jsonb))
    from items i where i.id = p_item
$$;

create or replace function public.tg_snapshot_item() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    if public._is_system() or _log_new_budget(old.budget_id) then return old; end if;
    -- mazání kapitoly: zálohuje se celá kapitola (položky jednotlivě nejsou v historii)
    if not exists (select 1 from chapters where id = old.chapter_id) then return old; end if;
    perform set_config(_snapshot_key('item', old.id), coalesce(_item_snapshot(old.id)::text, ''), true);
    return old;
end $$;

drop trigger if exists items_snapshot on public.items;
create trigger items_snapshot before delete on public.items
    for each row execute function public.tg_snapshot_item();

create or replace function public.tg_snapshot_chapter() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_data jsonb;
begin
    if public._is_system() or _log_new_budget(old.budget_id) then return old; end if;
    -- jen nejvyšší mazaná kapitola (podkapitoly mažou kaskádou až po ní, rodič už neexistuje)
    if old.parent_id is not null and not exists (select 1 from chapters where id = old.parent_id) then return old; end if;
    with recursive tree as (
        select c.* from chapters c where c.id = old.id
        union all
        select c.* from chapters c join tree t on c.parent_id = t.id
    )
    select jsonb_build_object(
        'chapters', coalesce((select jsonb_agg(jsonb_build_object(
            'id', t.id, 'parent_id', t.parent_id, 'name', t.name, 'kind', t.kind, 'position', t.position,
            'amount_order', t.amount_order, 'hue', t.hue, 'final', t.final_at is not null) order by t.position) from tree t), '[]'::jsonb),
        'items', coalesce((select jsonb_agg(_item_snapshot(i.id) order by i.position)
                           from items i where i.chapter_id in (select id from tree)), '[]'::jsonb),
        'columns', coalesce((select jsonb_agg(jsonb_build_object(
            'id', k.id, 'chapter_id', k.chapter_id, 'name', k.name, 'type', k.type, 'position', k.position, 'width', k.width) order by k.position)
                             from chapter_columns k where k.chapter_id in (select id from tree)), '[]'::jsonb))
    into v_data;
    perform set_config(_snapshot_key('chapter', old.id), v_data::text, true);
    return old;
end $$;

drop trigger if exists chapters_snapshot on public.chapters;
create trigger chapters_snapshot before delete on public.chapters
    for each row execute function public.tg_snapshot_chapter();

-- záznam smazání v historii: připojit připravenou zálohu
create or replace function public.tg_change_log_snapshot() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_text text;
begin
    if new.action <> 'delete' or new.entity not in ('item', 'chapter') then return null; end if;
    v_text := current_setting(_snapshot_key(new.entity, new.entity_id), true);
    if v_text is null or v_text = '' then return null; end if;
    insert into change_log_snapshot (log_id, data) values (new.id, v_text::jsonb) on conflict (log_id) do nothing;
    perform set_config(_snapshot_key(new.entity, new.entity_id), '', true);
    return null;
end $$;

drop trigger if exists change_log_snapshot on public.change_log;
create trigger change_log_snapshot after insert on public.change_log
    for each row execute function public.tg_change_log_snapshot();

-- ----------------------------------------------------------------- historie pro stav k datu

-- bez rozpadu čerpání po zdrojích (ten vidí jen role s právem náhledu čerpání)
create or replace function public._snapshot_public(p_data jsonb) returns jsonb
language sql immutable set search_path = public as $$
    select case
        when p_data is null then null
        when p_data ? 'items' then jsonb_set(p_data, '{items}',
            coalesce((select jsonb_agg(x - 'sources') from jsonb_array_elements(p_data -> 'items') x), '[]'::jsonb))
        else p_data - 'sources'
    end
$$;

create or replace function public.budget_history_state(p_budget uuid, p_at timestamptz)
returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
    v_out jsonb;
begin
    if auth.uid() is null or not public.can_read_budget(p_budget) then
        raise exception 'Nemáte oprávnění k tomuto rozpočtu.' using errcode = '42501';
    end if;
    with log as (
        select c.*, s.data as snap from change_log c left join change_log_snapshot s on s.log_id = c.id
        where c.budget_id = p_budget and c.action <> 'export'
    ),
    -- změny čerpání zdrojů od okamžiku p_at (včetně): změny rozpadu (nová − stará) a smazané výdaje (−jejich čerpání)
    deltas as (
        select substr(field, 8) as source_id, coalesce((new_value #>> '{}')::numeric, 0) - coalesce((old_value #>> '{}')::numeric, 0) as amount
        from log where at >= p_at and field like 'source:%'
        union all
        select k.key, -coalesce((k.value #>> '{}')::numeric, 0)
        from log, jsonb_each(coalesce(snap -> 'sources', '{}'::jsonb)) k
        where at >= p_at and action = 'delete' and entity = 'item'
        union all
        select k.key, -coalesce((k.value #>> '{}')::numeric, 0)
        from log, jsonb_array_elements(coalesce(snap -> 'items', '[]'::jsonb)) i, jsonb_each(coalesce(i -> 'sources', '{}'::jsonb)) k
        where at >= p_at and action = 'delete' and entity = 'chapter'
    )
    select jsonb_build_object(
        'created_at', (select created_at from budgets where id = p_budget),
        'entries', coalesce((select jsonb_agg(jsonb_build_object(
            'id', l.id, 'at', l.at, 'entity', l.entity, 'entity_id', l.entity_id, 'entity_name', l.entity_name,
            'chapter_id', l.chapter_id, 'root_id', l.root_id, 'kind', l.kind, 'action', l.action, 'field', l.field,
            'old_value', l.old_value, 'new_value', l.new_value, 'snapshot', _snapshot_public(l.snap)) order by l.id)
            from log l
            where l.field is null or l.field not like 'source:%' or public._can(l.chapter_id, 'spending_view')), '[]'::jsonb),
        'shift', coalesce((select jsonb_object_agg(source_id, total) from (
            select source_id, sum(amount) as total from deltas group by source_id having sum(amount) <> 0) d), '{}'::jsonb))
    into v_out;
    return v_out;
end $$;

revoke execute on function public._snapshot_key(text, uuid), public._item_snapshot(uuid), public.tg_snapshot_item(),
    public.tg_snapshot_chapter(), public.tg_change_log_snapshot(), public._snapshot_public(jsonb)
    from public, anon, authenticated;
revoke execute on function public.budget_history_state(uuid, timestamptz) from public, anon;
grant execute on function public.budget_history_state(uuid, timestamptz) to authenticated;
