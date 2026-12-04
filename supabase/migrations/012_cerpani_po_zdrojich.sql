-- =============================================================================
-- Rozpočet ČSMP – migrace 012: čerpání po zdrojích financování
--
-- Spusťte jednou v Supabase → SQL Editor (po 011_presun_polozky_sloupce.sql).
--
-- Zdroje financování jsou příjmové položky rozpočtu. U výdajové položky se čerpání zadává
-- po zdrojích (tabulka item_spending: kolik položka čerpá z které příjmové položky).
--   * items.spent výdajové položky = součet čerpání ze zdrojů + případná část „bez určení zdroje“
--     (starší data: dosavadní čerpání zůstane celé jako „bez určení zdroje“, nic se neztratí),
--   * items.spent příjmové položky = součet čerpání všech výdajů z tohoto zdroje + případná
--     ručně zadaná část (dosavadní hodnoty se zachovají a čerpání z výdajů se k nim přičítá).
-- Sloupec „Čerpáno“ v tabulce i souhrn (dashboard) tak dál počítají s items.spent.
--
-- Nové podrobné právo role v hlavní kapitole (role_chapter_rights.spending):
--   'none' = rozpad čerpání po zdrojích nevidí (vidí jen součet ve sloupci Čerpáno) – výchozí,
--   'view' = rozpad vidí v okně položky, nemění ho,
--   'edit' = rozpad vidí a mění (jen role s právem 'edit' k rozpočtu; u práva 'read' platí jako 'view').
-- Správce rozpočtu a administrátor smí vždy vše. Rozpad čerpání databáze vydá jen tomu, kdo ho smí vidět.
-- =============================================================================

-- ----------------------------------------------------------------- tabulky

alter table public.role_chapter_rights
    add column if not exists spending text not null default 'none' check (spending in ('none', 'view', 'edit'));

-- Pořadové číslo změny rozpadu čerpání: změna rozpadu tak zvýší verzi položky (souběžné úpravy).
alter table public.items add column if not exists spending_rev int not null default 0;

create table public.item_spending (
    item_id   uuid not null references public.items (id) on delete cascade,
    -- zdroj (příjmovou položku), ze kterého se čerpá, nelze smazat (kontrola na konci příkazu,
    -- takže smazání celého rozpočtu nebo roku projde)
    source_id uuid not null references public.items (id),
    budget_id uuid not null references public.budgets (id) on delete cascade,
    amount    numeric(14, 2) not null check (amount > 0),
    primary key (item_id, source_id),
    check (item_id <> source_id)
);
create index item_spending_source_idx on public.item_spending (source_id);
create index item_spending_budget_idx on public.item_spending (budget_id);

-- ----------------------------------------------------------------- výsledná práva uživatele

drop function public.my_chapter_rights(int);
drop function public._chapter_rights(uuid);

-- Jako v migraci 009, navíc spending ('none' | 'view' | 'edit'). Kdo smí rozpad čerpání měnit,
-- smí měnit i čerpáno výdajových položek.
create function public._chapter_rights(p_chapter uuid)
returns table (chapter_id uuid, level text, allocated boolean, spent boolean, extra boolean,
               note boolean, structure boolean, columns boolean, hidden text[], spending text)
language plpgsql stable security definer set search_path = public as $$
#variable_conflict use_column
declare
    v_root uuid := public._root_chapter(p_chapter);
    v_budget uuid;
    v_kind text;
    v_level text;
