-- =============================================================================
-- Rozpočet ČSMP – migrace 028: nové rozpočty a roky smí zakládat i správce rozpočtu
--
-- Spusťte jednou v Supabase → SQL Editor (po 027_spravce_rozpoctu.sql).
-- Spustit ji lze opakovaně. Data se nemění.
--
-- „Správce rozpočtu“ = uživatel, jehož role má aspoň u jednoho rozpočtu právo manage (is_budget_manager).
--   * Smí založit nový rozpočet (RLS budgets_insert). Role volajícího, které mají někde právo manage,
--     dostanou k novému rozpočtu právo manage – jinak by ho zakladatel ani neviděl.
--   * Smí založit nový rok (create_year, prázdný i kopií). Kopie zachovává kódy rozpočtů, takže
--     práva platí dál beze změny a nic nového se nepřiděluje.
-- Přejmenovat, uzavřít a smazat rok dál smí jen administrátor a role se Správou roků.
-- =============================================================================

create or replace function public.is_budget_manager() returns boolean
language sql stable security definer set search_path = public as $$
    select not public.is_blocked() and exists (
        select 1 from public.role_permissions rp
        join public.user_roles ur on ur.role_id = rp.role_id and ur.user_id = auth.uid()
        where rp.access = 'manage'
    )
$$;

revoke all on function public.is_budget_manager() from public, anon;
grant execute on function public.is_budget_manager() to authenticated;

drop policy if exists budgets_insert on public.budgets;
create policy budgets_insert on public.budgets for insert to authenticated
    with check (public.is_admin() or public.is_budget_manager());

-- nový rozpočet od správce: jeho role s právem manage ho budou spravovat
-- (název řadí trigger za budgets_code, takže kód už je doplněný)
create or replace function public.tg_budget_manager_grant() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    if auth.uid() is null or public.is_admin() or current_setting('rozpocet.copying_year', true) = '1' then
        return new;
    end if;
    -- kód, který už patří rozpočtu z jiného roku, smí správce použít jen u rozpočtu, který už spravuje
    -- (kopie do dalšího roku); jinak by si přes kód přidělil práva k cizímu rozpočtu
    if exists (select 1 from budgets where code = new.code)
       or exists (select 1 from role_permissions where budget_code = new.code) then
        if not exists (select 1 from role_permissions rp
                       join user_roles ur on ur.role_id = rp.role_id and ur.user_id = auth.uid()
                       where rp.access = 'manage' and rp.budget_code in (new.code, '*')) then
            raise exception 'Tento rozpočet nespravujete.' using errcode = '42501';
        end if;
        return new;
    end if;
    insert into role_permissions (role_id, budget_code, access)
        select distinct rp.role_id, new.code, 'manage'
        from role_permissions rp
        join user_roles ur on ur.role_id = rp.role_id and ur.user_id = auth.uid()
        where rp.access = 'manage'
    on conflict do nothing;
    return new;
end $$;

drop trigger if exists budgets_manager_grant on public.budgets;
create trigger budgets_manager_grant before insert on public.budgets
    for each row execute function public.tg_budget_manager_grant();

-- kopie roku (create_year) zakládá kapitoly a položky i v rozpočtech, které volající nespravuje
create or replace function public._rights_bypass(p_budget uuid) returns boolean
language sql stable security definer set search_path = public as $$
    select auth.uid() is null or public._is_system()
        or coalesce(public.budget_access(p_budget) in ('admin', 'manage'), false)
        or not exists (select 1 from public.budgets where id = p_budget)
        or coalesce(current_setting('rozpocet.copying_year', true), '') = '1'
$$;

-- ----------------------------------------------------------------- založení roku i pro správce
-- security definer: zapisuje roky, rozpočty a podrobná práva rolí

create or replace function public.create_year(
    p_year int, p_source int default null, p_reset_allocated boolean default false,
    p_codes text[] default null, p_structure boolean default true
)
returns void
language plpgsql security definer set search_path = public as $$
declare
    b record;
    v_new_budget uuid;
