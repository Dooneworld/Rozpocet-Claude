-- Rozpočet ČSMP – migrace 005: pořadí rozpočtů (záložek) v roce
--
-- Spusťte jednou v Supabase → SQL Editor (po 004_spolecne_poradi_castek.sql).
-- - Rozpočty mají pořadí (budgets.position); administrátor ho mění přetažením záložek.
-- - Nový rozpočet převezme pořadí stejného kódu z posledního jiného roku (kopie roku zachová
--   pořadí), jinak se zařadí na konec.

alter table public.budgets add column position int not null default 0;

update public.budgets b set position = r.rn
from (select id, row_number() over (partition by year order by created_at, code) - 1 as rn from public.budgets) r
where b.id = r.id;

create function public.tg_budget_position() returns trigger
language plpgsql as $$
begin
    new.position := coalesce(
        (select position from public.budgets where code = new.code and year <> new.year order by year desc limit 1),
        (select max(position) + 1 from public.budgets where year = new.year),
        0);
    return new;
end $$;

create trigger budgets_position before insert on public.budgets
    for each row execute function public.tg_budget_position();

-- Přesune rozpočet na pozici p_index v rámci jeho roku (jen administrátor).
create function public.move_budget(p_budget uuid, p_index int) returns void
language plpgsql set search_path = public as $$
declare
    v_year int;
    v_ids uuid[];
begin
    if not is_admin() then
        raise exception 'Pořadí rozpočtů smí měnit jen administrátor.' using errcode = '42501';
    end if;
    select year into v_year from budgets where id = p_budget;
    if not found then raise exception 'Rozpočet mezitím smazal jiný uživatel.' using errcode = 'RB409'; end if;
    select array_agg(id order by position, created_at, code) into v_ids from budgets where year = v_year and id <> p_budget;
    v_ids := coalesce(v_ids, '{}');
    p_index := greatest(0, least(coalesce(p_index, cardinality(v_ids)), cardinality(v_ids)));
    v_ids := v_ids[1:p_index] || p_budget || v_ids[p_index + 1:];
    update budgets b set position = x.ord - 1
    from unnest(v_ids) with ordinality x(id, ord) where b.id = x.id and b.position <> x.ord - 1;
end $$;

revoke execute on function public.move_budget(uuid, int) from public, anon;
grant execute on function public.move_budget(uuid, int) to authenticated;
