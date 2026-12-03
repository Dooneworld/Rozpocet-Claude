-- =============================================================================
-- Rozpočet ČSMP – migrace 009: správce rozpočtu a podrobná práva rolí po kapitolách.
--
-- Spusťte jednou v Supabase → SQL Editor (po 008_duplikace_rozpoctu.sql).
--
-- Úrovně práva role k rozpočtu (role_permissions.access) zůstávají, mění se jejich význam:
--   'manage' = SPRÁVCE ROZPOČTU: smí v rozpočtu vše (dříve „úpravy + sloupce“),
--   'edit'   = ÚPRAVY: smí jen to, co mu dovolí podrobná práva po hlavních kapitolách,
--   'read'   = ČTENÍ.
-- Administrátor smí vždy vše.
--
-- Pevná pravidla pro roli s právem 'edit' (platí ve všech rozpočtech):
--   - příjmové kapitoly (včetně jejich položek) mění jen správce rozpočtu a administrátor,
--   - vyčerpáno (u příjmů čerpáno) mění jen správce rozpočtu a administrátor,
--   - hlavní kapitoly zakládá, maže a přesouvá jen správce rozpočtu a administrátor,
--   - pořadí sloupců částek (společné pro rozpočet) mění jen správce rozpočtu a administrátor.
--
-- Podrobná práva (role_chapter_rights) nastavuje administrátor roli pro konkrétní hlavní
-- kapitolu (platí pro celý její podstrom):
--   can_allocated  – měnit naplánované částky,
--   can_extra      – měnit hodnoty volitelných sloupců,
--   can_note       – měnit poznámku,
--   can_structure  – přidávat, mazat, přejmenovávat a přesouvat položky a podkapitoly
--                    (a přejmenovat hlavní kapitolu),
--   can_columns    – přidávat, mazat, upravovat a přehazovat volitelné sloupce kapitoly,
--   hidden         – sloupce, které role nevidí ('allocated', 'spent', 'remaining', 'note'
--                    nebo id volitelného sloupce). Skrytí platí i pro roli s právem 'read'.
-- Bez řádku platí výchozí stav: vše kromě sloupců smí, nic není skryté (stejně jako dosud).
-- Kopie roku podrobná práva přenese do nového roku.
--
-- Zápisová práva hlídají triggery přímo na tabulkách, takže platí pro funkce aplikace
-- i pro přímý zápis přes API. Skrytí sloupců hlídá aplikace (hodnoty se nezobrazí ani nejdou
-- změnit), databáze je uživateli s právem čtení rozpočtu dál vydá.
-- =============================================================================

-- ----------------------------------------------------------------- tabulka podrobných práv

create table public.role_chapter_rights (
    role_id       uuid not null references public.roles (id) on delete cascade,
    chapter_id    uuid not null,
    budget_id     uuid not null,
    can_allocated boolean not null default true,
    can_extra     boolean not null default true,
    can_note      boolean not null default true,
    can_structure boolean not null default true,
    can_columns   boolean not null default false,
    hidden        text[] not null default '{}' check (cardinality(hidden) <= 100),
    primary key (role_id, chapter_id),
    foreign key (chapter_id, budget_id) references public.chapters (id, budget_id) on delete cascade
);
create index role_chapter_rights_chapter_idx on public.role_chapter_rights (chapter_id);
create index role_chapter_rights_budget_idx on public.role_chapter_rights (budget_id);

alter table public.role_chapter_rights enable row level security;
create policy role_chapter_rights_select on public.role_chapter_rights for select to authenticated
    using (public.is_admin() or role_id in (select role_id from public.user_roles where user_id = auth.uid()));
create policy role_chapter_rights_write on public.role_chapter_rights for all to authenticated
    using (public.is_admin()) with check (public.is_admin());

grant select, insert, update, delete on public.role_chapter_rights to authenticated;
revoke all on public.role_chapter_rights from anon;

-- ----------------------------------------------------------------- výsledná práva uživatele

