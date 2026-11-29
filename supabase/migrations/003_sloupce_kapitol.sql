-- =============================================================================
-- Rozpočet ČSMP – migrace 003: volitelné sloupce po kapitolách a právo „úpravy + sloupce“.
--
-- Spuštění: Supabase → SQL Editor → vložit celý soubor → Run (po 001 a 002).
--
-- - Volitelné sloupce už nepatří celému rozpočtu, ale hlavní kapitole (chapter_columns);
--   platí pro celý její podstrom. Dosavadní sloupce rozpočtu se zkopírují do každé hlavní
--   kapitoly rozpočtu a hodnoty položek se převedou.
-- - Hlavní kapitola má pořadí tří pevných sloupců částek (chapters.amount_order).
-- - Sloupce a jejich pořadí smí měnit jen administrátor nebo role s právem 'manage'
--   („úpravy + sloupce“), které jinak odpovídá právu 'edit'.
-- - Přesun položky nebo kapitoly do jiné hlavní kapitoly převede hodnoty sloupců podle názvu;
--   z podkapitoly přesunuté na hlavní úroveň se stane kapitola s kopií sloupců původní.
-- =============================================================================

-- ----------------------------------------------------------------- právo „úpravy + sloupce“

alter table public.role_permissions drop constraint role_permissions_access_check;
alter table public.role_permissions add constraint role_permissions_access_check check (access in ('read', 'edit', 'manage'));

-- 'admin' | 'manage' | 'edit' | 'read' | null (bez přístupu); více rolí = nejvyšší právo
create or replace function public.budget_access(p_budget uuid) returns text
language sql stable security definer set search_path = public as $$
    select case
        when auth.uid() is null then null
        when public.is_admin() then 'admin'
        else (
            select case max(case rp.access when 'manage' then 3 when 'edit' then 2 when 'read' then 1 end)
                       when 3 then 'manage' when 2 then 'edit' when 1 then 'read' end
            from public.budgets b
            join public.role_permissions rp on rp.budget_code in (b.code, '*')
            join public.user_roles ur on ur.role_id = rp.role_id and ur.user_id = auth.uid()
            where b.id = p_budget
        )
    end
$$;

create or replace function public.can_edit_budget(p_budget uuid) returns boolean
language sql stable as $$ select coalesce(public.budget_access(p_budget) in ('admin', 'manage', 'edit'), false) $$;

create function public.can_manage_columns(p_budget uuid) returns boolean
language sql stable as $$ select coalesce(public.budget_access(p_budget) in ('admin', 'manage'), false) $$;

-- ----------------------------------------------------------------- sloupce hlavních kapitol

create table public.chapter_columns (
    id         uuid primary key default gen_random_uuid(),
    chapter_id uuid not null,
    budget_id  uuid not null,
    name       text not null check (length(btrim(name)) between 1 and 40),
    type       text not null default 'text' check (type in ('text', 'number')),
    position   int not null default 0,
    created_at timestamptz not null default now(),
    foreign key (chapter_id, budget_id) references public.chapters (id, budget_id) on delete cascade
);
create unique index chapter_columns_name_key on public.chapter_columns (chapter_id, lower(btrim(name)));
create index chapter_columns_budget_idx on public.chapter_columns (budget_id);

alter table public.chapters add column amount_order text[] not null default array['allocated', 'spent', 'remaining']
    check (cardinality(amount_order) = 3 and amount_order @> array['allocated', 'spent', 'remaining']);

alter table public.chapter_columns enable row level security;
create policy chapter_columns_select on public.chapter_columns for select to authenticated
    using (public.can_read_budget(budget_id));
create policy chapter_columns_write on public.chapter_columns for all to authenticated
    using (public.can_manage_columns(budget_id)) with check (public.can_manage_columns(budget_id));

-- pořadí částek hlavní kapitoly smí přímo měnit jen správce sloupců
-- (stav podkapitoly se nekontroluje: při přesunu na hlavní úroveň ho nastaví funkce přesunu)
create function public.tg_chapter_layout_guard() returns trigger
language plpgsql as $$
begin
    if new.amount_order is distinct from old.amount_order and old.parent_id is null and new.parent_id is null
       and auth.uid() is not null and not public.can_manage_columns(new.budget_id) then
        raise exception 'Sloupce smí upravovat jen administrátor nebo role s právem „úpravy + sloupce“.' using errcode = '42501';
    end if;
    return new;
end $$;

create trigger chapters_layout_guard before update of amount_order on public.chapters
    for each row execute function public.tg_chapter_layout_guard();

