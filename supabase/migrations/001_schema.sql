-- =============================================================================
-- Rozpočet ČSMP – databázové schéma pro Supabase (PostgreSQL)
--
-- Spuštění: Supabase → SQL Editor → vložit celý soubor → Run. Skript je určen
-- pro prázdný projekt; opakované spuštění na stejném projektu selže na
-- existujících tabulkách (nic nesmaže).
--
-- Model: rok → rozpočet → kapitola (stromová, parent_id) → položka.
-- Oprávnění: administrátor (app_users.is_admin) smí vše; ostatní uživatelé mají
-- roli pro konkrétní rozpočet v konkrétním roce (budget_members):
--   manager = čte a upravuje kapitoly a položky, viewer = jen čte.
-- Bez role uživatel rozpočet nevidí (fail-closed, žádná automatická role).
--
-- Souběžné úpravy: každá kapitola a položka má sloupec version. Úprava i
-- smazání posílají verzi, kterou uživatel viděl; pokud ji mezitím změnil někdo
-- jiný, operace skončí chybou RB409 a aplikace ukáže konflikt (optimistické
-- zamykání). Strukturální operace (přidání, přesun, smazání) se v rámci
-- jednoho rozpočtu provádějí postupně (transakční zámek na rozpočet).
-- =============================================================================

-- ----------------------------------------------------------------- tabulky

create table public.app_users (
    user_id      uuid primary key references auth.users (id) on delete cascade,
    email        text not null,
    display_name text not null default '',
    is_admin     boolean not null default false,
    created_at   timestamptz not null default now()
);

create table public.years (
    year       int primary key check (year between 1900 and 2999),
    created_at timestamptz not null default now()
);

create table public.budgets (
    id         uuid primary key default gen_random_uuid(),
    year       int not null references public.years (year) on delete cascade,
    code       text not null check (code ~ '^[A-Z0-9_]{1,20}$'),
    name       text not null check (length(name) between 1 and 100),
    created_at timestamptz not null default now(),
    unique (year, code)
);

create table public.budget_members (
    budget_id uuid not null references public.budgets (id) on delete cascade,
    user_id   uuid not null references public.app_users (user_id) on delete cascade,
    role      text not null check (role in ('manager', 'viewer')),
    primary key (budget_id, user_id)
);

create table public.chapters (
    id           uuid primary key default gen_random_uuid(),
    budget_id    uuid not null references public.budgets (id) on delete cascade,
    parent_id    uuid,
    kind         text not null check (kind in ('expense', 'income')),
    position     int not null default 0,
    name         text not null default '' check (length(name) <= 300),
    field1_label text not null default '' check (length(field1_label) <= 60),
    field2_label text not null default '' check (length(field2_label) <= 60),
    version      int not null default 1,
    updated_at   timestamptz not null default now(),
    updated_by   uuid,
    unique (id, budget_id),
    -- podkapitola musí patřit do stejného rozpočtu jako nadřazená kapitola
    foreign key (parent_id, budget_id) references public.chapters (id, budget_id) on delete cascade
);

create table public.items (
    id         uuid primary key default gen_random_uuid(),
    budget_id  uuid not null,
    chapter_id uuid not null,
    position   int not null default 0,
    name       text not null default '' check (length(name) <= 300),
    allocated  numeric(14, 2) not null default 0,
    spent      numeric(14, 2) not null default 0,
    note       text not null default '' check (length(note) <= 2000),
    field1     text not null default '' check (length(field1) <= 200),
    field2     text not null default '' check (length(field2) <= 200),
    version    int not null default 1,
    updated_at timestamptz not null default now(),
    updated_by uuid,
    foreign key (chapter_id, budget_id) references public.chapters (id, budget_id) on delete cascade
);

create index chapters_budget_idx on public.chapters (budget_id);
create index chapters_parent_idx on public.chapters (parent_id);
create index items_budget_idx on public.items (budget_id);
create index items_chapter_idx on public.items (chapter_id);
create index budget_members_user_idx on public.budget_members (user_id);

-- ----------------------------------------------------------------- verze a autor změny

-- Verze se zvýší jen při změně obsahu; samotné přečíslování pořadí (position)
-- verzi nemění, aby přesun jedné položky nevyvolal konflikt u sousedních.
create function public.tg_version() returns trigger
language plpgsql as $$
begin
    if tg_op = 'INSERT' then
        new.version := 1;
        new.updated_at := now();
        new.updated_by := auth.uid();
        return new;
    end if;
    if (to_jsonb(new) - array['position', 'version', 'updated_at', 'updated_by'])
       is distinct from (to_jsonb(old) - array['position', 'version', 'updated_at', 'updated_by']) then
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

