-- =============================================================================
-- Rozpočet ČSMP – migrace 036: podkapitola může stát kdekoli mezi položkami
--
-- Spouští se automaticky po sloučení do main.
--
-- Dříve měly položky kapitoly (items.position) a její podkapitoly (chapters.position) každé své
-- pořadí a podkapitoly se vždy zobrazovaly až za položkami. Nově mají přímé položky kapitoly a její
-- podkapitoly SPOLEČNÉ pořadí 0, 1, 2, … (hlavní kapitoly se dál řadí zvlášť po druzích).
--
-- p_index v add_item, move_item a move_chapter (u podkapitoly) = pořadí mezi položkami
-- i podkapitolami cílové kapitoly (po vyjmutí přesouvaného záznamu). Bez p_index:
--   add_item / move_item → hned za poslední položku (před podkapitoly, které za ní stojí, jako dřív),
--   move_chapter / add_chapter → na konec kapitoly.
-- Číslování (historie změn) jde podle společného pořadí, stejně jako v aplikaci.
--
-- Stávající data: pořadí se zachová (nejdřív položky, za nimi podkapitoly).
-- =============================================================================

-- ----------------------------------------------------------------- společné přečíslování

-- Přečísluje přímé položky a podkapitoly kapitoly na 0, 1, 2, … (záporné pořadí = právě
-- přesouvaný záznam, ten se vynechá). Při shodě pořadí jdou položky před podkapitoly.
create or replace function public._renumber_items(p_chapter uuid) returns void
language plpgsql set search_path = public as $$
begin
    -- jeden příkaz: obě úpravy vycházejí ze stejného (původního) pořadí
    with u as (
        select 0 as t, id, position, updated_at from items where chapter_id = p_chapter and position >= 0
        union all
        select 1, id, position, updated_at from chapters where parent_id = p_chapter and position >= 0
    ), o as (
        select t, id, row_number() over (order by position, t, updated_at, id) - 1 as rn from u
    ), done as (
        update items i set position = o.rn from o where o.t = 0 and i.id = o.id and i.position <> o.rn
        returning i.id
    )
    update chapters c set position = o.rn from o where o.t = 1 and c.id = o.id and c.position <> o.rn;
end $$;

-- Hlavní kapitoly zvlášť po druzích (záporné pořadí = právě přesouvaná se vynechá),
-- podkapitoly společně s položkami nadřazené kapitoly.
create or replace function public._renumber_chapters(p_budget uuid, p_parent uuid, p_kind text) returns void
language plpgsql set search_path = public as $$
begin
    if p_parent is not null then
        perform _renumber_items(p_parent);
        return;
    end if;
    update chapters c set position = r.rn
    from (select id, row_number() over (order by position, updated_at, id) - 1 as rn
          from chapters
          where budget_id = p_budget and parent_id is null and kind = p_kind and position >= 0) r
    where c.id = r.id and c.position <> r.rn;
end $$;

-- Uvolní v kapitole místo p_index (posune záznamy od něj o jedno dál) a vrátí skutečné místo.
-- Bez p_index (nebo mimo rozsah) = za poslední položku, p_end = na úplný konec kapitoly.
create or replace function public._open_slot(p_chapter uuid, p_index int, p_end boolean) returns int
language plpgsql set search_path = public as $$
declare
    v_count int;
begin
    perform _renumber_items(p_chapter);
    select (select count(*) from items where chapter_id = p_chapter and position >= 0)
         + (select count(*) from chapters where parent_id = p_chapter and position >= 0) into v_count;
    if p_index is null or p_index < 0 or p_index > v_count then
        if p_end then
            p_index := v_count;
        else
            select coalesce(max(position) + 1, 0) into p_index from items where chapter_id = p_chapter and position >= 0;
        end if;
    end if;
    update items set position = position + 1 where chapter_id = p_chapter and position >= p_index;
    update chapters set position = position + 1 where parent_id = p_chapter and position >= p_index;
    return p_index;
end $$;

-- ----------------------------------------------------------------- operace

create or replace function public.add_item(
    p_chapter uuid, p_index int, p_name text,
    p_allocated numeric default 0, p_spent numeric default 0, p_note text default '',
    p_extra jsonb default '{}'
) returns public.items
language plpgsql set search_path = public as $$
declare
    v_budget uuid;
    v_row public.items;
