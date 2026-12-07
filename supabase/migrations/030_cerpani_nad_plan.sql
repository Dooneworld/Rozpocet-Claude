-- 030: Skutečnost (čerpáno) smí přesáhnout plán (naplánováno).
-- Dříve databáze u výdajů odmítla položku s čerpáno > naplánováno (trigger items_spent z 001)
-- a přesun kapitoly do výdajů, pokud v ní taková položka byla (move_chapter z 003).
-- Nově se přečerpání povoluje; aplikace takovou položku jen zvýrazní červeně.
-- Limit čerpání ze zdroje (příjmové položky) do výše jejího Přiděleno (014) zůstává.

drop trigger if exists items_spent on public.items;
drop function if exists public.tg_item_spent();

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

    -- vyjmout ze zdrojového seznamu
    update chapters set position = -1 where id = p_chapter;
    perform _renumber_chapters(v_row.budget_id, v_row.parent_id, v_row.kind);
    -- vložit do cílového seznamu
    select count(*) into v_count from chapters
    where budget_id = v_row.budget_id and id <> p_chapter and parent_id is not distinct from p_parent
      and (p_parent is not null or kind = v_kind);
    if p_index is null or p_index < 0 or p_index > v_count then p_index := v_count; end if;
    update chapters set position = position + 1
    where budget_id = v_row.budget_id and id <> p_chapter and parent_id is not distinct from p_parent
      and (p_parent is not null or kind = v_kind) and position >= p_index;
    update chapters set parent_id = p_parent, kind = v_kind, position = p_index where id = p_chapter;
    -- druh (výdaj/příjem) přebírá celý podstrom
    with recursive sub as (
        select id from chapters where parent_id = p_chapter
        union all
        select c.id from chapters c join sub on c.parent_id = sub.id
    )
    update chapters set kind = v_kind where id in (select id from sub) and kind <> v_kind;
    perform _move_chapter_columns(p_chapter, v_old_root);
end $$;
