-- Rozpočet ČSMP – migrace 004: pořadí sloupců částek je společné pro celý rozpočet
--
-- Spusťte jednou v Supabase → SQL Editor (po 003_sloupce_kapitol.sql).
-- - Pořadí Naplánováno / Vyčerpáno / Zbývá se mění pro všechny hlavní kapitoly rozpočtu najednou,
--   aby částky byly v celém rozpočtu vždy pod sebou.
-- - Nová hlavní kapitola převezme pořadí rozpočtu.
-- - Stávající rozpočty se sjednotí podle první hlavní kapitoly (výdaje, pak příjmy).

-- sjednocení stávajících dat
update public.chapters c set amount_order = f.amount_order
from (
    select distinct on (budget_id) budget_id, amount_order
    from public.chapters where parent_id is null
    order by budget_id, kind, position
) f
where c.budget_id = f.budget_id and c.parent_id is null and c.amount_order is distinct from f.amount_order;

-- pořadí rozpočtu: nastaví se všem hlavním kapitolám
create or replace function public.set_amount_order(p_chapter uuid, p_order text[]) returns void
language plpgsql set search_path = public as $$
declare
    v_budget uuid;
begin
    select budget_id into v_budget from chapters where id = p_chapter;
    perform _require_columns(v_budget);
    if p_order is null or cardinality(p_order) <> 3 or not (p_order @> array['allocated', 'spent', 'remaining']) then
        raise exception 'Neplatné pořadí sloupců.' using errcode = 'RB400';
    end if;
    perform _lock_budget(v_budget);
    update chapters set amount_order = p_order
    where budget_id = v_budget and parent_id is null and amount_order is distinct from p_order;
end $$;

-- nová hlavní kapitola (i podkapitola přesunutá na hlavní úroveň) převezme pořadí rozpočtu
create function public.tg_chapter_amount_order() returns trigger
language plpgsql as $$
declare
    v_order text[];
begin
    if new.parent_id is null and (tg_op = 'INSERT' or old.parent_id is not null) then
        select amount_order into v_order from public.chapters
        where budget_id = new.budget_id and parent_id is null and id <> new.id
        order by kind, position limit 1;
        if v_order is not null then new.amount_order := v_order; end if;
    end if;
    return new;
end $$;

create trigger chapters_amount_order before insert or update of parent_id on public.chapters
    for each row execute function public.tg_chapter_amount_order();