-- Práva přihlášeného uživatele ke kapitole (podle její hlavní kapitoly). Více rolí se sčítá:
-- smí, co smí aspoň jedna role; sloupec je skrytý, jen když ho skrývají všechny role.
-- Bez přístupu k rozpočtu nevrátí žádný řádek.
create function public._chapter_rights(p_chapter uuid)
returns table (chapter_id uuid, level text, allocated boolean, spent boolean, extra boolean,
               note boolean, structure boolean, columns boolean, hidden text[])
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
        return query select v_root, v_level, true, true, true, true, true, true, '{}'::text[];
        return;
    end if;
    return query
    with r as (
        select rp.access as acc, x.can_allocated as a, x.can_extra as e, x.can_note as n,
               x.can_structure as s, x.can_columns as k, coalesce(x.hidden, '{}'::text[]) as h
        from public.budgets b
        join public.role_permissions rp on rp.budget_code in (b.code, '*')
        join public.user_roles ur on ur.role_id = rp.role_id and ur.user_id = auth.uid()
        left join public.role_chapter_rights x on x.role_id = rp.role_id and x.chapter_id = v_root
        where b.id = v_budget
    )
    select v_root, v_level,
        v_kind = 'expense' and coalesce(bool_or(r.acc = 'edit' and coalesce(r.a, true)), false),
        false,
        v_kind = 'expense' and coalesce(bool_or(r.acc = 'edit' and coalesce(r.e, true)), false),
        v_kind = 'expense' and coalesce(bool_or(r.acc = 'edit' and coalesce(r.n, true)), false),
        v_kind = 'expense' and coalesce(bool_or(r.acc = 'edit' and coalesce(r.s, true)), false),
        v_kind = 'expense' and coalesce(bool_or(r.acc = 'edit' and coalesce(r.k, false)), false),
        coalesce((select array_agg(distinct hh order by hh) from r r1, unnest(r1.h) hh
                  where not exists (select 1 from r r2 where not (r2.h @> array[hh]))), '{}'::text[])
    from r;
end $$;

-- Jedno právo ke kapitole: 'allocated' | 'spent' | 'extra' | 'note' | 'structure' | 'columns'.
create function public._can(p_chapter uuid, p_what text) returns boolean
language sql stable security definer set search_path = public as $$
    select coalesce((
        select case p_what
            when 'allocated' then r.allocated when 'spent' then r.spent when 'extra' then r.extra
            when 'note' then r.note when 'structure' then r.structure when 'columns' then r.columns
        end
        from public._chapter_rights(p_chapter) r
    ), false)
$$;

-- Práva přihlášeného uživatele ke všem hlavním kapitolám rozpočtů roku (pro aplikaci).
create function public.my_chapter_rights(p_year int)
returns table (chapter_id uuid, level text, allocated boolean, spent boolean, extra boolean,
               note boolean, structure boolean, columns boolean, hidden text[])
language sql stable set search_path = public as $$
    select r.* from public.budgets b
    join public.chapters c on c.budget_id = b.id and c.parent_id is null
    cross join lateral public._chapter_rights(c.id) r
    where b.year = p_year
$$;

-- Zápis, který je důsledkem už povolené operace (převod hodnot sloupců při přesunu kapitoly).
create function public._is_system() returns boolean
language sql stable as $$ select coalesce(current_setting('rozpocet.system', true), '') = 'on' $$;

-- Bez přihlášení (SQL Editor, záloha), v systémovém zápisu a pro správce rozpočtu se nic nekontroluje.
create function public._rights_bypass(p_budget uuid) returns boolean
language sql stable security definer set search_path = public as $$
    select auth.uid() is null or public._is_system() or coalesce(public.budget_access(p_budget) in ('admin', 'manage'), false)
$$;

create function public._deny(p_message text) returns void
language plpgsql as $$
begin
    raise exception '%', p_message using errcode = '42501';
end $$;

-- ----------------------------------------------------------------- hlídání položek

create function public.tg_item_rights() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_old_root uuid;
    v_new_root uuid;
    v_expected jsonb;