create trigger chapters_version before insert or update on public.chapters
    for each row execute function public.tg_version();
create trigger items_version before insert or update on public.items
    for each row execute function public.tg_version();

-- ----------------------------------------------------------------- uživatelé

-- Nový účet (založený v Supabase → Authentication) dostane záznam bez oprávnění.
create function public.tg_new_auth_user() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    insert into public.app_users (user_id, email) values (new.id, coalesce(new.email, ''))
    on conflict (user_id) do nothing;
    return new;
end $$;

create trigger on_auth_user_created after insert on auth.users
    for each row execute function public.tg_new_auth_user();

-- účty, které existovaly před spuštěním skriptu
insert into public.app_users (user_id, email)
select id, coalesce(email, '') from auth.users
on conflict (user_id) do nothing;

-- ----------------------------------------------------------------- pomocné funkce oprávnění

create function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
    select coalesce((select is_admin from public.app_users where user_id = auth.uid()), false)
$$;

-- 'admin' | 'manager' | 'viewer' | null (bez přístupu)
create function public.budget_role(p_budget uuid) returns text
language sql stable security definer set search_path = public as $$
    select case
        when auth.uid() is null then null
        when public.is_admin() then 'admin'
        else (select role from public.budget_members where budget_id = p_budget and user_id = auth.uid())
    end
$$;

create function public.can_read_budget(p_budget uuid) returns boolean
language sql stable as $$ select public.budget_role(p_budget) is not null $$;

create function public.can_edit_budget(p_budget uuid) returns boolean
language sql stable as $$ select coalesce(public.budget_role(p_budget) in ('admin', 'manager'), false) $$;

-- ----------------------------------------------------------------- RLS

alter table public.app_users enable row level security;
alter table public.years enable row level security;
alter table public.budgets enable row level security;
alter table public.budget_members enable row level security;
alter table public.chapters enable row level security;
alter table public.items enable row level security;

create policy app_users_select on public.app_users for select to authenticated
    using (user_id = auth.uid() or public.is_admin());
create policy app_users_update on public.app_users for update to authenticated
    using (public.is_admin()) with check (public.is_admin());

create policy years_select on public.years for select to authenticated using (true);
create policy years_write on public.years for all to authenticated
    using (public.is_admin()) with check (public.is_admin());

create policy budgets_select on public.budgets for select to authenticated
    using (public.can_read_budget(id));
create policy budgets_write on public.budgets for all to authenticated
    using (public.is_admin()) with check (public.is_admin());

create policy members_select on public.budget_members for select to authenticated
    using (user_id = auth.uid() or public.is_admin());
create policy members_write on public.budget_members for all to authenticated
    using (public.is_admin()) with check (public.is_admin());

create policy chapters_select on public.chapters for select to authenticated
    using (public.can_read_budget(budget_id));
create policy chapters_write on public.chapters for all to authenticated
    using (public.can_edit_budget(budget_id)) with check (public.can_edit_budget(budget_id));

create policy items_select on public.items for select to authenticated
    using (public.can_read_budget(budget_id));
create policy items_write on public.items for all to authenticated
    using (public.can_edit_budget(budget_id)) with check (public.can_edit_budget(budget_id));

-- anonymní přístup (bez přihlášení) nemá k datům žádný přístup
revoke all on all tables in schema public from anon;

-- ----------------------------------------------------------------- interní pomocné funkce operací

create function public._require_edit(p_budget uuid) returns void
language plpgsql stable as $$
begin
    if p_budget is null or not public.can_edit_budget(p_budget) then
        raise exception 'Nemáte oprávnění upravovat tento rozpočet.' using errcode = '42501';
    end if;
end $$;

-- Strukturální operace jednoho rozpočtu běží postupně (zámek do konce transakce).
create function public._lock_budget(p_budget uuid) returns void
language sql as $$ select pg_advisory_xact_lock(hashtext('budget:' || p_budget::text)) $$;

create function public._conflict(p_what text) returns void
language plpgsql as $$
begin
    raise exception '% mezitím změnil nebo smazal jiný uživatel.', p_what using errcode = 'RB409';
end $$;

create function public._renumber_items(p_chapter uuid) returns void
language sql as $$
    update public.items i set position = r.rn
    from (select id, row_number() over (order by position, updated_at, id) - 1 as rn
          from public.items where chapter_id = p_chapter) r
    where i.id = r.id and i.position <> r.rn
$$;

create function public._renumber_chapters(p_budget uuid, p_parent uuid, p_kind text) returns void
language sql as $$
    update public.chapters c set position = r.rn
    from (select id, row_number() over (order by position, updated_at, id) - 1 as rn
          from public.chapters
          where budget_id = p_budget and parent_id is not distinct from p_parent
            and (p_parent is not null or kind = p_kind)) r
    where c.id = r.id and c.position <> r.rn
