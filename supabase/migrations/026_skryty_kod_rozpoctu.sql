-- =============================================================================
-- Rozpočet ČSMP – migrace 026: rozpočet má v aplikaci jen název, kód je skrytý
--
-- Spusťte jednou v Supabase → SQL Editor (po 025_smazani_a_email_uzivatele.sql).
-- Spustit ji lze opakovaně. Existující data se nemění.
--
-- Kód rozpočtu (budgets.code) zůstává jako skrytý interní identifikátor, který spojuje rozpočet
-- napříč roky: práva rolí (role_permissions.budget_code), pořadí záložek, kopie roku a osobní
-- skryté sloupce v aplikaci („rok:KÓD“). Uživatel ho už nevidí ani nezadává:
--   * new_budget_code() – nový jedinečný kód (R + 10 znaků), nekoliduje s žádným rozpočtem
--     ani právem z jiných let (jinak by nový rozpočet zdědil cizí práva);
--   * budgets.code má výchozí hodnotu z new_budget_code() a trigger ji doplní i za prázdný kód;
--   * duplicate_budget bez kódu (p_code null/''): do jiného roku, kde rozpočet není, zachová kód
--     zdroje, jinak vygeneruje nový; kopie pod novým kódem převezme přístupy rolí zdroje;
--     prázdný název = název zdroje.
-- =============================================================================

create or replace function public.new_budget_code() returns text
language plpgsql volatile security definer set search_path = public as $$
declare
    v text;
begin
    loop
        v := 'R' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 10));
        exit when not exists (select 1 from budgets where code = v)
              and not exists (select 1 from role_permissions where budget_code = v);
    end loop;
    return v;
end $$;

revoke all on function public.new_budget_code() from public, anon;
grant execute on function public.new_budget_code() to authenticated;

alter table public.budgets alter column code set default public.new_budget_code();

create or replace function public.tg_budget_code() returns trigger
language plpgsql set search_path = public as $$
begin
    if new.code is null or btrim(new.code) = '' then
        new.code := new_budget_code();
    end if;
    return new;
end $$;

-- název triggeru řadí abecedně před budgets_position (ten podle kódu dědí pořadí z jiného roku)
drop trigger if exists budgets_code on public.budgets;
create trigger budgets_code before insert on public.budgets
    for each row execute function public.tg_budget_code();

-- ----------------------------------------------------------------- kopie rozpočtu bez zadání kódu

create or replace function public.duplicate_budget(p_budget uuid, p_year int, p_code text, p_name text, p_amounts text default 'allocated')
returns uuid
language plpgsql set search_path = public as $$
declare
    v_src budgets%rowtype;
    v_new uuid;
    v_code text := upper(btrim(coalesce(p_code, '')));
    v_ids uuid[];
begin
    if not is_admin() then
        raise exception 'Rozpočet může zkopírovat jen administrátor.' using errcode = '42501';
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