begin
    select c.budget_id, c.kind into v_budget, v_kind from public.chapters c where c.id = v_root;
    if v_budget is null then return; end if;
    v_level := public.budget_access(v_budget);
    if v_level is null then return; end if;
    if v_level in ('admin', 'manage') then
        return query select v_root, v_level, true, true, true, true, true, true, '{}'::text[], 'edit'::text;
        return;
    end if;
    return query
    with r as (
        select rp.access as acc, x.can_allocated as a, x.can_extra as e, x.can_note as n,
               x.can_structure as s, x.can_columns as k, coalesce(x.hidden, '{}'::text[]) as h,
               coalesce(x.spending, 'none') as sp
        from public.budgets b
        join public.role_permissions rp on rp.budget_code in (b.code, '*')
        join public.user_roles ur on ur.role_id = rp.role_id and ur.user_id = auth.uid()
        left join public.role_chapter_rights x on x.role_id = rp.role_id and x.chapter_id = v_root
        where b.id = v_budget
    )
    select v_root, v_level,
        v_kind = 'expense' and coalesce(bool_or(r.acc = 'edit' and coalesce(r.a, true)), false),
        v_kind = 'expense' and coalesce(bool_or(r.acc = 'edit' and r.sp = 'edit'), false),
        v_kind = 'expense' and coalesce(bool_or(r.acc = 'edit' and coalesce(r.e, true)), false),
        v_kind = 'expense' and coalesce(bool_or(r.acc = 'edit' and coalesce(r.n, true)), false),
        v_kind = 'expense' and coalesce(bool_or(r.acc = 'edit' and coalesce(r.s, true)), false),
        v_kind = 'expense' and coalesce(bool_or(r.acc = 'edit' and coalesce(r.k, false)), false),
        coalesce((select array_agg(distinct hh order by hh) from r r1, unnest(r1.h) hh
                  where not exists (select 1 from r r2 where not (r2.h @> array[hh]))), '{}'::text[]),
        case
            when v_kind <> 'expense' then 'none'
            when coalesce(bool_or(r.acc = 'edit' and r.sp = 'edit'), false) then 'edit'
            when coalesce(bool_or(r.sp in ('view', 'edit')), false) then 'view'
            else 'none'
        end
    from r;
end $$;

-- Jedno právo ke kapitole: 'allocated' | 'spent' | 'extra' | 'note' | 'structure' | 'columns'
-- | 'spending_view' | 'spending_edit'.
create or replace function public._can(p_chapter uuid, p_what text) returns boolean
language sql stable security definer set search_path = public as $$
    select coalesce((
        select case p_what
            when 'allocated' then r.allocated when 'spent' then r.spent when 'extra' then r.extra
            when 'note' then r.note when 'structure' then r.structure when 'columns' then r.columns
            when 'spending_view' then r.spending in ('view', 'edit')
            when 'spending_edit' then r.spending = 'edit'
        end
        from public._chapter_rights(p_chapter) r
    ), false)
$$;

create function public.my_chapter_rights(p_year int)
returns table (chapter_id uuid, level text, allocated boolean, spent boolean, extra boolean,
               note boolean, structure boolean, columns boolean, hidden text[], spending text)
language sql stable set search_path = public as $$
    select r.* from public.budgets b
    join public.chapters c on c.budget_id = b.id and c.parent_id is null
    cross join lateral public._chapter_rights(c.id) r
    where b.year = p_year
$$;

-- ----------------------------------------------------------------- čtení rozpadu (RLS)

alter table public.item_spending enable row level security;
create policy item_spending_select on public.item_spending for select to authenticated
    using (exists (select 1 from public.items i where i.id = item_id and public._can(i.chapter_id, 'spending_view')));
-- zápis jen přes funkci save_item (žádná pravidla ani práva pro insert/update/delete)
grant select on public.item_spending to authenticated;
revoke all on public.item_spending from anon;

-- ----------------------------------------------------------------- součty a kontroly

-- Změna čerpání ze zdroje se promítne do čerpáno příjmové položky (o rozdíl).
create function public.tg_item_spending_sync() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_prev text := coalesce(current_setting('rozpocet.system', true), '');
begin
    -- kopie rozpočtu: čerpáno zdrojů se kopíruje i se součty
    if coalesce(current_setting('rozpocet.spending_copy', true), '') = 'on' then return null; end if;
    perform set_config('rozpocet.system', 'on', true);
    if tg_op in ('UPDATE', 'DELETE') then
        update public.items set spent = spent - old.amount where id = old.source_id;
    end if;
    if tg_op in ('INSERT', 'UPDATE') then
        update public.items set spent = spent + new.amount where id = new.source_id;
    end if;
    perform set_config('rozpocet.system', v_prev, true);
    return null;
