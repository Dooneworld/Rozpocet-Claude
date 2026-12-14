-- =============================================================================
-- Rozpočet ČSMP – migrace 047: vlastní barva kapitol a podkapitol
--
-- Spouští se automaticky po sloučení do main.
--
--   * chapters.hue = barevný odstín kapitoly (0–359, odstín v barevném prostoru OKLCH); null = výchozí
--     (hlavní kapitola modrá jako dosud, podkapitola přebírá barvu nadřazené kapitoly). Světlost, sytost
--     a průhlednost dopočítává aplikace stejně jako u výchozí modré – mění se jen barevný základ.
--   * Nové právo role roles.can_color_chapters („Barvy kapitol“, nastavuje se na kartě Oprávnění).
--     Barvu smí měnit administrátor vždy, ostatní jen s tímto právem a s právem úprav k rozpočtu.
--     Zamčenou kapitolu (sama nebo nadřazená) ani kapitolu v uzavřeném roce přebarvit nelze.
--   * Změna barvy se nezapisuje do historie a neposílá upozornění (je jen vzhledová).
--   * Kopie roku a rozpočtu přenášejí barvu kapitol (create_year a duplicate_budget jako v 032 a 040,
--     navíc sloupec hue).
-- =============================================================================

alter table public.chapters add column if not exists hue smallint;
alter table public.chapters drop constraint if exists chapters_hue_check;
alter table public.chapters add constraint chapters_hue_check check (hue is null or (hue >= 0 and hue < 360));
alter table public.roles add column if not exists can_color_chapters boolean not null default false;

-- ----------------------------------------------------------------- kdo smí měnit barvu kapitol

create or replace function public.can_color_chapters() returns boolean
language sql stable security definer set search_path = public as $$
    select public.is_admin() or exists (
        select 1 from public.user_roles ur join public.roles r on r.id = ur.role_id
        where ur.user_id = auth.uid() and r.can_color_chapters
    )
$$;

-- Barvu hlídá i trigger (tabulku lze měnit i mimo aplikaci); zápisy bez přihlášení (SQL Editor, obnova
-- zálohy) nehlídá, stejně jako ostatní práva.
create or replace function public.tg_chapter_hue_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_lock uuid;
begin
    if new.hue is not distinct from old.hue or public._is_system() then return new; end if;
    if not public.can_color_chapters() then
        perform _deny('Nemáte oprávnění měnit barvu kapitol.');
    end if;
    v_lock := _chapter_lock(old.id);
    if v_lock is not null then perform _locked_chapter_error(v_lock); end if;
    return new;
end $$;

drop trigger if exists chapters_hue_guard on public.chapters;
create trigger chapters_hue_guard before update of hue on public.chapters
    for each row execute function public.tg_chapter_hue_guard();

-- Nastaví barvu kapitoly (null = výchozí). Bez kontroly verze – barva jen mění vzhled.
create or replace function public.set_chapter_hue(p_chapter uuid, p_hue int) returns public.chapters
language plpgsql set search_path = public as $$
declare
    v_row public.chapters;
begin
    select * into v_row from chapters where id = p_chapter;
    if not found then perform _conflict('Kapitolu'); end if;
    perform _require_edit(v_row.budget_id);
    if not public.can_color_chapters() then
        perform _deny('Nemáte oprávnění měnit barvu kapitol.');
    end if;
    if p_hue is not null and (p_hue < 0 or p_hue >= 360) then
        raise exception 'Neplatná barva kapitoly.' using errcode = 'RB400';
    end if;
    if v_row.hue is not distinct from p_hue then return v_row; end if;
    update chapters set hue = p_hue where id = p_chapter returning * into v_row;
    return v_row;
end $$;

revoke execute on function public.can_color_chapters(), public.set_chapter_hue(uuid, int) from public, anon;
grant execute on function public.can_color_chapters(), public.set_chapter_hue(uuid, int) to authenticated;

-- ----------------------------------------------------------------- kopie roku a rozpočtu přenesou barvu

-- create_year: jako v migraci 032, navíc sloupec hue.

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
        insert into chapters (id, budget_id, parent_id, kind, position, name, amount_order, hue)
            select m.new_id, v_new_budget, null, c.kind, c.position, c.name, c.amount_order, c.hue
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
                                         can_structure, can_columns, hidden, spending, can_finalize)
            select x.role_id, m.new_id, v_new_budget, x.can_allocated, x.can_extra, x.can_note,
                   x.can_structure, x.can_columns,
                   coalesce((select array_agg(coalesce(cm.new_id::text, h) order by h)
                             from unnest(x.hidden) h left join _column_map cm on cm.old_id::text = h
                             where cm.new_id is not null or h in ('allocated', 'spent', 'remaining', 'note')), '{}'),
                   x.spending, x.can_finalize
            from role_chapter_rights x join _chapter_map m on m.old_id = x.chapter_id
            where x.budget_id = b.id;
    end loop;
    perform set_config('rozpocet.copying_year', '', true);
end $$;

-- duplicate_budget: jako v migraci 040, navíc sloupec hue.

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

    -- kopie pod novým kódem je nový rozpočet: vidí ho jen ten, kdo ho založil (trigger budgets_manager_grant)
    -- a administrátor; ostatním přístup přidá administrátor (migrace 040)

    create temporary table if not exists _dup_chapter_map (old_id uuid primary key, new_id uuid not null) on commit drop;
    create temporary table if not exists _dup_column_map (old_id uuid primary key, new_id uuid not null) on commit drop;
    create temporary table if not exists _dup_item_map (old_id uuid primary key, new_id uuid not null) on commit drop;
    delete from _dup_chapter_map where true;
    delete from _dup_column_map where true;
    delete from _dup_item_map where true;

    insert into _dup_chapter_map (old_id, new_id) select id, gen_random_uuid() from chapters where budget_id = p_budget;
    insert into chapters (id, budget_id, parent_id, kind, position, name, amount_order, hue)
        select m.new_id, v_new, null, c.kind, c.position, c.name, c.amount_order, c.hue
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
                                     can_structure, can_columns, hidden, spending, can_finalize)
        select x.role_id, m.new_id, v_new, x.can_allocated, x.can_extra, x.can_note,
               x.can_structure, x.can_columns,
               coalesce((select array_agg(coalesce(cm.new_id::text, h) order by h)
                         from unnest(x.hidden) h left join _dup_column_map cm on cm.old_id::text = h
                         where cm.new_id is not null or h in ('allocated', 'spent', 'remaining', 'note')), '{}'),
               x.spending, x.can_finalize
        from role_chapter_rights x join _dup_chapter_map m on m.old_id = x.chapter_id
        where x.budget_id = p_budget;

    -- ve stejném roce hned za zdroj (jinak pořadí určí trigger budgets_position)
    if p_year = v_src.year then
        select array_agg(id order by position, created_at, code) into v_ids from budgets where year = p_year and id <> v_new;
        perform move_budget(v_new, array_position(v_ids, p_budget));
    end if;
    return v_new;
end $$;
