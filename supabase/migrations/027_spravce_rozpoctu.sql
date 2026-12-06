-- =============================================================================
-- Rozpočet ČSMP – migrace 027: správce rozpočtu smí s rozpočtem totéž co administrátor
--
-- Spusťte jednou v Supabase → SQL Editor (po 026_skryty_kod_rozpoctu.sql).
-- Spustit ji lze opakovaně. Data se nemění.
--
-- Role s právem „správce rozpočtu“ (manage) smí u rozpočtů, které spravuje:
--   * přejmenovat a smazat rozpočet (RLS budgets_update / budgets_delete),
--   * měnit pořadí záložek (move_budget, nově i move_budget_before podle viditelného souseda),
--   * duplikovat rozpočet (duplicate_budget; kopie převezme přístupy rolí, takže ji dál spravuje).
-- Založit úplně nový rozpočet, měnit rok rozpočtu a skrytý kód smí dál jen administrátor.
-- Uzavřený rok hlídají triggery z migrace 020 i nadále (i pro administrátora).
-- =============================================================================

-- ----------------------------------------------------------------- RLS: zápis do budgets

drop policy if exists budgets_write on public.budgets;
drop policy if exists budgets_insert on public.budgets;
drop policy if exists budgets_update on public.budgets;
drop policy if exists budgets_delete on public.budgets;

create policy budgets_insert on public.budgets for insert to authenticated
    with check (public.is_admin());
create policy budgets_update on public.budgets for update to authenticated
    using (public.is_admin() or public.budget_access(id) = 'manage')
    with check (public.is_admin() or public.budget_access(id) = 'manage');
create policy budgets_delete on public.budgets for delete to authenticated
    using (public.is_admin() or public.budget_access(id) = 'manage');

-- správce (ne administrátor) mění jen název a pořadí: kód (vazba práv napříč roky) ne, rok jen se Správou roků
create or replace function public.tg_budget_manager_update() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    -- změnu roku dělá i rename_year pro roli se Správou roků (migrace 020)
    if auth.uid() is not null and not public.is_admin()
       and (new.code is distinct from old.code
            or (new.year is distinct from old.year and not public.can_manage_years())) then
        raise exception 'Rok a interní kód rozpočtu smí měnit jen administrátor.' using errcode = '42501';
    end if;
    return new;
end $$;

drop trigger if exists budgets_manager_update on public.budgets;
create trigger budgets_manager_update before update on public.budgets
    for each row execute function public.tg_budget_manager_update();

-- Smazání rozpočtu správcem: kapitoly, položky a sloupce se mažou kaskádou až po řádku rozpočtu,
-- kdy už budget_access nic nevrátí. Rozpočet, který už neexistuje, smí smazat jen ten, komu RLS
-- dovolila smazat rozpočet, proto se jeho kaskáda podrobnými právy nehlídá.
create or replace function public._rights_bypass(p_budget uuid) returns boolean
language sql stable security definer set search_path = public as $$
    select auth.uid() is null or public._is_system()
        or coalesce(public.budget_access(p_budget) in ('admin', 'manage'), false)
        or not exists (select 1 from public.budgets where id = p_budget)
$$;

-- ----------------------------------------------------------------- pořadí záložek

-- Přesune rozpočet na pozici p_index v rámci jeho roku (administrátor nebo správce rozpočtu).
-- security definer: přečísluje i rozpočty, které volající nevidí.
create or replace function public.move_budget(p_budget uuid, p_index int) returns void
language plpgsql security definer set search_path = public as $$
declare
    v_year int;
    v_ids uuid[];
begin
    select year into v_year from budgets where id = p_budget;
    if not found then raise exception 'Rozpočet mezitím smazal jiný uživatel.' using errcode = 'RB409'; end if;
    if not (is_admin() or budget_access(p_budget) = 'manage') then
        raise exception 'Pořadí rozpočtů smí měnit jen administrátor nebo správce rozpočtu.' using errcode = '42501';
    end if;
    if _year_locked(v_year) and auth.uid() is not null then perform _deny_locked(); end if;
    select array_agg(id order by position, created_at, code) into v_ids from budgets where year = v_year and id <> p_budget;
    v_ids := coalesce(v_ids, '{}');
    p_index := greatest(0, least(coalesce(p_index, cardinality(v_ids)), cardinality(v_ids)));
    v_ids := v_ids[1:p_index] || p_budget || v_ids[p_index + 1:];
    update budgets b set position = x.ord - 1
    from unnest(v_ids) with ordinality x(id, ord) where b.id = x.id and b.position <> x.ord - 1;