end $$;

create trigger item_spending_sync after insert or update or delete on public.item_spending
    for each row execute function public.tg_item_spending_sync();

-- Čerpáno nesmí klesnout pod rozpad: u výdaje pod součet zdrojů, u příjmu pod čerpání výdajů z něj.
create function public.tg_item_spent_sources() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_kind text;
    v_sum numeric;
begin
    if public._is_system() then return new; end if;
    select kind into v_kind from public.chapters where id = new.chapter_id;
    if v_kind = 'expense' then
        select coalesce(sum(amount), 0) into v_sum from public.item_spending where item_id = new.id;
        if new.spent < v_sum then
            raise exception 'Čerpáno (% Kč) nesmí být nižší než součet čerpání ze zdrojů (% Kč).', new.spent, v_sum
                using errcode = 'RB400';
        end if;
    else
        select coalesce(sum(amount), 0) into v_sum from public.item_spending where source_id = new.id;
        if new.spent < v_sum then
            raise exception 'Čerpáno příjmu (% Kč) nesmí být nižší než čerpání výdajů z tohoto zdroje (% Kč).', new.spent, v_sum
                using errcode = 'RB400';
        end if;
    end if;
    return new;
end $$;

create trigger items_spent_sources before update of spent on public.items
    for each row when (new.spent < old.spent) execute function public.tg_item_spent_sources();

-- Položka s rozpadem čerpání (nebo zdroj, ze kterého se čerpá) nesmí přejít mezi výdaje a příjmy.
create function public.tg_item_spending_kind() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    if (select kind from public.chapters where id = new.chapter_id) is distinct from
       (select kind from public.chapters where id = old.chapter_id)
       and exists (select 1 from public.item_spending where item_id = new.id or source_id = new.id) then
        raise exception 'Položka „%“ má čerpání po zdrojích nebo se z ní čerpá, proto ji nelze přesunout mezi výdaje a příjmy.', new.name
            using errcode = 'RB400';
    end if;
    return null;
end $$;

create trigger items_spending_kind after update of chapter_id on public.items
    for each row when (new.chapter_id is distinct from old.chapter_id) execute function public.tg_item_spending_kind();

create function public.tg_chapter_spending_kind() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    if exists (select 1 from public.items i join public.item_spending s on s.item_id = i.id or s.source_id = i.id
               where i.chapter_id = new.id) then
        raise exception 'Kapitola „%“ obsahuje položky s čerpáním po zdrojích nebo zdroje, ze kterých se čerpá, proto ji nelze přesunout mezi výdaje a příjmy.', new.name
            using errcode = 'RB400';
    end if;
    return null;
end $$;

create trigger chapters_spending_kind after update of kind on public.chapters
    for each row when (new.kind is distinct from old.kind) execute function public.tg_chapter_spending_kind();

-- ----------------------------------------------------------------- uložení položky i s rozpadem čerpání

-- Jako update_item; p_sources = { "<id příjmové položky>": částka } nahradí rozpad čerpání položky
-- (null = rozpad se nemění). p_spent je celé čerpáno (součet zdrojů + část bez určení zdroje).
create function public.save_item(
    p_item uuid, p_version int, p_name text, p_allocated numeric, p_spent numeric,
    p_note text, p_extra jsonb, p_sources jsonb
) returns public.items
language plpgsql security definer set search_path = public as $$
declare
    v_row public.items;
    v_kind text;
    v_new jsonb;
    v_old jsonb;