begin
    if public._rights_bypass(case when tg_op = 'DELETE' then old.budget_id else new.budget_id end) then
        return case when tg_op = 'DELETE' then old else new end;
    end if;

    if tg_op = 'DELETE' then
        -- kaskáda po smazání kapitoly: kapitola už neexistuje a její smazání bylo povoleno
        if not exists (select 1 from chapters where id = old.chapter_id) then return old; end if;
        if not _can(old.chapter_id, 'structure') then
            perform _deny('Nemáte oprávnění mazat položky v této kapitole.');
        end if;
        return old;
    end if;

    if tg_op = 'INSERT' then
        if not _can(new.chapter_id, 'structure') then
            perform _deny('Nemáte oprávnění přidávat položky do této kapitoly.');
        end if;
        if new.allocated <> 0 and not _can(new.chapter_id, 'allocated') then
            perform _deny('Nemáte oprávnění měnit naplánované částky v této kapitole.');
        end if;
        if new.spent <> 0 and not _can(new.chapter_id, 'spent') then
            perform _deny('Vyčerpáno smí měnit jen správce rozpočtu nebo administrátor (nemáte oprávnění).');
        end if;
        if new.note <> '' and not _can(new.chapter_id, 'note') then
            perform _deny('Nemáte oprávnění měnit poznámky v této kapitole.');
        end if;
        if _clean_extra(new.chapter_id, new.extra) <> '{}'::jsonb and not _can(new.chapter_id, 'extra') then
            perform _deny('Nemáte oprávnění měnit volitelné sloupce v této kapitole.');
        end if;
        return new;
    end if;

    -- UPDATE
    if new.chapter_id is distinct from old.chapter_id or new.position is distinct from old.position
       or new.name is distinct from old.name then
        if not _can(old.chapter_id, 'structure') or not _can(new.chapter_id, 'structure') then
            perform _deny('Nemáte oprávnění přejmenovávat, přesouvat ani řadit položky v této kapitole.');
        end if;
    end if;
    if new.allocated is distinct from old.allocated and not _can(new.chapter_id, 'allocated') then
        perform _deny('Nemáte oprávnění měnit naplánované částky v této kapitole.');
    end if;
    if new.spent is distinct from old.spent and not _can(new.chapter_id, 'spent') then
        perform _deny('Vyčerpáno smí měnit jen správce rozpočtu nebo administrátor (nemáte oprávnění).');
    end if;
    if new.note is distinct from old.note and not _can(new.chapter_id, 'note') then
        perform _deny('Nemáte oprávnění měnit poznámky v této kapitole.');
    end if;
    if new.extra is distinct from old.extra then
        v_expected := old.extra;
        if new.chapter_id is distinct from old.chapter_id then
            v_old_root := _root_chapter(old.chapter_id);
            v_new_root := _root_chapter(new.chapter_id);
            v_expected := _remap_extra(old.extra, v_old_root, v_new_root);
        end if;
        -- porovnávají se jen hodnoty existujících sloupců (smazaný sloupec se odebere sám)
        if _clean_extra(new.chapter_id, v_expected) is distinct from _clean_extra(new.chapter_id, new.extra)
           and not _can(new.chapter_id, 'extra') then
            perform _deny('Nemáte oprávnění měnit volitelné sloupce v této kapitole.');
        end if;
    end if;
    return new;
end $$;

create trigger items_rights before insert or update or delete on public.items
    for each row execute function public.tg_item_rights();

-- ----------------------------------------------------------------- hlídání kapitol

