-- =============================================================================
-- Rozpočet ČSMP – migrace 014: čerpání ze zdroje nejvýš do výše jeho přiděleno
--
-- Spusťte jednou v Supabase → SQL Editor (po 013_cerpano_zdroju_jen_soucet.sql).
--
-- Součet čerpání všech výdajových položek z jednoho zdroje (příjmové položky) nesmí přesáhnout
-- přiděleno tohoto zdroje. Odmítne se jen zhoršení (navýšení čerpání ze zdroje nebo snížení jeho
-- přiděleno), takže starší data, která pravidlo porušují, jde postupně opravit. Data se nemění.
-- =============================================================================

-- Navýšení čerpání ze zdroje.
create function public.tg_item_spending_limit() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_total numeric;
    v_src public.items;
begin
    if tg_op = 'UPDATE' and new.amount <= old.amount and new.source_id = old.source_id then return null; end if;
    select * into v_src from public.items where id = new.source_id;
    select coalesce(sum(amount), 0) into v_total from public.item_spending where source_id = new.source_id;
    if v_total > v_src.allocated then
        raise exception 'Čerpání ze zdroje „%“ by bylo % Kč, víc než přiděleno (% Kč).', v_src.name, v_total, v_src.allocated
            using errcode = 'RB400';
    end if;
    return null;
end $$;

create trigger item_spending_limit after insert or update on public.item_spending
    for each row execute function public.tg_item_spending_limit();

-- Snížení přiděleno zdroje pod čerpání z něj.
create function public.tg_item_source_allocated() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_total numeric;
begin
    select coalesce(sum(amount), 0) into v_total from public.item_spending where source_id = new.id;
    if v_total > new.allocated then
        raise exception 'Přiděleno nesmí být nižší než čerpání výdajů z tohoto zdroje (% Kč).', v_total
            using errcode = 'RB400';
    end if;
    return null;
end $$;

create trigger items_source_allocated after update of allocated on public.items
    for each row when (new.allocated < old.allocated) execute function public.tg_item_source_allocated();

revoke execute on function public.tg_item_spending_limit(), public.tg_item_source_allocated() from public, anon;