end $$;

revoke execute on function public.move_budget(uuid, int) from public, anon;
grant execute on function public.move_budget(uuid, int) to authenticated;

-- Přesune rozpočet těsně před p_before (null = na konec roku). Správce nevidí všechny rozpočty,
-- proto aplikace posílá viditelného souseda místo pořadového čísla.
create or replace function public.move_budget_before(p_budget uuid, p_before uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
    v_year int;
    v_ids uuid[];
    v_pos int;
begin
    select year into v_year from budgets where id = p_budget;
    if not found then raise exception 'Rozpočet mezitím smazal jiný uživatel.' using errcode = 'RB409'; end if;
    select array_agg(id order by position, created_at, code) into v_ids from budgets where year = v_year and id <> p_budget;
    v_pos := case when p_before is null then null else array_position(coalesce(v_ids, '{}'), p_before) end;
    perform move_budget(p_budget, case when v_pos is null then cardinality(coalesce(v_ids, '{}')) else v_pos - 1 end);
end $$;

revoke execute on function public.move_budget_before(uuid, uuid) from public, anon;
grant execute on function public.move_budget_before(uuid, uuid) to authenticated;

-- ----------------------------------------------------------------- kopie rozpočtu i pro správce
-- security definer: kopie zapisuje i práva rolí (role_permissions, role_chapter_rights)

create or replace function public.duplicate_budget(p_budget uuid, p_year int, p_code text, p_name text, p_amounts text default 'allocated')
returns uuid
language plpgsql security definer set search_path = public as $$
declare
    v_src budgets%rowtype;
    v_new uuid;
    v_code text := upper(btrim(coalesce(p_code, '')));
    v_ids uuid[];
begin
    if not (is_admin() or budget_access(p_budget) = 'manage') then
        raise exception 'Rozpočet může zkopírovat jen administrátor nebo správce rozpočtu.' using errcode = '42501';
    end if;
    if p_amounts is null or p_amounts not in ('all', 'allocated', 'none') then
        raise exception 'Neplatná volba částek.' using errcode = 'RB400';
    end if;
    select * into v_src from budgets where id = p_budget;
    if not found then raise exception 'Rozpočet mezitím smazal jiný uživatel.' using errcode = 'RB409'; end if;
    if not exists (select 1 from years where year = p_year) then
        raise exception 'Cílový rok neexistuje.' using errcode = 'RB400';
    end if;
    if v_code = '' then
        -- kód nezadán (aplikace ho už neukazuje): do jiného roku, kde rozpočet ještě není, pokračuje
        -- stejný rozpočet (stejný kód = stejná práva, skryté sloupce i pořadí), jinak vznikne nový kód
        if p_year <> v_src.year and not exists (select 1 from budgets where year = p_year and code = v_src.code) then
            v_code := v_src.code;
        else
            v_code := new_budget_code();
        end if;
    elsif v_code !~ '^[A-Z0-9_]{1,20}$' then
        raise exception 'Kód rozpočtu smí obsahovat jen písmena A–Z, číslice a podtržítko (max. 20 znaků).' using errcode = 'RB400';
    end if;
    if exists (select 1 from budgets where year = p_year and code = v_code) then
        raise exception 'Rozpočet % už v roce % existuje.', v_code, p_year using errcode = 'RB400';
    end if;

    insert into budgets (year, code, name)
        values (p_year, v_code, coalesce(nullif(btrim(coalesce(p_name, '')), ''), v_src.name))
        returning id into v_new;

    -- kopie pod novým kódem dostane stejné přístupy rolí jako zdroj (dřív ji viděl jen administrátor)
    if v_code <> v_src.code then
        insert into role_permissions (role_id, budget_code, access)
            select role_id, v_code, access from role_permissions where budget_code = v_src.code
            on conflict do nothing;
    end if;

    create temporary table if not exists _dup_chapter_map (old_id uuid primary key, new_id uuid not null) on commit drop;
    create temporary table if not exists _dup_column_map (old_id uuid primary key, new_id uuid not null) on commit drop;
    create temporary table if not exists _dup_item_map (old_id uuid primary key, new_id uuid not null) on commit drop;
    delete from _dup_chapter_map where true;
    delete from _dup_column_map where true;
    delete from _dup_item_map where true;

    insert into _dup_chapter_map (old_id, new_id) select id, gen_random_uuid() from chapters where budget_id = p_budget;
    insert into chapters (id, budget_id, parent_id, kind, position, name, amount_order)
        select m.new_id, v_new, null, c.kind, c.position, c.name, c.amount_order
        from chapters c join _dup_chapter_map m on m.old_id = c.id where c.budget_id = p_budget;
    update chapters n set parent_id = mp.new_id
        from chapters c
        join _dup_chapter_map m on m.old_id = c.id
        join _dup_chapter_map mp on mp.old_id = c.parent_id
        where c.budget_id = p_budget and n.id = m.new_id;
    insert into _dup_column_map (old_id, new_id)
        select cc.id, gen_random_uuid() from chapter_columns cc where cc.budget_id = p_budget;
    insert into chapter_columns (id, chapter_id, budget_id, name, type, position, width)
        select cm.new_id, chm.new_id, v_new, cc.name, cc.type, cc.position, cc.width
        from chapter_columns cc
        join _dup_column_map cm on cm.old_id = cc.id
        join _dup_chapter_map chm on chm.old_id = cc.chapter_id
        where cc.budget_id = p_budget;
    insert into _dup_item_map (old_id, new_id) select id, gen_random_uuid() from items where budget_id = p_budget;
    insert into items (id, budget_id, chapter_id, position, name, allocated, spent, note, extra)
        select im.new_id, v_new, m.new_id, i.position, i.name,
               case when p_amounts = 'none' then 0 else i.allocated end,
               case when p_amounts = 'all' then i.spent else 0 end,
               i.note,
               (select coalesce(jsonb_object_agg(cm.new_id::text, e.value), '{}'::jsonb)
                from jsonb_each(i.extra) e join _dup_column_map cm on cm.old_id::text = e.key)
        from items i
        join _dup_chapter_map m on m.old_id = i.chapter_id
        join _dup_item_map im on im.old_id = i.id
        where i.budget_id = p_budget;
    if p_amounts = 'all' then
        perform _copy_item_spending(p_budget, v_new,
            (select array_agg(old_id order by old_id) from _dup_item_map),
            (select array_agg(new_id order by old_id) from _dup_item_map));
    end if;

    -- podrobná práva rolí (jako create_year); skryté volitelné sloupce dostanou nová id
    insert into role_chapter_rights (role_id, chapter_id, budget_id, can_allocated, can_extra, can_note,
                                     can_structure, can_columns, hidden, spending)
        select x.role_id, m.new_id, v_new, x.can_allocated, x.can_extra, x.can_note,
               x.can_structure, x.can_columns,
               coalesce((select array_agg(coalesce(cm.new_id::text, h) order by h)
                         from unnest(x.hidden) h left join _dup_column_map cm on cm.old_id::text = h
                         where cm.new_id is not null or h in ('allocated', 'spent', 'remaining', 'note')), '{}'),
               x.spending
        from role_chapter_rights x join _dup_chapter_map m on m.old_id = x.chapter_id
        where x.budget_id = p_budget;

    -- ve stejném roce hned za zdroj (jinak pořadí určí trigger budgets_position)
    if p_year = v_src.year then
        select array_agg(id order by position, created_at, code) into v_ids from budgets where year = p_year and id <> v_new;
        perform move_budget(v_new, array_position(v_ids, p_budget));
    end if;
    return v_new;
end $$;