create function public.tg_chapter_rights() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    if public._rights_bypass(case when tg_op = 'DELETE' then old.budget_id else new.budget_id end) then
        return case when tg_op = 'DELETE' then old else new end;
    end if;

    if tg_op = 'INSERT' then
        if new.parent_id is null then
            perform _deny('Hlavní kapitoly zakládá jen správce rozpočtu nebo administrátor (nemáte oprávnění).');
        end if;
        if not _can(new.parent_id, 'structure') then
            perform _deny('Nemáte oprávnění přidávat podkapitoly do této kapitoly.');
        end if;
        return new;
    end if;

    if tg_op = 'DELETE' then
        if old.parent_id is null then
            perform _deny('Hlavní kapitoly maže jen správce rozpočtu nebo administrátor (nemáte oprávnění).');
        end if;
        -- kaskáda po smazání nadřazené kapitoly
        if not exists (select 1 from chapters where id = old.parent_id) then return old; end if;
        if not _can(old.parent_id, 'structure') then
            perform _deny('Nemáte oprávnění mazat podkapitoly v této kapitole.');
        end if;
        return old;
    end if;

    -- UPDATE: hlídají se název, umístění a druh (verzi, autora a pořadí částek řeší jiné triggery)
    if new.name is not distinct from old.name and new.parent_id is not distinct from old.parent_id
       and new.position is not distinct from old.position and new.kind is not distinct from old.kind then
        return new;
    end if;
    if old.parent_id is null then
        if new.parent_id is not null or new.kind <> old.kind or new.position <> old.position then
            perform _deny('Hlavní kapitoly přesouvá jen správce rozpočtu nebo administrátor (nemáte oprávnění).');
        end if;
        if not _can(old.id, 'structure') then
            perform _deny('Nemáte oprávnění přejmenovat tuto kapitolu.');
        end if;
        return new;
    end if;
    if new.parent_id is null then
        perform _deny('Z podkapitoly smí udělat hlavní kapitolu jen správce rozpočtu nebo administrátor (nemáte oprávnění).');
    end if;
    if not _can(old.id, 'structure') then
        perform _deny('Nemáte oprávnění upravovat ani přesouvat podkapitoly v této kapitole.');
    end if;
    if new.parent_id is distinct from old.parent_id and not _can(new.parent_id, 'structure') then
        perform _deny('Nemáte oprávnění přesunout kapitolu do cílové kapitoly.');
    end if;
    return new;
end $$;

create trigger chapters_rights before insert or update or delete on public.chapters
    for each row execute function public.tg_chapter_rights();

-- Z hlavní kapitoly se stala podkapitola: její podrobná práva už neplatí.
create function public.tg_chapter_rights_cleanup() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    delete from public.role_chapter_rights where chapter_id = new.id;
    return null;
end $$;

create trigger chapters_rights_cleanup after update of parent_id on public.chapters
    for each row when (old.parent_id is null and new.parent_id is not null)
    execute function public.tg_chapter_rights_cleanup();

-- Podrobná práva lze nastavit jen hlavní kapitole.
create function public.tg_role_chapter_rights_check() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    if not exists (select 1 from chapters where id = new.chapter_id and parent_id is null) then
        raise exception 'Podrobná práva lze nastavit jen hlavní kapitole.' using errcode = 'RB400';
    end if;
    select budget_id into new.budget_id from chapters where id = new.chapter_id;
    return new;
end $$;

create trigger role_chapter_rights_check before insert or update on public.role_chapter_rights
    for each row execute function public.tg_role_chapter_rights_check();

-- ----------------------------------------------------------------- volitelné sloupce po kapitolách

-- Sloupce hlavní kapitoly smí měnit správce rozpočtu, administrátor nebo role s právem can_columns.
create function public._require_chapter_columns(p_chapter uuid) returns void
language plpgsql stable as $$
begin
    if p_chapter is null or not public._can(p_chapter, 'columns') then
        raise exception 'Sloupce této kapitoly smí upravovat jen správce rozpočtu, administrátor nebo role s právem ke sloupcům (nemáte oprávnění).'
            using errcode = '42501';
    end if;
end $$;

create or replace function public.can_manage_columns(p_budget uuid) returns boolean
language sql stable as $$ select coalesce(public.budget_access(p_budget) in ('admin', 'manage'), false) $$;

drop policy chapter_columns_write on public.chapter_columns;
create policy chapter_columns_write on public.chapter_columns for all to authenticated
    using (public._can(chapter_id, 'columns')) with check (public._can(chapter_id, 'columns'));

create or replace function public.add_column(p_chapter uuid, p_name text, p_type text default 'text', p_index int default null)
returns public.chapter_columns
language plpgsql set search_path = public as $$
declare
    v_root uuid := _root_chapter(p_chapter);
    v_budget uuid;
    v_count int;
    v_row public.chapter_columns;