create or replace function public.tg_version() returns trigger
language plpgsql as $$
begin
    if tg_op = 'INSERT' then
        new.version := 1;
        new.updated_at := now();
        new.updated_by := auth.uid();
        return new;
    end if;
    if (to_jsonb(new) - array['position', 'version', 'updated_at', 'updated_by', 'amount_order'])
       is distinct from (to_jsonb(old) - array['position', 'version', 'updated_at', 'updated_by', 'amount_order']) then
        new.version := old.version + 1;
        new.updated_at := now();
        new.updated_by := auth.uid();
    else
        new.version := old.version;
        new.updated_at := old.updated_at;
        new.updated_by := old.updated_by;
    end if;
    return new;
end $$;

-- ----------------------------------------------------------------- převod sloupců rozpočtu do hlavních kapitol

create temporary table _col_conv (old_id uuid, root_id uuid, new_id uuid);
insert into _col_conv (old_id, root_id, new_id)
    select bc.id, c.id, gen_random_uuid()
    from public.budget_columns bc join public.chapters c on c.budget_id = bc.budget_id and c.parent_id is null;
insert into public.chapter_columns (id, chapter_id, budget_id, name, type, position)
    select v.new_id, v.root_id, bc.budget_id, bc.name, bc.type, bc.position
    from _col_conv v join public.budget_columns bc on bc.id = v.old_id;

-- hlavní kapitola každé položky
create function public._root_chapter(p_chapter uuid) returns uuid
language sql stable security definer set search_path = public as $$
    with recursive up as (
        select id, parent_id from chapters where id = p_chapter
        union all
        select c.id, c.parent_id from chapters c join up on c.id = up.parent_id
    ) select id from up where parent_id is null
$$;

alter table public.items disable trigger items_version;
update public.items i set extra = coalesce((
        select jsonb_object_agg(v.new_id::text, e.value)
        from jsonb_each(i.extra) e join _col_conv v on v.old_id::text = e.key and v.root_id = public._root_chapter(i.chapter_id)
    ), '{}'::jsonb)
where i.extra <> '{}'::jsonb;
alter table public.items enable trigger items_version;

drop function public.add_column(uuid, text, text);
drop function public.update_column(uuid, text, text);
drop function public.delete_column(uuid);
drop function public.move_column(uuid, int);
drop function public._clean_extra(uuid, jsonb);
drop table public.budget_columns;
drop table _col_conv;

-- ----------------------------------------------------------------- pomocné funkce hodnot