$$;

-- ----------------------------------------------------------------- operace s položkami

create function public.add_item(
    p_chapter uuid, p_index int, p_name text,
    p_allocated numeric default 0, p_spent numeric default 0, p_note text default '',
    p_field1 text default '', p_field2 text default ''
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
    insert into items (budget_id, chapter_id, position, name, allocated, spent, note, field1, field2)
    values (v_budget, p_chapter, p_index, coalesce(p_name, ''), coalesce(p_allocated, 0), coalesce(p_spent, 0),
            coalesce(p_note, ''), coalesce(p_field1, ''), coalesce(p_field2, ''))
    returning * into v_row;
    return v_row;
end $$;

create function public.update_item(
    p_item uuid, p_version int, p_name text, p_allocated numeric, p_spent numeric,
    p_note text, p_field1 text, p_field2 text
) returns public.items
language plpgsql set search_path = public as $$
declare
    v_row public.items;
begin
    select * into v_row from items where id = p_item;
    if not found then perform _conflict('Položku'); end if;
    perform _require_edit(v_row.budget_id);
    update items set name = coalesce(p_name, ''), allocated = coalesce(p_allocated, 0), spent = coalesce(p_spent, 0),
                     note = coalesce(p_note, ''), field1 = coalesce(p_field1, ''), field2 = coalesce(p_field2, '')
    where id = p_item and version = p_version
    returning * into v_row;
    if not found then perform _conflict('Položku'); end if;
    return v_row;
end $$;

create function public.delete_item(p_item uuid, p_version int) returns void
language plpgsql set search_path = public as $$
declare
    v_row public.items;
begin
    select * into v_row from items where id = p_item;
    if not found then return; end if; -- už smazaná: výsledek je stejný
    perform _require_edit(v_row.budget_id);
    perform _lock_budget(v_row.budget_id);
    delete from items where id = p_item and version = p_version;
    if not found then perform _conflict('Položku'); end if;
    perform _renumber_items(v_row.chapter_id);
end $$;

-- Přesun položky do kapitoly p_target na pozici p_index (null = na konec).
-- Pozice se počítá v cílovém seznamu bez přesouvané položky.
create function public.move_item(p_item uuid, p_version int, p_target uuid, p_index int) returns void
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
    update items set chapter_id = p_target, position = p_index where id = p_item;
    perform _renumber_items(v_row.chapter_id);
    perform _renumber_items(p_target);
end $$;

-- ----------------------------------------------------------------- operace s kapitolami

create function public.add_chapter(
    p_budget uuid, p_kind text, p_parent uuid, p_name text,
    p_field1_label text default '', p_field2_label text default ''
) returns public.chapters
language plpgsql set search_path = public as $$
declare
    v_kind text := p_kind;
    v_pos int;
    v_row public.chapters;
begin
    perform _require_edit(p_budget);
    perform _lock_budget(p_budget);
    if p_parent is not null then
        select kind into v_kind from chapters where id = p_parent and budget_id = p_budget;
        if not found then raise exception 'Nadřazená kapitola neexistuje.' using errcode = 'RB400'; end if;
    elsif v_kind not in ('expense', 'income') then
        raise exception 'Neznámý druh kapitoly.' using errcode = 'RB400';
    end if;
    select coalesce(max(position) + 1, 0) into v_pos from chapters
    where budget_id = p_budget and parent_id is not distinct from p_parent and (p_parent is not null or kind = v_kind);
    insert into chapters (budget_id, parent_id, kind, position, name, field1_label, field2_label)
    values (p_budget, p_parent, v_kind, v_pos, coalesce(p_name, ''), coalesce(p_field1_label, ''), coalesce(p_field2_label, ''))
    returning * into v_row;
    return v_row;
end $$;

create function public.update_chapter(
    p_chapter uuid, p_version int, p_name text, p_field1_label text, p_field2_label text
) returns public.chapters
language plpgsql set search_path = public as $$
declare
    v_row public.chapters;
begin
    select * into v_row from chapters where id = p_chapter;
    if not found then perform _conflict('Kapitolu'); end if;
    perform _require_edit(v_row.budget_id);
    update chapters set name = coalesce(p_name, ''), field1_label = coalesce(p_field1_label, ''),
                        field2_label = coalesce(p_field2_label, '')
    where id = p_chapter and version = p_version
    returning * into v_row;
    if not found then perform _conflict('Kapitolu'); end if;
    return v_row;
end $$;

-- Smaže kapitolu včetně podkapitol a položek. Poslední kořenovou kapitolu druhu smazat nelze.
create function public.delete_chapter(p_chapter uuid, p_version int) returns void
language plpgsql set search_path = public as $$
declare
    v_row public.chapters;
begin
    select * into v_row from chapters where id = p_chapter;
    if not found then return; end if;
    perform _require_edit(v_row.budget_id);
    perform _lock_budget(v_row.budget_id);
    if v_row.parent_id is null and (select count(*) from chapters
            where budget_id = v_row.budget_id and parent_id is null and kind = v_row.kind) = 1 then
        raise exception 'Nelze smazat poslední % kapitolu.',
            case v_row.kind when 'income' then 'příjmovou' else 'výdajovou' end using errcode = 'RB400';
    end if;
    delete from chapters where id = p_chapter and version = p_version;
    if not found then perform _conflict('Kapitolu'); end if;
    perform _renumber_chapters(v_row.budget_id, v_row.parent_id, v_row.kind);
end $$;

-- Přesun kapitoly i s podstromem pod p_parent (null = hlavní úroveň druhu p_kind) na pozici p_index.
create function public.move_chapter(p_chapter uuid, p_version int, p_parent uuid, p_kind text, p_index int) returns void
language plpgsql set search_path = public as $$
declare
    v_row public.chapters;
    v_kind text := p_kind;
    v_count int;
begin
    select * into v_row from chapters where id = p_chapter;
    if not found then perform _conflict('Kapitolu'); end if;
    perform _require_edit(v_row.budget_id);
    perform _lock_budget(v_row.budget_id);
    select * into v_row from chapters where id = p_chapter;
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
end $$;

-- ----------------------------------------------------------------- roky (jen administrátor)

-- Založí rok; volitelně zkopíruje strukturu, částky a přístupy z roku p_source.
-- Čerpání se vždy vynuluje; p_reset_allocated vynuluje i přidělené částky.
create function public.create_year(p_year int, p_source int default null, p_reset_allocated boolean default false)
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
    delete from _chapter_map;

    for b in select * from budgets where year = p_source loop
        insert into budgets (year, code, name) values (p_year, b.code, b.name) returning id into v_new_budget;
        insert into budget_members (budget_id, user_id, role)
            select v_new_budget, user_id, role from budget_members where budget_id = b.id;
        insert into _chapter_map (old_id, new_id) select id, gen_random_uuid() from chapters where budget_id = b.id;
        insert into chapters (id, budget_id, parent_id, kind, position, name, field1_label, field2_label)
            select m.new_id, v_new_budget, null, c.kind, c.position, c.name, c.field1_label, c.field2_label
            from chapters c join _chapter_map m on m.old_id = c.id where c.budget_id = b.id;
        update chapters n set parent_id = mp.new_id
            from chapters c
            join _chapter_map m on m.old_id = c.id
            join _chapter_map mp on mp.old_id = c.parent_id
            where c.budget_id = b.id and n.id = m.new_id;
        insert into items (budget_id, chapter_id, position, name, allocated, spent, note, field1, field2)
            select v_new_budget, m.new_id, i.position, i.name,
                   case when p_reset_allocated then 0 else i.allocated end, 0, i.note, i.field1, i.field2
            from items i join _chapter_map m on m.old_id = i.chapter_id where i.budget_id = b.id;
    end loop;
end $$;

-- ----------------------------------------------------------------- práva k funkcím

revoke execute on all functions in schema public from public, anon;
grant execute on function
    public.is_admin(), public.budget_role(uuid), public.can_read_budget(uuid), public.can_edit_budget(uuid),
    public.add_item(uuid, int, text, numeric, numeric, text, text, text),
    public.update_item(uuid, int, text, numeric, numeric, text, text, text),
    public.delete_item(uuid, int),
    public.move_item(uuid, int, uuid, int),
    public.add_chapter(uuid, text, uuid, text, text, text),
    public.update_chapter(uuid, int, text, text, text),
    public.delete_chapter(uuid, int),
    public.move_chapter(uuid, int, uuid, text, int),
    public.create_year(int, int, boolean)
to authenticated;
-- interní funkce volají jen funkce výše (běží s právy volajícího)
grant execute on function
    public._require_edit(uuid), public._lock_budget(uuid), public._conflict(text),
    public._renumber_items(uuid), public._renumber_chapters(uuid, uuid, text)
to authenticated;

-- ----------------------------------------------------------------- realtime

-- Změny se okamžitě propíší ostatním přihlášeným (každý dostane jen to, co smí číst).
alter publication supabase_realtime add table public.chapters, public.items, public.budgets, public.years, public.budget_members;