begin
    if p_sources is null then
        return public.update_item(p_item, p_version, p_name, p_allocated, p_spent, p_note, p_extra);
    end if;
    select * into v_row from items where id = p_item;
    if not found then perform _conflict('Položku'); end if;
    perform _require_edit(v_row.budget_id);
    perform _lock_budget(v_row.budget_id);
    select * into v_row from items where id = p_item;
    if v_row.version <> p_version then perform _conflict('Položku'); end if;
    if jsonb_typeof(p_sources) <> 'object' then
        raise exception 'Neplatné čerpání po zdrojích.' using errcode = 'RB400';
    end if;
    select coalesce(jsonb_object_agg(e.key, round((e.value #>> '{}')::numeric, 2)), '{}'::jsonb) into v_new
    from jsonb_each(p_sources) e where round((e.value #>> '{}')::numeric, 2) > 0;
    select kind into v_kind from chapters where id = v_row.chapter_id;
    if v_kind <> 'expense' and v_new <> '{}'::jsonb then
        raise exception 'Čerpání po zdrojích se zadává jen u výdajových položek.' using errcode = 'RB400';
    end if;
    if exists (select 1 from jsonb_object_keys(v_new) k where not exists (
        select 1 from items i join chapters c on c.id = i.chapter_id
        where i.id::text = k and i.budget_id = v_row.budget_id and c.kind = 'income')) then
        raise exception 'Zdroj financování mezitím smazal nebo přesunul jiný uživatel.' using errcode = 'RB409';
    end if;
    select coalesce(jsonb_object_agg(source_id::text, amount), '{}'::jsonb) into v_old
    from item_spending where item_id = p_item;
    if v_new <> v_old then
        if not _can(v_row.chapter_id, 'spending_edit') then
            perform _deny('Nemáte oprávnění měnit čerpání po zdrojích v této kapitole.');
        end if;
        delete from item_spending where item_id = p_item and not (v_new ? source_id::text);
        insert into item_spending (item_id, source_id, budget_id, amount)
            select p_item, e.key::uuid, v_row.budget_id, (e.value #>> '{}')::numeric from jsonb_each(v_new) e
            on conflict (item_id, source_id) do update set amount = excluded.amount
            where item_spending.amount <> excluded.amount;
        if coalesce(p_spent, 0) < (select coalesce(sum(amount), 0) from item_spending where item_id = p_item) then
            raise exception 'Čerpáno nesmí být nižší než součet čerpání ze zdrojů.' using errcode = 'RB400';
        end if;
    end if;
    update items set name = coalesce(p_name, ''), allocated = coalesce(p_allocated, 0), spent = coalesce(p_spent, 0),
                     note = coalesce(p_note, ''), extra = _clean_extra(v_row.chapter_id, p_extra),
                     spending_rev = spending_rev + case when v_new <> v_old then 1 else 0 end
    where id = p_item
    returning * into v_row;
    return v_row;
end $$;

-- ----------------------------------------------------------------- nastavení podrobných práv (administrátor)

drop function public.set_chapter_rights(uuid, uuid, boolean, boolean, boolean, boolean, boolean, text[]);

-- Jako v migraci 009, navíc p_spending ('none' | 'view' | 'edit'; null = ponechat, u nového řádku 'none').
create function public.set_chapter_rights(
    p_role uuid, p_chapter uuid, p_allocated boolean, p_extra boolean, p_note boolean,
    p_structure boolean, p_columns boolean, p_hidden text[], p_spending text default null
) returns void
language plpgsql set search_path = public as $$
begin
    if not public.is_admin() then
        raise exception 'Podrobná práva nastavuje jen administrátor.' using errcode = '42501';
    end if;
    if p_spending is not null and p_spending not in ('none', 'view', 'edit') then
        raise exception 'Neplatné právo k čerpání po zdrojích.' using errcode = 'RB400';
    end if;
    insert into role_chapter_rights (role_id, chapter_id, budget_id, can_allocated, can_extra, can_note,
                                     can_structure, can_columns, hidden, spending)
    select p_role, p_chapter, c.budget_id, coalesce(p_allocated, true), coalesce(p_extra, true), coalesce(p_note, true),
           coalesce(p_structure, true), coalesce(p_columns, false),
           coalesce((select array_agg(distinct h order by h) from unnest(p_hidden) h where h is not null and h <> ''), '{}'),
           coalesce(p_spending, 'none')
    from chapters c where c.id = p_chapter
    on conflict (role_id, chapter_id) do update set
        can_allocated = excluded.can_allocated, can_extra = excluded.can_extra, can_note = excluded.can_note,
        can_structure = excluded.can_structure, can_columns = excluded.can_columns, hidden = excluded.hidden,
        spending = coalesce(p_spending, role_chapter_rights.spending);
    if not found then
        raise exception 'Kapitola mezitím byla smazána.' using errcode = 'RB409';
    end if;
end $$;

-- ----------------------------------------------------------------- kopie roku a rozpočtu

-- Jako v migraci 009 (+ where true z 010); podrobná práva se kopírují i s právem k čerpání po zdrojích.
-- Čerpání se v novém roce vynuluje, rozpad čerpání se tedy nekopíruje.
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
    delete from _chapter_map where true;
    delete from _column_map where true;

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
end $$;

-- Zkopíruje rozpad čerpání rozpočtu p_from do kopie p_to (p_old[i] → p_new[i] = id položek).
-- Čerpáno zdrojů už rozpad obsahuje (položky se kopírují i s čerpáním), součty se znovu nepřičítají.
create function public._copy_item_spending(p_from uuid, p_to uuid, p_old uuid[], p_new uuid[]) returns void
language plpgsql security definer set search_path = public as $$
begin
    if not public.is_admin() then
        raise exception 'Rozpočet může zkopírovat jen administrátor.' using errcode = '42501';
    end if;
    perform set_config('rozpocet.spending_copy', 'on', true);
    with m as (select * from unnest(p_old, p_new) as t(old_id, new_id))
    insert into item_spending (item_id, source_id, budget_id, amount)
        select mi.new_id, ms.new_id, p_to, s.amount
        from item_spending s
        join m mi on mi.old_id = s.item_id
        join m ms on ms.old_id = s.source_id
        join items i on i.id = mi.new_id and i.budget_id = p_to
        where s.budget_id = p_from;
    perform set_config('rozpocet.spending_copy', '', true);
end $$;

-- Jako v migraci 008 (+ where true z 010); při 'all' (zachovat i čerpáno) se zkopíruje i rozpad čerpání.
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
    if v_code !~ '^[A-Z0-9_]{1,20}$' then
        raise exception 'Kód rozpočtu smí obsahovat jen písmena A–Z, číslice a podtržítko (max. 20 znaků).' using errcode = 'RB400';
    end if;
    if exists (select 1 from budgets where year = p_year and code = v_code) then
        raise exception 'Rozpočet % už v roce % existuje.', v_code, p_year using errcode = 'RB400';
    end if;

    insert into budgets (year, code, name)
        values (p_year, v_code, coalesce(nullif(btrim(coalesce(p_name, '')), ''), v_code))
        returning id into v_new;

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

    -- ve stejném roce hned za zdroj (jinak pořadí určí trigger budgets_position)
    if p_year = v_src.year then
        select array_agg(id order by position, created_at, code) into v_ids from budgets where year = p_year and id <> v_new;
        perform move_budget(v_new, array_position(v_ids, p_budget));
    end if;
    return v_new;
end $$;

-- ----------------------------------------------------------------- práva k funkcím a realtime

revoke execute on function
    public._chapter_rights(uuid), public.my_chapter_rights(int),
    public.set_chapter_rights(uuid, uuid, boolean, boolean, boolean, boolean, boolean, text[], text),
    public.save_item(uuid, int, text, numeric, numeric, text, jsonb, jsonb),
    public.tg_item_spending_sync(), public.tg_item_spent_sources(), public.tg_item_spending_kind(),
    public.tg_chapter_spending_kind(), public._copy_item_spending(uuid, uuid, uuid[], uuid[])
from public, anon;
grant execute on function
    public.my_chapter_rights(int),
    public.set_chapter_rights(uuid, uuid, boolean, boolean, boolean, boolean, boolean, text[], text),
    public.save_item(uuid, int, text, numeric, numeric, text, jsonb, jsonb),
    -- interní, volají je funkce a pravidla výše
    public._chapter_rights(uuid), public._copy_item_spending(uuid, uuid, uuid[], uuid[])
to authenticated;

alter publication supabase_realtime add table public.item_spending;
