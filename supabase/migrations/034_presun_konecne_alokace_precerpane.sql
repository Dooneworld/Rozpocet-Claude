-- =============================================================================
-- Rozpočet ČSMP – migrace 034: přesun konečné položky, alokace přečerpané položky jen nahoru
--
-- Spouští se automaticky po sloučení do main. Navazuje na 032 a 033.
--
--   * Konečnou (uzamčenou) položku lze přesouvat – v kapitole i do jiné kapitoly. Obsah (název,
--     částky, poznámka, čerpání) zůstává jen pro čtení, smazat ji dál nejde.
--   * Přečerpané výdajové položce (vyčerpáno > alokováno) nelze alokaci snížit, jen zvýšit.
-- =============================================================================

create or replace function public.tg_item_final() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    -- bez přihlášení (SQL Editor, obnova zálohy) a systémové zápisy (dopočet čerpání zdrojů, převod sloupců)
    if auth.uid() is null or public._is_system() then
        return case when tg_op = 'DELETE' then old else new end;
    end if;

    if tg_op = 'INSERT' then
        if new.final_at is not null then
            if coalesce(current_setting('rozpocet.copying_year', true), '') = '1' or _log_new_budget(new.budget_id) then
                new.final_at := null; new.final_by := null; -- kopie rozpočtu nebo roku začíná odemčená
            elsif not _can(new.chapter_id, 'finalize') then
                perform _deny('Nemáte oprávnění označit položku jako konečnou.');
            end if;
        end if;
        return new;
    end if;

    if tg_op = 'DELETE' then
        if old.final_at is null then return old; end if;
        -- kaskáda po smazání kapitoly nebo rozpočtu
        if not exists (select 1 from chapters where id = old.chapter_id)
           or not exists (select 1 from budgets where id = old.budget_id) then
            return old;
        end if;
        raise exception 'Položka je označena jako konečná – je jen pro čtení. Nejdřív zrušte označení.' using errcode = 'RB400';
    end if;

    -- UPDATE: uzamčení / odemčení
    if new.final_at is distinct from old.final_at and (new.final_at is null) <> (old.final_at is null) then
        if not _can(old.chapter_id, 'finalize') then
            perform _deny('Nemáte oprávnění měnit označení „konečná“ v této kapitole.');
        end if;
        if new.final_at is null then new.final_by := null; else new.final_by := auth.uid(); end if;
    end if;
    if old.final_at is null or new.final_at is null then return new; end if;

    -- konečná položka zůstává konečná: obsah se nemění (pořadí a kapitola ano)
    -- přesun do jiné kapitoly je povolen (034); hodnoty sloupců se při něm převedou jako v move_item
    if new.name is distinct from old.name
       or new.spent is distinct from old.spent or new.note is distinct from old.note
       or new.spending_rev is distinct from old.spending_rev
       or _clean_extra(new.chapter_id, case when new.chapter_id is distinct from old.chapter_id
                then _move_item_extra(old.extra, _root_chapter(old.chapter_id), _root_chapter(new.chapter_id))
                else old.extra end)
          is distinct from _clean_extra(new.chapter_id, new.extra)
       or (new.allocated is distinct from old.allocated
           and not (coalesce(current_setting('rozpocet.settling', true), '') = '1'
                    and sign(new.spent - new.allocated) * sign(old.spent - old.allocated) >= 0
                    and abs(new.spent - new.allocated) < abs(old.spent - old.allocated))) then
        raise exception 'Položka je označena jako konečná – je jen pro čtení. Jedinou povolenou změnou je vyrovnání alokace.'
            using errcode = 'RB400';
    end if;
    return new;
end $$;

create function public.tg_item_overspent_allocated() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    if auth.uid() is null or public._is_system() then return new; end if;
    if new.allocated < old.allocated and old.spent > old.allocated
       and (select kind from chapters where id = old.chapter_id) = 'expense' then
        raise exception 'Položka je přečerpaná – její alokaci lze jen zvýšit, ne snížit.' using errcode = 'RB400';
    end if;
    return new;
end $$;

create trigger items_overspent_allocated before update of allocated on public.items
    for each row execute function public.tg_item_overspent_allocated();
