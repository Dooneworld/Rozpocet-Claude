-- Rozpočet ČSMP – migrace 011: přesun položky do kapitoly s jinými volitelnými sloupci
--
-- Spusťte jednou v Supabase → SQL Editor (po 010_delete_where.sql). Spustit ji lze i opakovaně.
--
-- Dosud se při přesunu položky do jiné hlavní kapitoly hodnoty volitelných sloupců převáděly podle
-- názvu sloupce (shodné názvy se zachovaly, ostatní se zahodily). Nově:
--   * cílová hlavní kapitola má STEJNÉ sloupce (stejné názvy a typy, na pořadí nezáleží)
--     → hodnoty se zachovají (převedou se na sloupce cíle podle názvu, jako dřív);
--   * sloupce se LIŠÍ → položka dostane sloupce cílové kapitoly s prázdnými hodnotami.
-- Aplikace před takovým přesunem zobrazí upozornění („Přesto přesunout“ / „Nepřesouvat“).
-- Přesun kapitoly se nemění (hodnoty dál podle názvu).

-- Mají dvě hlavní kapitoly stejnou sadu volitelných sloupců (název bez ohledu na velikost písmen a typ)?
create or replace function public._same_columns(p_a uuid, p_b uuid) returns boolean
language sql stable security definer set search_path = public as $$
    select p_a is not distinct from p_b or (
        coalesce((select array_agg(lower(btrim(name)) || ':' || type order by lower(btrim(name)), type)
                  from chapter_columns where chapter_id = p_a), '{}')
        = coalesce((select array_agg(lower(btrim(name)) || ':' || type order by lower(btrim(name)), type)
                    from chapter_columns where chapter_id = p_b), '{}'))
$$;

-- Hodnoty volitelných sloupců položky po přesunu z hlavní kapitoly p_from_root do p_to_root.
create or replace function public._move_item_extra(p_extra jsonb, p_from_root uuid, p_to_root uuid) returns jsonb
language sql stable security definer set search_path = public as $$
    select case
        when p_from_root is not distinct from p_to_root then p_extra
        when _same_columns(p_from_root, p_to_root) then _remap_extra(p_extra, p_from_root, p_to_root)
        else '{}'::jsonb
    end
$$;

create or replace function public.move_item(p_item uuid, p_version int, p_target uuid, p_index int) returns void
language plpgsql set search_path = public as $$
declare
    v_row public.items;
    v_target_budget uuid;
    v_count int;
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
    -- vyjmout ze zdrojového seznamu
    update items set position = -1 where id = p_item;
    update items set position = position - 1 where chapter_id = v_row.chapter_id and position > v_row.position;
    -- vložit do cílového
    select count(*) into v_count from items where chapter_id = p_target and id <> p_item;
    if p_index is null or p_index < 0 or p_index > v_count then p_index := v_count; end if;
    update items set position = position + 1 where chapter_id = p_target and id <> p_item and position >= p_index;
    -- volitelné sloupce: stejné sloupce cíle → hodnoty zachovat, jiné sloupce → prázdné hodnoty (migrace 011)
    update items set chapter_id = p_target, position = p_index,
                     extra = _move_item_extra(extra, _root_chapter(v_row.chapter_id), _root_chapter(p_target))
    where id = p_item;
    perform _renumber_items(v_row.chapter_id);
    perform _renumber_items(p_target);
end $$;

-- Hlídání práv u položek: při přesunu se očekávají hodnoty podle stejného pravidla jako v move_item,
-- takže vyprázdnění sloupců při přesunu nevyžaduje právo měnit hodnoty sloupců (stačí právo přesouvat).
create or replace function public.tg_item_rights() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_old_root uuid;
    v_new_root uuid;
    v_expected jsonb;
begin
    if public._rights_bypass(case when tg_op = 'DELETE' then old.budget_id else new.budget_id end) then
        return case when tg_op = 'DELETE' then old else new end;
    end if;

    if tg_op = 'DELETE' then
        -- kaskáda po smazání kapitoly: kapitola už neexistuje a její smazání bylo povoleno
        if not exists (select 1 from chapters where id = old.chapter_id) then return old; end if;
        if not _can(old.chapter_id, 'structure') then
            perform _deny('Nemáte oprávnění mazat položky v této kapitole.');
        end if;
        return old;
    end if;

    if tg_op = 'INSERT' then
        if not _can(new.chapter_id, 'structure') then
            perform _deny('Nemáte oprávnění přidávat položky do této kapitoly.');
        end if;
        if new.allocated <> 0 and not _can(new.chapter_id, 'allocated') then
            perform _deny('Nemáte oprávnění měnit naplánované částky v této kapitole.');
        end if;
        if new.spent <> 0 and not _can(new.chapter_id, 'spent') then
            perform _deny('Vyčerpáno smí měnit jen správce rozpočtu nebo administrátor (nemáte oprávnění).');
        end if;
        if new.note <> '' and not _can(new.chapter_id, 'note') then
            perform _deny('Nemáte oprávnění měnit poznámky v této kapitole.');
        end if;
        if _clean_extra(new.chapter_id, new.extra) <> '{}'::jsonb and not _can(new.chapter_id, 'extra') then
            perform _deny('Nemáte oprávnění měnit volitelné sloupce v této kapitole.');
        end if;
        return new;
    end if;

    -- UPDATE
    if new.chapter_id is distinct from old.chapter_id or new.position is distinct from old.position
       or new.name is distinct from old.name then
        if not _can(old.chapter_id, 'structure') or not _can(new.chapter_id, 'structure') then
            perform _deny('Nemáte oprávnění přejmenovávat, přesouvat ani řadit položky v této kapitole.');
        end if;
    end if;
    if new.allocated is distinct from old.allocated and not _can(new.chapter_id, 'allocated') then
        perform _deny('Nemáte oprávnění měnit naplánované částky v této kapitole.');
    end if;
    if new.spent is distinct from old.spent and not _can(new.chapter_id, 'spent') then
        perform _deny('Vyčerpáno smí měnit jen správce rozpočtu nebo administrátor (nemáte oprávnění).');
    end if;
    if new.note is distinct from old.note and not _can(new.chapter_id, 'note') then
        perform _deny('Nemáte oprávnění měnit poznámky v této kapitole.');
    end if;
    if new.extra is distinct from old.extra then
        v_expected := old.extra;
        if new.chapter_id is distinct from old.chapter_id then
            v_old_root := _root_chapter(old.chapter_id);
            v_new_root := _root_chapter(new.chapter_id);
            v_expected := _move_item_extra(old.extra, v_old_root, v_new_root);
        end if;
        -- porovnávají se jen hodnoty existujících sloupců (smazaný sloupec se odebere sám)
        if _clean_extra(new.chapter_id, v_expected) is distinct from _clean_extra(new.chapter_id, new.extra)
           and not _can(new.chapter_id, 'extra') then
            perform _deny('Nemáte oprávnění měnit volitelné sloupce v této kapitole.');
        end if;
    end if;
    return new;
end $$;

revoke execute on function
    public._same_columns(uuid, uuid), public._move_item_extra(jsonb, uuid, uuid)
from public, anon;
-- interní, volá je move_item a hlídání práv (běží s právy volajícího)
grant execute on function
    public._same_columns(uuid, uuid), public._move_item_extra(jsonb, uuid, uuid)
to authenticated;
