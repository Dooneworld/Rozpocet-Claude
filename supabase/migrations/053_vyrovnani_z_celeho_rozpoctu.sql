-- 053: vyrovnání alokace výdajové položky z kterékoli výdajové položky téhož rozpočtu (dřív jen ze stejné kapitoly).
-- Uživatel 2026-12-18: „jde vyrovnat z jakékoli položky výdajů daného rozpočtu“. Zdroje zůstávají v rámci kapitoly.
-- Druhá položka musí být v kapitole, kde smí uživatel měnit alokaci; zamčené kapitoly a konečné položky dál hlídají triggery.

create or replace function public.settle_item(p_item uuid, p_version int, p_other uuid, p_other_version int) returns void
language plpgsql set search_path = public as $$
declare
    v_row public.items;
    v_other public.items;
    v_kind text;
    v_other_kind text;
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
    select kind into v_kind from chapters where id = v_row.chapter_id;
    select kind into v_other_kind from chapters where id = v_other.chapter_id;
    -- výdaje: z kterékoli výdajové položky téhož rozpočtu (053); zdroje dál jen v rámci kapitoly
    if v_other.id = v_row.id or v_other.budget_id <> v_row.budget_id
       or (v_other.chapter_id <> v_row.chapter_id and not (v_kind = 'expense' and v_other_kind = 'expense')) then
        raise exception 'Alokaci lze převést jen mezi výdajovými položkami téhož rozpočtu (u zdrojů jen v rámci kapitoly).' using errcode = 'RB400';
    end if;
    if v_other.final_at is not null then
        raise exception 'Položka „%“ je konečná – její alokaci nelze měnit.', v_other.name using errcode = 'RB400';
    end if;
    if not _can(v_row.chapter_id, 'allocated') then
        perform _deny('Nemáte oprávnění měnit alokaci v této kapitole.');
    end if;
    if not _can(v_other.chapter_id, 'allocated') then
        perform _deny('Nemáte oprávnění měnit alokaci v kapitole položky „' || v_other.name || '“.');
    end if;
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