begin
    select budget_id into v_budget from chapters where id = p_chapter;
    perform _require_edit(v_budget);
    perform _lock_budget(v_budget);
    p_index := _open_slot(p_chapter, p_index, false);
    insert into items (budget_id, chapter_id, position, name, allocated, spent, note, extra)
    values (v_budget, p_chapter, p_index, coalesce(p_name, ''), coalesce(p_allocated, 0), coalesce(p_spent, 0),
            coalesce(p_note, ''), _clean_extra(p_chapter, p_extra))
    returning * into v_row;
    return v_row;
end $$;

create or replace function public.move_item(p_item uuid, p_version int, p_target uuid, p_index int) returns void
language plpgsql set search_path = public as $$
declare
    v_row public.items;
    v_target_budget uuid;
begin
    select * into v_row from items where id = p_item;
    if not found then perform _conflict('Položku'); end if;
    perform _require_edit(v_row.budget_id);
    perform _lock_budget(v_row.budget_id);
    select * into v_row from items where id = p_item;
    if p_version is not null and v_row.version <> p_version then perform _conflict('Položku'); end if;
    select budget_id into v_target_budget from chapters where id = p_target;
    if v_target_budget is distinct from v_row.budget_id then
        raise exception 'Cílová kapitola neexistuje nebo patří do jiného rozpočtu.' using errcode = 'RB400';
    end if;
    -- vyjmout ze zdrojové kapitoly
    update items set position = -1 where id = p_item;
    perform _renumber_items(v_row.chapter_id);
    -- vložit do cílové (místo mezi položkami i podkapitolami)
    p_index := _open_slot(p_target, p_index, false);
    -- volitelné sloupce: stejné sloupce cíle → hodnoty zachovat, jiné sloupce → prázdné hodnoty (migrace 011)
    update items set chapter_id = p_target, position = p_index,
                     extra = _move_item_extra(extra, _root_chapter(v_row.chapter_id), _root_chapter(p_target))
    where id = p_item;
    perform _renumber_items(v_row.chapter_id);
    perform _renumber_items(p_target);
end $$;

create or replace function public.add_chapter(
    p_budget uuid, p_kind text, p_parent uuid, p_name text
) returns public.chapters
language plpgsql set search_path = public as $$
declare
    v_kind text := p_kind;
    v_pos int;
    v_row public.chapters;
begin
    perform _require_edit(p_budget);
    perform _lock_budget(p_budget);
    if p_parent is not null then
        select kind into v_kind from chapters where id = p_parent and budget_id = p_budget;
        if not found then raise exception 'Nadřazená kapitola neexistuje.' using errcode = 'RB400'; end if;
        v_pos := _open_slot(p_parent, null, true); -- na konec kapitoly
    elsif v_kind not in ('expense', 'income') then
        raise exception 'Neznámý druh kapitoly.' using errcode = 'RB400';
    else
        select coalesce(max(position) + 1, 0) into v_pos from chapters
        where budget_id = p_budget and parent_id is null and kind = v_kind;
    end if;
    insert into chapters (budget_id, parent_id, kind, position, name)
    values (p_budget, p_parent, v_kind, v_pos, coalesce(p_name, ''))
    returning * into v_row;
    return v_row;
end $$;

create or replace function public.move_chapter(p_chapter uuid, p_version int, p_parent uuid, p_kind text, p_index int) returns void
language plpgsql set search_path = public as $$
declare
    v_row public.chapters;
    v_kind text := p_kind;
    v_count int;
    v_old_root uuid;