-- Ponechá jen hodnoty sloupců hlavní kapitoly položky, jako neprázdný text do 200 znaků.
create function public._clean_extra(p_chapter uuid, p_extra jsonb) returns jsonb
language sql stable as $$
    select coalesce(jsonb_object_agg(e.key, to_jsonb(left(e.value #>> '{}', 200))), '{}'::jsonb)
    from jsonb_each(case when jsonb_typeof(p_extra) = 'object' then p_extra else '{}'::jsonb end) e
    where e.key in (select id::text from public.chapter_columns where chapter_id = public._root_chapter(p_chapter))
      and jsonb_typeof(e.value) in ('string', 'number')
      and coalesce(e.value #>> '{}', '') <> ''
$$;

-- Hodnoty ze sloupců jedné hlavní kapitoly převede na sloupce jiné se stejným názvem; ostatní zahodí.
create function public._remap_extra(p_extra jsonb, p_from_root uuid, p_to_root uuid) returns jsonb
language sql stable security definer set search_path = public as $$
    select case when p_from_root is not distinct from p_to_root then p_extra else coalesce((
        select jsonb_object_agg(t.id::text, e.value)
        from jsonb_each(p_extra) e
        join chapter_columns f on f.id::text = e.key and f.chapter_id = p_from_root
        join chapter_columns t on t.chapter_id = p_to_root and lower(btrim(t.name)) = lower(btrim(f.name))
    ), '{}'::jsonb) end
$$;

-- Po přesunu kapitoly: z podkapitoly se stala hlavní kapitola → dostane kopii sloupců původní hlavní
-- kapitoly; hlavní kapitola se stala podkapitolou nebo změnila hlavní kapitolu → hodnoty podle názvu.
-- Běží s právy vlastníka, protože jde o důsledek přesunu (ten smí každý s právem úprav).
create function public._move_chapter_columns(p_chapter uuid, p_old_root uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
    v_new_root uuid := _root_chapter(p_chapter);
begin
    if v_new_root is not distinct from p_old_root then return; end if;
    if v_new_root = p_chapter then
        insert into chapter_columns (chapter_id, budget_id, name, type, position)
            select p_chapter, budget_id, name, type, position from chapter_columns where chapter_id = p_old_root;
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

-- ----------------------------------------------------------------- operace (nové verze)

create or replace function public.add_item(
    p_chapter uuid, p_index int, p_name text,
    p_allocated numeric default 0, p_spent numeric default 0, p_note text default '',
    p_extra jsonb default '{}'
) returns public.items
language plpgsql set search_path = public as $$
declare
    v_budget uuid;
    v_count int;
    v_row public.items;
begin
    select budget_id into v_budget from chapters where id = p_chapter;
    perform _require_edit(v_budget);
    perform _lock_budget(v_budget);
    select count(*) into v_count from items where chapter_id = p_chapter;
    if p_index is null or p_index < 0 or p_index > v_count then p_index := v_count; end if;
    update items set position = position + 1 where chapter_id = p_chapter and position >= p_index;
    insert into items (budget_id, chapter_id, position, name, allocated, spent, note, extra)
    values (v_budget, p_chapter, p_index, coalesce(p_name, ''), coalesce(p_allocated, 0), coalesce(p_spent, 0),
            coalesce(p_note, ''), _clean_extra(p_chapter, p_extra))
    returning * into v_row;
    return v_row;
end $$;

create or replace function public.update_item(
    p_item uuid, p_version int, p_name text, p_allocated numeric, p_spent numeric,
    p_note text, p_extra jsonb
) returns public.items
language plpgsql set search_path = public as $$
declare
    v_row public.items;
begin
    select * into v_row from items where id = p_item;
    if not found then perform _conflict('Položku'); end if;
    perform _require_edit(v_row.budget_id);
    update items set name = coalesce(p_name, ''), allocated = coalesce(p_allocated, 0), spent = coalesce(p_spent, 0),
                     note = coalesce(p_note, ''), extra = _clean_extra(v_row.chapter_id, p_extra)
    where id = p_item and version = p_version
    returning * into v_row;
    if not found then perform _conflict('Položku'); end if;
    return v_row;
end $$;

create or replace function public.move_item(p_item uuid, p_version int, p_target uuid, p_index int) returns void
language plpgsql set search_path = public as $$
declare
    v_row public.items;
    v_target_budget uuid;
    v_count int;
begin
    select * into v_row from items where id = p_item;
    if not found then perform _conflict('Položku'); end if;
    perform _require_edit(v_row.budget_id);
    perform _lock_budget(v_row.budget_id);
    select * into v_row from items where id = p_item;
    if p_version is not null and v_row.version <> p_version then perform _conflict('Položku'); end if;
    select budget_id into v_target_budget from chapters where id = p_target;
    if v_target_budget is distinct from v_row.budget_id then
        raise exception 'Cílová kapitola neexistuje nebo patří do jiného rozpočtu.' using errcode = 'RB400';
    end if;
    -- vyjmout ze zdrojového seznamu
    update items set position = -1 where id = p_item;
    update items set position = position - 1 where chapter_id = v_row.chapter_id and position > v_row.position;
    -- vložit do cílového
    select count(*) into v_count from items where chapter_id = p_target and id <> p_item;
    if p_index is null or p_index < 0 or p_index > v_count then p_index := v_count; end if;
    update items set position = position + 1 where chapter_id = p_target and id <> p_item and position >= p_index;
    -- hodnoty volitelných sloupců převést podle názvu na sloupce cílové hlavní kapitoly
    update items set chapter_id = p_target, position = p_index,
                     extra = _remap_extra(extra, _root_chapter(v_row.chapter_id), _root_chapter(p_target))
    where id = p_item;
    perform _renumber_items(v_row.chapter_id);
    perform _renumber_items(p_target);
end $$;

create or replace function public.move_chapter(p_chapter uuid, p_version int, p_parent uuid, p_kind text, p_index int) returns void
language plpgsql set search_path = public as $$
declare
    v_row public.chapters;
    v_kind text := p_kind;
    v_count int;
    v_old_root uuid;
begin
    select * into v_row from chapters where id = p_chapter;
    if not found then perform _conflict('Kapitolu'); end if;
    perform _require_edit(v_row.budget_id);
    perform _lock_budget(v_row.budget_id);
    select * into v_row from chapters where id = p_chapter;
    v_old_root := _root_chapter(p_chapter);
    if p_version is not null and v_row.version <> p_version then perform _conflict('Kapitolu'); end if;

    if p_parent is not null then
        select kind into v_kind from chapters where id = p_parent and budget_id = v_row.budget_id;
        if not found then raise exception 'Cílová kapitola neexistuje.' using errcode = 'RB400'; end if;
        if exists (
            with recursive sub as (
                select id from chapters where id = p_chapter
                union all
                select c.id from chapters c join sub on c.parent_id = sub.id
            ) select 1 from sub where id = p_parent
        ) then
            raise exception 'Kapitolu nelze přesunout do jejího vlastního podstromu.' using errcode = 'RB400';
        end if;
    else
        v_kind := coalesce(v_kind, v_row.kind);
        if v_kind not in ('expense', 'income') then
            raise exception 'Neznámý druh kapitoly.' using errcode = 'RB400';
        end if;
    end if;

    if v_row.parent_id is null and (p_parent is not null or v_kind <> v_row.kind)
       and (select count(*) from chapters where budget_id = v_row.budget_id and parent_id is null and kind = v_row.kind) = 1 then
        raise exception 'Nelze přesunout poslední % kořenovou kapitolu.',
            case v_row.kind when 'income' then 'příjmovou' else 'výdajovou' end using errcode = 'RB400';
    end if;

    -- vyjmout ze zdrojového seznamu
    update chapters set position = -1 where id = p_chapter;
    perform _renumber_chapters(v_row.budget_id, v_row.parent_id, v_row.kind);
    -- vložit do cílového seznamu
    select count(*) into v_count from chapters
    where budget_id = v_row.budget_id and id <> p_chapter and parent_id is not distinct from p_parent
      and (p_parent is not null or kind = v_kind);
    if p_index is null or p_index < 0 or p_index > v_count then p_index := v_count; end if;
    update chapters set position = position + 1
    where budget_id = v_row.budget_id and id <> p_chapter and parent_id is not distinct from p_parent
      and (p_parent is not null or kind = v_kind) and position >= p_index;
    update chapters set parent_id = p_parent, kind = v_kind, position = p_index where id = p_chapter;
    -- druh (výdaj/příjem) přebírá celý podstrom
    with recursive sub as (
        select id from chapters where parent_id = p_chapter
        union all
        select c.id from chapters c join sub on c.parent_id = sub.id
    )
    update chapters set kind = v_kind where id in (select id from sub) and kind <> v_kind;
    perform _move_chapter_columns(p_chapter, v_old_root);
    -- ve výdajích nesmí žádná položka přesunutého podstromu mít vyčerpáno nad naplánováno
    if v_kind = 'expense' and exists (
        with recursive sub as (
            select id from chapters where id = p_chapter
            union all
            select c.id from chapters c join sub on c.parent_id = sub.id
        ) select 1 from items where chapter_id in (select id from sub) and spent > allocated
    ) then
        raise exception 'Kapitolu nelze přesunout do výdajů: některá položka má přijato víc, než je naplánováno.' using errcode = 'RB400';
    end if;
end $$;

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
        insert into chapter_columns (id, chapter_id, budget_id, name, type, position)
            select cm.new_id, chm.new_id, v_new_budget, cc.name, cc.type, cc.position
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

-- ----------------------------------------------------------------- správa sloupců (admin a „úpravy + sloupce“)

create function public._require_columns(p_budget uuid) returns void
language plpgsql stable as $$
begin
    if p_budget is null or not public.can_manage_columns(p_budget) then
        raise exception 'Sloupce smí upravovat jen administrátor nebo role s právem „úpravy + sloupce“.' using errcode = '42501';
    end if;
end $$;

create function public._renumber_columns(p_root uuid) returns void
language sql as $$
    update chapter_columns c set position = r.rn
    from (select id, row_number() over (order by position, created_at, id) - 1 as rn from chapter_columns where chapter_id = p_root) r
    where c.id = r.id and c.position <> r.rn
$$;

-- Přidá sloupec hlavní kapitole, do které patří p_chapter, na pozici p_index (null = na konec).
create function public.add_column(p_chapter uuid, p_name text, p_type text default 'text', p_index int default null)
returns public.chapter_columns
language plpgsql set search_path = public as $$
declare
    v_root uuid := _root_chapter(p_chapter);
    v_budget uuid;
    v_count int;
    v_row public.chapter_columns;
begin
    select budget_id into v_budget from chapters where id = v_root;
    perform _require_columns(v_budget);
    perform _lock_budget(v_budget);
    select count(*) into v_count from chapter_columns where chapter_id = v_root;
    if p_index is null or p_index < 0 or p_index > v_count then p_index := v_count; end if;
    update chapter_columns set position = position + 1 where chapter_id = v_root and position >= p_index;
    insert into chapter_columns (chapter_id, budget_id, name, type, position)
    values (v_root, v_budget, btrim(coalesce(p_name, '')), coalesce(p_type, 'text'), p_index)
    returning * into v_row;
    return v_row;
end $$;

create function public.update_column(p_column uuid, p_name text, p_type text) returns public.chapter_columns
language plpgsql set search_path = public as $$
declare
    v_row public.chapter_columns;
begin
    select * into v_row from chapter_columns where id = p_column;
    if not found then raise exception 'Sloupec mezitím smazal jiný uživatel.' using errcode = 'RB409'; end if;
    perform _require_columns(v_row.budget_id);
    update chapter_columns set name = btrim(coalesce(p_name, '')), type = coalesce(p_type, type)
    where id = p_column returning * into v_row;
    return v_row;
end $$;

-- Smaže sloupec i jeho hodnoty u položek.
create function public.delete_column(p_column uuid) returns void
language plpgsql set search_path = public as $$
declare
    v_row public.chapter_columns;
begin
    select * into v_row from chapter_columns where id = p_column;
    if not found then return; end if;
    perform _require_columns(v_row.budget_id);
    perform _lock_budget(v_row.budget_id);
    update items set extra = extra - p_column::text where budget_id = v_row.budget_id and extra ? p_column::text;
    delete from chapter_columns where id = p_column;
    perform _renumber_columns(v_row.chapter_id);
end $$;

-- Přesune sloupec na pozici p_index mezi volitelnými sloupci své kapitoly.
create function public.move_column(p_column uuid, p_index int) returns void
language plpgsql set search_path = public as $$
declare
    v_row public.chapter_columns;
    v_ids uuid[];
begin
    select * into v_row from chapter_columns where id = p_column;
    if not found then raise exception 'Sloupec mezitím smazal jiný uživatel.' using errcode = 'RB409'; end if;
    perform _require_columns(v_row.budget_id);
    perform _lock_budget(v_row.budget_id);
    select array_agg(id order by position, created_at) into v_ids from chapter_columns where chapter_id = v_row.chapter_id and id <> p_column;
    v_ids := coalesce(v_ids, '{}');
    p_index := greatest(0, least(coalesce(p_index, cardinality(v_ids)), cardinality(v_ids)));
    v_ids := v_ids[1:p_index] || p_column || v_ids[p_index + 1:];
    update chapter_columns c set position = x.ord - 1
    from unnest(v_ids) with ordinality x(id, ord) where c.id = x.id;
end $$;

-- Pořadí tří pevných sloupců částek hlavní kapitoly.
create function public.set_amount_order(p_chapter uuid, p_order text[]) returns void
language plpgsql set search_path = public as $$
declare
    v_root uuid := _root_chapter(p_chapter);
    v_budget uuid;
begin
    select budget_id into v_budget from chapters where id = v_root;
    perform _require_columns(v_budget);
    if p_order is null or cardinality(p_order) <> 3 or not (p_order @> array['allocated', 'spent', 'remaining']) then
        raise exception 'Neplatné pořadí sloupců.' using errcode = 'RB400';
    end if;
    update chapters set amount_order = p_order where id = v_root;
end $$;

-- ----------------------------------------------------------------- práva k funkcím a realtime

revoke execute on function
    public.can_manage_columns(uuid), public._root_chapter(uuid), public._clean_extra(uuid, jsonb),
    public._remap_extra(jsonb, uuid, uuid), public._move_chapter_columns(uuid, uuid),
    public._require_columns(uuid), public._renumber_columns(uuid),
    public.add_column(uuid, text, text, int), public.update_column(uuid, text, text),
    public.delete_column(uuid), public.move_column(uuid, int), public.set_amount_order(uuid, text[])
from public, anon;
grant execute on function
    public.can_manage_columns(uuid),
    public.add_column(uuid, text, text, int), public.update_column(uuid, text, text),
    public.delete_column(uuid), public.move_column(uuid, int), public.set_amount_order(uuid, text[]),
    -- interní, volají je funkce výše (běží s právy volajícího)
    public._root_chapter(uuid), public._clean_extra(uuid, jsonb), public._remap_extra(jsonb, uuid, uuid),
    public._move_chapter_columns(uuid, uuid), public._require_columns(uuid), public._renumber_columns(uuid)
to authenticated;

alter publication supabase_realtime add table public.chapter_columns;