begin
    select budget_id into v_budget from chapters where id = v_root;
    perform _require_chapter_columns(v_root);
    perform _lock_budget(v_budget);
    select count(*) into v_count from chapter_columns where chapter_id = v_root;
    if p_index is null or p_index < 0 or p_index > v_count then p_index := v_count; end if;
    update chapter_columns set position = position + 1 where chapter_id = v_root and position >= p_index;
    insert into chapter_columns (chapter_id, budget_id, name, type, position)
    values (v_root, v_budget, btrim(coalesce(p_name, '')), coalesce(p_type, 'text'), p_index)
    returning * into v_row;
    return v_row;
end $$;

create or replace function public.update_column(p_column uuid, p_name text, p_type text) returns public.chapter_columns
language plpgsql set search_path = public as $$
declare
    v_row public.chapter_columns;
begin
    select * into v_row from chapter_columns where id = p_column;
    if not found then raise exception 'Sloupec mezitím smazal jiný uživatel.' using errcode = 'RB409'; end if;
    perform _require_chapter_columns(v_row.chapter_id);
    update chapter_columns set name = btrim(coalesce(p_name, '')), type = coalesce(p_type, type)
    where id = p_column returning * into v_row;
    return v_row;
end $$;

-- Smaže sloupec i jeho hodnoty u položek (nejdřív sloupec, aby odebrání hodnot nebylo „úpravou“ položky).
create or replace function public.delete_column(p_column uuid) returns void
language plpgsql set search_path = public as $$
declare
    v_row public.chapter_columns;
begin
    select * into v_row from chapter_columns where id = p_column;
    if not found then return; end if;
    perform _require_chapter_columns(v_row.chapter_id);
    perform _lock_budget(v_row.budget_id);
    delete from chapter_columns where id = p_column;
    update items set extra = extra - p_column::text where budget_id = v_row.budget_id and extra ? p_column::text;
    perform _renumber_columns(v_row.chapter_id);
end $$;

create or replace function public.move_column(p_column uuid, p_index int) returns void
language plpgsql set search_path = public as $$
declare
    v_row public.chapter_columns;
    v_ids uuid[];
begin
    select * into v_row from chapter_columns where id = p_column;
    if not found then raise exception 'Sloupec mezitím smazal jiný uživatel.' using errcode = 'RB409'; end if;
    perform _require_chapter_columns(v_row.chapter_id);
    perform _lock_budget(v_row.budget_id);
    select array_agg(id order by position, created_at) into v_ids from chapter_columns where chapter_id = v_row.chapter_id and id <> p_column;
    v_ids := coalesce(v_ids, '{}');
    p_index := greatest(0, least(coalesce(p_index, cardinality(v_ids)), cardinality(v_ids)));
    v_ids := v_ids[1:p_index] || p_column || v_ids[p_index + 1:];
    update chapter_columns c set position = x.ord - 1
    from unnest(v_ids) with ordinality x(id, ord) where c.id = x.id;
end $$;

create or replace function public.set_column_width(p_column uuid, p_width int) returns public.chapter_columns
language plpgsql set search_path = public as $$
declare
    v_row public.chapter_columns;
begin
    select * into v_row from chapter_columns where id = p_column;
    if not found then raise exception 'Sloupec mezitím smazal jiný uživatel.' using errcode = 'RB409'; end if;
    perform _require_chapter_columns(v_row.chapter_id);
    if p_width is not null and (p_width < 40 or p_width > 600) then
        raise exception 'Šířka sloupce musí být 40 až 600 px.' using errcode = 'RB400';
    end if;
    update chapter_columns set width = p_width where id = p_column returning * into v_row;
    return v_row;
end $$;

