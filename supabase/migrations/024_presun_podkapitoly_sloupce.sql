-- =============================================================================
-- Rozpočet ČSMP – migrace 024: přesun kapitoly do hlavní kapitoly s jinými sloupci
--
-- Spusťte jednou v Supabase → SQL Editor (po 023). Spustit ji lze i opakovaně.
--
-- Aplikace nově umí přesouvat podkapitoly tažením (i vnořit podkapitolu do jiné puštěním na ni).
-- Pro hodnoty volitelných sloupců teď platí stejné pravidlo jako u přesunu položky (migrace 011):
--   * cílová hlavní kapitola má STEJNÉ sloupce (stejné názvy a typy, na pořadí nezáleží)
--     → hodnoty položek celého podstromu se zachovají (převedou se na sloupce cíle podle názvu);
--   * sloupce se LIŠÍ → položky podstromu dostanou sloupce cílové kapitoly s prázdnými hodnotami
--     (dosud se zachovaly jen hodnoty sloupců se shodným názvem).
-- Aplikace před takovým přesunem zobrazí upozornění („Přesto přesunout“ / „Nepřesouvat“).
-- Z podkapitoly, která se stane hlavní kapitolou, se dál zkopírují sloupce původní hlavní kapitoly
-- (sloupce jsou stejné, hodnoty se tedy zachovají).
-- =============================================================================

-- Přesun kapitoly: převod hodnot sloupců je důsledek povoleného přesunu (systémový zápis).
create or replace function public._move_chapter_columns(p_chapter uuid, p_old_root uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
    v_new_root uuid := _root_chapter(p_chapter);
begin
    if v_new_root is not distinct from p_old_root then return; end if;
    if auth.uid() is not null and not _can(p_chapter, 'structure') then
        raise exception 'Nemáte oprávnění přesouvat tuto kapitolu.' using errcode = '42501';
    end if;
    perform set_config('rozpocet.system', 'on', true);
    if v_new_root = p_chapter then
        insert into chapter_columns (chapter_id, budget_id, name, type, position, width)
            select p_chapter, budget_id, name, type, position, width from chapter_columns where chapter_id = p_old_root;
        update chapters set amount_order = (select amount_order from chapters where id = p_old_root) where id = p_chapter;
    end if;
    -- stejné sloupce → hodnoty podle názvu, jiné sloupce → prázdné hodnoty (jako move_item, migrace 011)
    with recursive sub as (
        select id from chapters where id = p_chapter
        union all
        select c.id from chapters c join sub on c.parent_id = sub.id
    )
    update items set extra = _move_item_extra(extra, p_old_root, v_new_root)
    where chapter_id in (select id from sub) and extra <> '{}'::jsonb;
    if p_old_root = p_chapter then
        delete from chapter_columns where chapter_id = p_chapter;
        update chapters set amount_order = array['allocated', 'spent', 'remaining'] where id = p_chapter;
    end if;
    perform set_config('rozpocet.system', '', true);
end $$;
