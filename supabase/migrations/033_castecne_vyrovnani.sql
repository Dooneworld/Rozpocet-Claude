-- =============================================================================
-- Rozpočet ČSMP – migrace 033: částečné vyrovnání přečerpané položky
--
-- Spouští se automaticky po sloučení do main. Navazuje na 032.
--
-- Chybějící alokaci přečerpané položky lze vzít i z položky, která nemá dost nevyčerpané alokace:
-- převede se jen to, co jde (její nevyčerpaná část), aby se nepřečerpala. Deficit se tím zmenší
-- a zbytek lze uhradit z další položky. Přebytek (vyčerpáno < alokováno) se převádí dál celý.
-- U konečné položky trigger povolí změnu alokace při vyrovnání, pokud se rozdíl k vyčerpání zmenší.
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

    -- konečná položka zůstává konečná: obsah se nemění (pořadí v kapitole ano)
    if new.chapter_id is distinct from old.chapter_id or new.name is distinct from old.name
       or new.spent is distinct from old.spent or new.note is distinct from old.note
       or new.spending_rev is distinct from old.spending_rev
       or _clean_extra(new.chapter_id, old.extra) is distinct from _clean_extra(new.chapter_id, new.extra)
       or (new.allocated is distinct from old.allocated
           and not (coalesce(current_setting('rozpocet.settling', true), '') = '1'
                    and sign(new.spent - new.allocated) * sign(old.spent - old.allocated) >= 0
                    and abs(new.spent - new.allocated) < abs(old.spent - old.allocated))) then
        raise exception 'Položka je označena jako konečná – je jen pro čtení. Jedinou povolenou změnou je vyrovnání alokace.'
            using errcode = 'RB400';
    end if;
    return new;
end $$;

-- Jako v 032; při chybějící částce se převede nejvýš nevyčerpaná část druhé položky.
create or replace function public.settle_item(p_item uuid, p_version int, p_other uuid, p_other_version int) returns void
language plpgsql set search_path = public as $$
declare
    v_row public.items;
    v_other public.items;
    v_kind text;
    v_diff numeric;
    v_take numeric;
begin
    select * into v_row from items where id = p_item;
    if not found then perform _conflict('Položku'); end if;
    perform _require_edit(v_row.budget_id);
    perform _lock_budget(v_row.budget_id);
    select * into v_row from items where id = p_item;
    if p_version is not null and v_row.version <> p_version then perform _conflict('Položku'); end if;
    select * into v_other from items where id = p_other;
    if not found then perform _conflict('Druhou položku'); end if;
    if p_other_version is not null and v_other.version <> p_other_version then perform _conflict('Druhou položku'); end if;
    if v_other.id = v_row.id or v_other.chapter_id <> v_row.chapter_id then
        raise exception 'Alokaci lze převést jen mezi položkami stejné kapitoly.' using errcode = 'RB400';
    end if;
    if v_other.final_at is not null then
        raise exception 'Položka „%“ je konečná – její alokaci nelze měnit.', v_other.name using errcode = 'RB400';
    end if;
    if not _can(v_row.chapter_id, 'allocated') then
        perform _deny('Nemáte oprávnění měnit alokaci v této kapitole.');
    end if;
    select kind into v_kind from chapters where id = v_row.chapter_id;
    v_diff := v_row.allocated - v_row.spent;
    if v_diff = 0 then
        raise exception 'Alokace položky už odpovídá vyčerpání.' using errcode = 'RB400';
    end if;
    if v_row.final_at is null and not (v_kind = 'expense' and v_diff < 0) then
        raise exception 'Vyrovnat lze jen konečnou nebo přečerpanou položku.' using errcode = 'RB400';
    end if;
    -- chybějící částku lze vzít i z více položek: z každé jen její nevyčerpanou část (aby se nepřečerpala)
    if v_diff < 0 then
        v_take := least(-v_diff, v_other.allocated - v_other.spent);
        if v_take <= 0 then
            raise exception 'Položka „%“ nemá žádnou nevyčerpanou alokaci.', v_other.name using errcode = 'RB400';
        end if;
        v_diff := -v_take;
    end if;
    perform set_config('rozpocet.settling', '1', true);
    -- jedním příkazem: kontroly součtů (výdaje ≤ příjmy, čerpání zdrojů ≤ přiděleno) vidí až výsledek
    update items set allocated = case when id = v_row.id then v_row.allocated - v_diff else v_other.allocated + v_diff end
    where id in (v_row.id, v_other.id);
    perform set_config('rozpocet.settling', '', true);
end $$;