-- Přesun kapitoly: převod hodnot sloupců je důsledek povoleného přesunu (systémový zápis).
create or replace function public._move_chapter_columns(p_chapter uuid, p_old_root uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
    v_new_root uuid := _root_chapter(p_chapter);
begin
    if v_new_root is not distinct from p_old_root then return; end if;
    if auth.uid() is not null and not _can(p_chapter, 'structure') then
        raise exception 'Nemáte oprávnění přesouvat tuto kapitolu.' using errcode = '42501';
    end if;
    perform set_config('rozpocet.system', 'on', true);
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
    perform set_config('rozpocet.system', '', true);
end $$;

-- ----------------------------------------------------------------- nastavení podrobných práv (administrátor)

-- Nastaví podrobná práva role k hlavní kapitole (null = výchozí hodnota).
create function public.set_chapter_rights(
    p_role uuid, p_chapter uuid, p_allocated boolean, p_extra boolean, p_note boolean,
    p_structure boolean, p_columns boolean, p_hidden text[]
) returns void
language plpgsql set search_path = public as $$
begin
    if not public.is_admin() then
        raise exception 'Podrobná práva nastavuje jen administrátor.' using errcode = '42501';
    end if;
    insert into role_chapter_rights (role_id, chapter_id, budget_id, can_allocated, can_extra, can_note,
                                     can_structure, can_columns, hidden)
    select p_role, p_chapter, c.budget_id, coalesce(p_allocated, true), coalesce(p_extra, true), coalesce(p_note, true),
           coalesce(p_structure, true), coalesce(p_columns, false),
           coalesce((select array_agg(distinct h order by h) from unnest(p_hidden) h where h is not null and h <> ''), '{}')
    from chapters c where c.id = p_chapter
    on conflict (role_id, chapter_id) do update set
        can_allocated = excluded.can_allocated, can_extra = excluded.can_extra, can_note = excluded.can_note,
        can_structure = excluded.can_structure, can_columns = excluded.can_columns, hidden = excluded.hidden;
    if not found then
        raise exception 'Kapitola mezitím byla smazána.' using errcode = 'RB409';
    end if;
end $$;

-- Vrátí podrobná práva role ke kapitole na výchozí stav.
create function public.reset_chapter_rights(p_role uuid, p_chapter uuid) returns void
language plpgsql set search_path = public as $$
begin
    if not public.is_admin() then
        raise exception 'Podrobná práva nastavuje jen administrátor.' using errcode = '42501';
    end if;
    delete from role_chapter_rights where role_id = p_role and chapter_id = p_chapter;
end $$;

-- ----------------------------------------------------------------- kopie roku přenese podrobná práva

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
        -- podrobná práva rolí; skryté volitelné sloupce dostanou nová id
        insert into role_chapter_rights (role_id, chapter_id, budget_id, can_allocated, can_extra, can_note,
                                         can_structure, can_columns, hidden)
            select x.role_id, m.new_id, v_new_budget, x.can_allocated, x.can_extra, x.can_note,
                   x.can_structure, x.can_columns,
                   coalesce((select array_agg(coalesce(cm.new_id::text, h) order by h)
                             from unnest(x.hidden) h left join _column_map cm on cm.old_id::text = h
                             where cm.new_id is not null or h in ('allocated', 'spent', 'remaining', 'note')), '{}')
            from role_chapter_rights x join _chapter_map m on m.old_id = x.chapter_id
            where x.budget_id = b.id;
    end loop;
end $$;

-- ----------------------------------------------------------------- práva k funkcím a realtime

revoke execute on function
    public._chapter_rights(uuid), public._can(uuid, text), public.my_chapter_rights(int),
    public._is_system(), public._rights_bypass(uuid), public._deny(text),
    public._require_chapter_columns(uuid),
    public.set_chapter_rights(uuid, uuid, boolean, boolean, boolean, boolean, boolean, text[]),
    public.reset_chapter_rights(uuid, uuid)
from public, anon;
grant execute on function
    public.my_chapter_rights(int),
    public.set_chapter_rights(uuid, uuid, boolean, boolean, boolean, boolean, boolean, text[]),
    public.reset_chapter_rights(uuid, uuid),
    -- interní, volají je funkce a pravidla výše (běží s právy volajícího)
    public._chapter_rights(uuid), public._can(uuid, text), public._is_system(), public._rights_bypass(uuid),
    public._deny(text), public._require_chapter_columns(uuid)
to authenticated;

alter publication supabase_realtime add table public.role_chapter_rights;