begin
    select * into v_row from chapters where id = p_chapter;
    if not found then perform _conflict('Kapitolu'); end if;
    perform _require_edit(v_row.budget_id);
    perform _lock_budget(v_row.budget_id);
    select * into v_row from chapters where id = p_chapter;
    v_old_root := _root_chapter(p_chapter);
    if p_version is not null and v_row.version <> p_version then perform _conflict('Kapitolu'); end if;

    if p_parent is not null then
        select kind into v_kind from chapters where id = p_parent and budget_id = v_row.budget_id;
        if not found then raise exception 'Cílová kapitola neexistuje.' using errcode = 'RB400'; end if;
        if exists (
            with recursive sub as (
                select id from chapters where id = p_chapter
                union all
                select c.id from chapters c join sub on c.parent_id = sub.id
            ) select 1 from sub where id = p_parent
        ) then
            raise exception 'Kapitolu nelze přesunout do jejího vlastního podstromu.' using errcode = 'RB400';
        end if;
    else
        v_kind := coalesce(v_kind, v_row.kind);
        if v_kind not in ('expense', 'income') then
            raise exception 'Neznámý druh kapitoly.' using errcode = 'RB400';
        end if;
    end if;

    if v_row.parent_id is null and (p_parent is not null or v_kind <> v_row.kind)
       and (select count(*) from chapters where budget_id = v_row.budget_id and parent_id is null and kind = v_row.kind) = 1 then
        raise exception 'Nelze přesunout poslední % kořenovou kapitolu.',
            case v_row.kind when 'income' then 'příjmovou' else 'výdajovou' end using errcode = 'RB400';
    end if;

    -- vyjmout ze zdrojového seznamu (přesouvaná kapitola má do vložení pořadí −1 a přečíslování ji vynechá)
    update chapters set position = -1 where id = p_chapter;
    perform _renumber_chapters(v_row.budget_id, v_row.parent_id, v_row.kind);
    -- vložit do cílového seznamu
    if p_parent is not null then
        p_index := _open_slot(p_parent, p_index, true); -- podkapitola: místo mezi položkami i podkapitolami
    else
        perform _renumber_chapters(v_row.budget_id, null, v_kind);
        select count(*) into v_count from chapters
        where budget_id = v_row.budget_id and id <> p_chapter and parent_id is null and kind = v_kind;
        if p_index is null or p_index < 0 or p_index > v_count then p_index := v_count; end if;
        update chapters set position = position + 1
        where budget_id = v_row.budget_id and id <> p_chapter and parent_id is null and kind = v_kind and position >= p_index;
    end if;
    update chapters set parent_id = p_parent, kind = v_kind, position = p_index where id = p_chapter;
    -- druh (výdaj/příjem) přebírá celý podstrom
    with recursive sub as (
        select id from chapters where parent_id = p_chapter
        union all
        select c.id from chapters c join sub on c.parent_id = sub.id
    )
    update chapters set kind = v_kind where id in (select id from sub) and kind <> v_kind;
    perform _move_chapter_columns(p_chapter, v_old_root);
    perform _renumber_chapters(v_row.budget_id, p_parent, v_kind);
end $$;

-- ----------------------------------------------------------------- číslování v historii změn

-- Číslo kapitoly: hlavní kapitoly se číslují zvlášť ve výdajích a ve zdrojích od 1; podkapitola má
-- číslo podle místa mezi přímými položkami a podkapitolami nadřazené kapitoly.
create or replace function public._chapter_number_at(p_budget uuid, p_parent uuid, p_kind text, p_position int) returns text
language plpgsql stable security definer set search_path = public as $$
begin
    if p_parent is null then
        return ((select count(*) from chapters
                 where budget_id = p_budget and parent_id is null and kind = p_kind and position < p_position) + 1)::text;
    end if;
    return public._chapter_number(p_parent) || '.' ||
        ((select count(*) from items where chapter_id = p_parent and position < p_position)
         + (select count(*) from chapters where parent_id = p_parent and position < p_position) + 1)::text;
end $$;

create or replace function public._item_number_at(p_chapter uuid, p_position int) returns text
language sql stable security definer set search_path = public as $$
    select case when exists (select 1 from chapters where id = p_chapter) then
        public._chapter_number(p_chapter) || '.' ||
        ((select count(*) from items where chapter_id = p_chapter and position < p_position)
         + (select count(*) from chapters where parent_id = p_chapter and position < p_position) + 1)::text
    else '' end
$$;

revoke execute on function public._open_slot(uuid, int, boolean) from public, anon;
grant execute on function public._open_slot(uuid, int, boolean) to authenticated;

-- ----------------------------------------------------------------- stávající data

-- Ve každé kapitole: položky 0 … n−1 v dosavadním pořadí, za nimi podkapitoly n … n+m−1.
update items i set position = r.rn
from (select id, row_number() over (partition by chapter_id order by position, updated_at, id) - 1 as rn from items) r
where i.id = r.id and i.position <> r.rn;

update chapters c set position = r.rn
from (select c2.id,
             (select count(*) from items where chapter_id = c2.parent_id)
             + row_number() over (partition by c2.parent_id order by c2.position, c2.updated_at, c2.id) - 1 as rn
      from chapters c2 where c2.parent_id is not null) r
where c.id = r.id and c.position <> r.rn;