begin
    if not (public.is_admin() or public.is_budget_manager()) then
        raise exception 'Rok může založit jen administrátor nebo správce rozpočtu.' using errcode = '42501';
    end if;
    -- kopie roku zachovává kódy, takže práva platí dál; nové přístupy se nepřidělují (tg_budget_manager_grant)
    perform set_config('rozpocet.copying_year', '1', true);
    if exists (select 1 from years where year = p_year) then
        raise exception 'Rok % už existuje.', p_year using errcode = 'RB400';
    end if;
    insert into years (year) values (p_year);
    if p_source is null then perform set_config('rozpocet.copying_year', '', true); return; end if;
    if not exists (select 1 from years where year = p_source) then
        raise exception 'Zdrojový rok neexistuje.' using errcode = 'RB400';
    end if;

    create temporary table if not exists _chapter_map (old_id uuid primary key, new_id uuid not null) on commit drop;
    create temporary table if not exists _column_map (old_id uuid primary key, new_id uuid not null) on commit drop;

    for b in select * from budgets where year = p_source and (p_codes is null or code = any (p_codes))
             order by position, created_at, code loop
        insert into budgets (year, code, name) values (p_year, b.code, b.name) returning id into v_new_budget;
        if not coalesce(p_structure, true) then continue; end if;

        delete from _chapter_map where true;
        delete from _column_map where true;
        insert into _chapter_map (old_id, new_id) select id, gen_random_uuid() from chapters where budget_id = b.id;
        insert into chapters (id, budget_id, parent_id, kind, position, name, amount_order)
            select m.new_id, v_new_budget, null, c.kind, c.position, c.name, c.amount_order
            from chapters c join _chapter_map m on m.old_id = c.id where c.budget_id = b.id;
        update chapters n set parent_id = mp.new_id
            from chapters c
            join _chapter_map m on m.old_id = c.id
            join _chapter_map mp on mp.old_id = c.parent_id
            where c.budget_id = b.id and n.id = m.new_id;
        insert into _column_map (old_id, new_id)
            select cc.id, gen_random_uuid() from chapter_columns cc where cc.budget_id = b.id;
        insert into chapter_columns (id, chapter_id, budget_id, name, type, position, width)
            select cm.new_id, chm.new_id, v_new_budget, cc.name, cc.type, cc.position, cc.width
            from chapter_columns cc
            join _column_map cm on cm.old_id = cc.id
            join _chapter_map chm on chm.old_id = cc.chapter_id
            where cc.budget_id = b.id;
        insert into items (budget_id, chapter_id, position, name, allocated, spent, note, extra)
            select v_new_budget, m.new_id, i.position, i.name,
                   case when p_reset_allocated then 0 else i.allocated end, 0, i.note,
                   (select coalesce(jsonb_object_agg(cm.new_id::text, e.value), '{}'::jsonb)
                    from jsonb_each(i.extra) e join _column_map cm on cm.old_id::text = e.key)
            from items i join _chapter_map m on m.old_id = i.chapter_id where i.budget_id = b.id;
        -- podrobná práva rolí; skryté volitelné sloupce dostanou nová id
        insert into role_chapter_rights (role_id, chapter_id, budget_id, can_allocated, can_extra, can_note,
                                         can_structure, can_columns, hidden, spending)
            select x.role_id, m.new_id, v_new_budget, x.can_allocated, x.can_extra, x.can_note,
                   x.can_structure, x.can_columns,
                   coalesce((select array_agg(coalesce(cm.new_id::text, h) order by h)
                             from unnest(x.hidden) h left join _column_map cm on cm.old_id::text = h
                             where cm.new_id is not null or h in ('allocated', 'spent', 'remaining', 'note')), '{}'),
                   x.spending
            from role_chapter_rights x join _chapter_map m on m.old_id = x.chapter_id
            where x.budget_id = b.id;
    end loop;
    perform set_config('rozpocet.copying_year', '', true);
end $$;
revoke execute on function public.create_year(int, int, boolean, text[], boolean) from public, anon;
grant execute on function public.create_year(int, int, boolean, text[], boolean) to authenticated;
