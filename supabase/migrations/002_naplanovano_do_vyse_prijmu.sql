-- =============================================================================
-- Rozpočet ČSMP – migrace 002: naplánované výdaje nesmí přesáhnout příjmy.
--
-- Spuštění: Supabase → SQL Editor → vložit celý soubor → Run (po 001_schema.sql).
--
-- Součet naplánovaných výdajů (allocated položek ve výdajových kapitolách) nesmí
-- být vyšší než součet plánovaných příjmů rozpočtu. Odmítne se jen změna, která
-- stav zhorší (přidání nebo navýšení výdaje, snížení nebo smazání příjmu, přesun
-- mezi příjmy a výdaji), takže rozpočet s dřívějšími daty, která pravidlo
-- porušují, jde postupně opravit. Kontrola běží na konci každého příkazu.
-- =============================================================================

-- naplánované výdaje a příjmy rozpočtu
create function public._plan_totals(p_budget uuid, out expense numeric, out income numeric)
language sql stable security definer set search_path = public as $$
    select coalesce(sum(i.allocated) filter (where c.kind = 'expense'), 0),
           coalesce(sum(i.allocated) filter (where c.kind = 'income'), 0)
    from items i join chapters c on c.id = i.chapter_id
    where i.budget_id = p_budget
$$;

-- částka v českém zápisu pro hlášky (1 234 567,5 Kč), nezávisle na nastavení databáze
create function public._kc(p numeric) returns text
language sql immutable as $$
    select regexp_replace(replace(replace(to_char(p, 'FM999,999,999,990.00'), ',', ' '), '.', ','), ',?0+$', '') || ' Kč'
$$;

create function public._check_plan(p_budget uuid, p_worse numeric) returns void
language plpgsql stable security definer set search_path = public as $$
declare
    t record;
begin
    if p_budget is null or coalesce(p_worse, 0) <= 0 then return; end if;
    t := public._plan_totals(p_budget);
    if t.expense > t.income then
        raise exception 'Naplánované výdaje (%) by byly vyšší než příjmy (%). Nejdřív navyšte příjmy nebo snižte jiné výdaje.',
            public._kc(t.expense), public._kc(t.income)
            using errcode = 'RB400';
    end if;
end $$;

-- položky: přidání, změna částky, přesun do jiné kapitoly, smazání
create function public.tg_item_plan() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_worse numeric := 0;   -- o kolik se zvýší (výdaje − příjmy)
    v_kind text;
begin
    if tg_op in ('UPDATE', 'DELETE') then
        select kind into v_kind from chapters where id = old.chapter_id; -- při kaskádě už kapitola nemusí existovat
        v_worse := v_worse - case v_kind when 'expense' then old.allocated when 'income' then -old.allocated else 0 end;
    end if;
    if tg_op in ('INSERT', 'UPDATE') then
        select kind into v_kind from chapters where id = new.chapter_id;
        v_worse := v_worse + case v_kind when 'expense' then new.allocated when 'income' then -new.allocated else 0 end;
    end if;
    perform public._check_plan(case when tg_op = 'DELETE' then old.budget_id else new.budget_id end, v_worse);
    return null;
end $$;

create trigger items_plan after insert or update of allocated, chapter_id or delete on public.items
    for each row execute function public.tg_item_plan();

-- kapitoly: přesun z příjmů do výdajů a smazání příjmové kapitoly (položky mizí kaskádou)
create function public.tg_chapter_plan() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    if tg_op = 'UPDATE' and old.kind = 'income' and new.kind = 'expense' then
        perform public._check_plan(new.budget_id, 1);
    elsif tg_op = 'DELETE' and old.kind = 'income' then
        perform public._check_plan(old.budget_id, 1);
    end if;
    return null;
end $$;

create trigger chapters_plan after update of kind or delete on public.chapters
    for each row execute function public.tg_chapter_plan();

revoke execute on function public._plan_totals(uuid), public._check_plan(uuid, numeric), public._kc(numeric) from public, anon;
