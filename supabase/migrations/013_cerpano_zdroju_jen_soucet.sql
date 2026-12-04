-- =============================================================================
-- Rozpočet ČSMP – migrace 013: čerpáno příjmových položek je jen součet čerpání výdajů
--
-- Spusťte jednou v Supabase → SQL Editor (po 012_cerpani_po_zdrojich.sql).
--
-- Čerpáno příjmové položky (zdroje financování) se už nezadává ručně: je to vždy součet
-- čerpání všech výdajových položek z tohoto zdroje (tabulka item_spending).
--   * Migrace přepočítá čerpáno všech příjmových položek; DOSAVADNÍ RUČNĚ ZADANÉ hodnoty
--     u příjmů se tím nahradí součtem z výdajů (u nového zdroje tedy 0).
--   * Zápis čerpáno u příjmové položky (update_item, add_item, přímý zápis) databáze nahradí
--     součtem z výdajů; položka nebo kapitola přesunutá do příjmů dostane čerpáno podle stejného pravidla.
-- =============================================================================

-- Čerpáno příjmové položky = součet čerpání výdajů z tohoto zdroje (běží před kontrolou práv,
-- takže samotné dopočítání není „úpravou čerpáno“).
create function public.tg_item_income_spent() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    if public._is_system() then return new; end if;
    if (select kind from public.chapters where id = new.chapter_id) = 'income' then
        new.spent := coalesce((select sum(amount) from public.item_spending where source_id = new.id), 0);
    end if;
    return new;
end $$;

create trigger items_0_income_spent before insert or update of spent, chapter_id on public.items
    for each row execute function public.tg_item_income_spent();

-- Kapitola přesunutá mezi výdaje a příjmy (jako v migraci 012) + v příjmech přepočítat čerpáno jejích položek.
create or replace function public.tg_chapter_spending_kind() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_prev text := coalesce(current_setting('rozpocet.system', true), '');
begin
    if exists (select 1 from public.items i join public.item_spending s on s.item_id = i.id or s.source_id = i.id
               where i.chapter_id = new.id) then
        raise exception 'Kapitola „%“ obsahuje položky s čerpáním po zdrojích nebo zdroje, ze kterých se čerpá, proto ji nelze přesunout mezi výdaje a příjmy.', new.name
            using errcode = 'RB400';
    end if;
    if new.kind = 'income' then
        -- položky bez vazby na výdaje: čerpáno = 0 (důsledek povoleného přesunu, ne úprava čerpáno)
        perform set_config('rozpocet.system', 'on', true);
        update public.items set spent = 0 where chapter_id = new.id and spent <> 0;
        perform set_config('rozpocet.system', v_prev, true);
    end if;
    return null;
end $$;

-- Kopie rozpočtu: příjmové položky vzniknou s čerpáno 0 a rozpad čerpání je při kopírování
-- znovu sečte (dřív se čerpáno zdrojů kopírovalo i se součtem).
create or replace function public._copy_item_spending(p_from uuid, p_to uuid, p_old uuid[], p_new uuid[]) returns void
language plpgsql security definer set search_path = public as $$
begin
    if not public.is_admin() then
        raise exception 'Rozpočet může zkopírovat jen administrátor.' using errcode = '42501';
    end if;
    with m as (select * from unnest(p_old, p_new) as t(old_id, new_id))
    insert into item_spending (item_id, source_id, budget_id, amount)
        select mi.new_id, ms.new_id, p_to, s.amount
        from item_spending s
        join m mi on mi.old_id = s.item_id
        join m ms on ms.old_id = s.source_id
        join items i on i.id = mi.new_id and i.budget_id = p_to
        where s.budget_id = p_from;
end $$;

-- Přepočet stávajících dat (ruční hodnoty u příjmů se nahradí součtem z výdajů).
update public.items i set spent = coalesce((select sum(s.amount) from public.item_spending s where s.source_id = i.id), 0)
from public.chapters c
where c.id = i.chapter_id and c.kind = 'income';

revoke execute on function public.tg_item_income_spent() from public, anon;
