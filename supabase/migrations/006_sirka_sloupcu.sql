-- Rozpočet ČSMP – migrace 006: šířka volitelných sloupců
--
-- Spusťte jednou v Supabase → SQL Editor (po 005_poradi_rozpoctu.sql).
-- - Volitelný sloupec má nastavitelnou šířku v px (chapter_columns.width, 40–600; null = výchozí 110 px).
-- - Šířku mění ten, kdo smí spravovat sloupce (administrátor nebo role s právem ke sloupcům),
--   funkcí set_column_width. Kopie roku a přesun kapitoly šířku zachovají.

alter table public.chapter_columns add column width int check (width between 40 and 600);

-- Nastaví šířku sloupce v px; null = výchozí šířka.
create function public.set_column_width(p_column uuid, p_width int) returns public.chapter_columns
language plpgsql set search_path = public as $$
declare
    v_row public.chapter_columns;
begin
    select * into v_row from chapter_columns where id = p_column;
    if not found then raise exception 'Sloupec mezitím smazal jiný uživatel.' using errcode = 'RB409'; end if;
    perform _require_columns(v_row.budget_id);
    if p_width is not null and (p_width < 40 or p_width > 600) then
        raise exception 'Šířka sloupce musí být 40 až 600 px.' using errcode = 'RB400';
    end if;
    update chapter_columns set width = p_width where id = p_column returning * into v_row;
    return v_row;
end $$;

revoke all on function public.set_column_width(uuid, int) from public, anon;
grant execute on function public.set_column_width(uuid, int) to authenticated;

-- Přesun kapitoly: kopie sloupců pro novou hlavní kapitolu převezme i šířku (jinak beze změny proti 003).
create or replace function public._move_chapter_columns(p_chapter uuid, p_old_root uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
    v_new_root uuid := _root_chapter(p_chapter);
begin
    if v_new_root is not distinct from p_old_root then return; end if;
    if v_new_root = p_chapter then
        insert into chapter_columns (chapter_id, budget_id, name, type, position, width)
            select p_chapter, budget_id, name, type, position, width from chapter_columns where chapter_id = p_old_root;
        update chapters set amount_order = (select amount_order from chapters where id = p_old_root) where id = p_chapter;
    end if;
    with recursive sub as (
        select id from chapters where id = p_chapter
        union all
        select c.id from chapters c join sub on c.parent_id = sub.id
    )
    update items set extra = _remap_extra(extra, p_old_root, v_new_root)
    where chapter_id in (select id from sub) and extra <> '{}'::jsonb;
    if p_old_root = p_chapter then
        delete from chapter_columns where chapter_id = p_chapter;
        update chapters set amount_order = array['allocated', 'spent', 'remaining'] where id = p_chapter;
    end if;
end $$;

-- Založení roku kopií: sloupce převezmou i šířku (jinak beze změny proti 003).
create or replace function public.create_year(p_year int, p_source int default null, p_reset_allocated boolean default false)
returns void
language plpgsql set search_path = public as $$
declare
    b record;
    v_new_budget uuid;
begin
    if not public.is_admin() then
        raise exception 'Rok může založit jen administrátor.' using errcode = '42501';
    end if;
    if exists (select 1 from years where year = p_year) then
        raise exception 'Rok % už existuje.', p_year using errcode = 'RB400';
    end if;
    insert into years (year) values (p_year);
    if p_source is null then return; end if;
    if not exists (select 1 from years where year = p_source) then
        raise exception 'Zdrojový rok neexistuje.' using errcode = 'RB400';
    end if;

    create temporary table if not exists _chapter_map (old_id uuid primary key, new_id uuid not null) on commit drop;
    create temporary table if not exists _column_map (old_id uuid primary key, new_id uuid not null) on commit drop;
    delete from _chapter_map;
    delete from _column_map;

    for b in select * from budgets where year = p_source loop
        insert into budgets (year, code, name) values (p_year, b.code, b.name) returning id into v_new_budget;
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
    end loop;
end $$;
