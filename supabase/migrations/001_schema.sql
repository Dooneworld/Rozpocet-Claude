-- =============================================================================
-- Rozpočet ČSMP – databázové schéma pro Supabase (PostgreSQL)
--
-- Spuštění: Supabase → SQL Editor → vložit celý soubor → Run. Skript je určen
-- pro prázdný projekt; opakované spuštění na stejném projektu selže na
-- existujících tabulkách (nic nesmaže).
--
-- Model: rok → rozpočet → kapitola (stromová, parent_id) → položka.
-- Rozpočet může mít vlastní sloupce (budget_columns); hodnoty jsou v items.extra
-- jako {"<id sloupce>": "text"}. U výdajů nesmí vyčerpáno přesáhnout naplánováno.
-- Oprávnění: uživatel má jednu nebo více rolí (user_roles). Role s příznakem
-- is_admin (Administrátor) smí vše. Ostatním rolím administrátor nastaví práva
-- k rozpočtům podle kódu (role_permissions; '*' = všechny rozpočty):
--   edit = čte a upravuje kapitoly a položky, read = jen čte, bez řádku = nic.
-- Práva se vážou na kód rozpočtu (např. REPRE), takže platí ve všech letech.
-- Více rolí se sčítá (platí nejvyšší právo). Bez práva uživatel rozpočet
-- nevidí (fail-closed, žádná automatická role).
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
    display_name text not null default '' check (length(display_name) <= 100),
    created_at   timestamptz not null default now()
);

create table public.roles (
    id         uuid primary key default gen_random_uuid(),
    name       text not null check (length(btrim(name)) between 1 and 60),
    is_admin   boolean not null default false,
    position   int not null default 0,
    created_at timestamptz not null default now()
);
create unique index roles_name_key on public.roles (lower(btrim(name)));

-- práva role k rozpočtům podle kódu; '*' = všechny rozpočty
create table public.role_permissions (
    role_id     uuid not null references public.roles (id) on delete cascade,
    budget_code text not null check (budget_code = '*' or budget_code ~ '^[A-Z0-9_]{1,20}$'),
    access      text not null check (access in ('read', 'edit')),
    primary key (role_id, budget_code)
);

create table public.user_roles (
    user_id uuid not null references public.app_users (user_id) on delete cascade,
    role_id uuid not null references public.roles (id) on delete cascade,
    primary key (user_id, role_id)
);

-- výchozí role (administrátor je může přejmenovat, upravit nebo smazat)
insert into public.roles (name, is_admin, position) values
    ('Administrátor', true, 0), ('Manažer', false, 1), ('Člen VV', false, 2), ('Repre trenér', false, 3);
insert into public.role_permissions (role_id, budget_code, access)
    select id, '*', 'edit' from public.roles where name = 'Manažer'
    union all select id, '*', 'read' from public.roles where name = 'Člen VV'
    union all select id, 'REPRE', 'edit' from public.roles where name = 'Repre trenér';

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

create table public.chapters (
    id           uuid primary key default gen_random_uuid(),
    budget_id    uuid not null references public.budgets (id) on delete cascade,
    parent_id    uuid,
    kind         text not null check (kind in ('expense', 'income')),
    position     int not null default 0,
    name         text not null default '' check (length(name) <= 300),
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
    extra      jsonb not null default '{}' check (jsonb_typeof(extra) = 'object'),
    version    int not null default 1,
    updated_at timestamptz not null default now(),
    updated_by uuid,
    foreign key (chapter_id, budget_id) references public.chapters (id, budget_id) on delete cascade
);

-- vlastní sloupce rozpočtu (kromě pevných: název, naplánováno, vyčerpáno, zbývá, poznámka)
create table public.budget_columns (
    id         uuid primary key default gen_random_uuid(),
    budget_id  uuid not null references public.budgets (id) on delete cascade,
    name       text not null check (length(btrim(name)) between 1 and 40),
    type       text not null default 'text' check (type in ('text', 'number')),
    position   int not null default 0,
    created_at timestamptz not null default now()
);
create unique index budget_columns_name_key on public.budget_columns (budget_id, lower(btrim(name)));

create index chapters_budget_idx on public.chapters (budget_id);
create index chapters_parent_idx on public.chapters (parent_id);
create index items_budget_idx on public.items (budget_id);
create index items_chapter_idx on public.items (chapter_id);
create index user_roles_role_idx on public.user_roles (role_id);
create index role_permissions_code_idx on public.role_permissions (budget_code);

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

-- U výdajů nesmí vyčerpáno přesáhnout naplánováno (u příjmů se přijato nad plán připouští).
create function public.tg_item_spent() returns trigger
language plpgsql as $$
begin
    if new.spent > new.allocated
       and (select kind from public.chapters where id = new.chapter_id) = 'expense' then
        raise exception 'Vyčerpáno (% Kč) nesmí být vyšší než naplánováno (% Kč).', new.spent, new.allocated
            using errcode = 'RB400';
    end if;
    return new;
end $$;

create trigger items_spent before insert or update of allocated, spent, chapter_id on public.items
    for each row execute function public.tg_item_spent();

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

-- Pojistka: po odebrání role, smazání role nebo zrušení příznaku administrátora
-- musí zůstat aspoň jeden administrátor (kontrola na konci transakce).
create function public.tg_keep_admin() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    if tg_table_name = 'user_roles' then
        if exists (select 1 from roles where id = old.role_id and not is_admin) then
            return null; -- odebrána role bez administrátorských práv
        end if;
    end if;
    if not exists (select 1 from user_roles ur join roles r on r.id = ur.role_id where r.is_admin) then
        raise exception 'Musí zůstat alespoň jeden administrátor.' using errcode = 'RB400';
    end if;
    return null;
end $$;

create constraint trigger user_roles_keep_admin after delete or update on public.user_roles
    deferrable initially deferred for each row execute function public.tg_keep_admin();
create constraint trigger roles_keep_admin after delete or update of is_admin on public.roles
    deferrable initially deferred for each row when (old.is_admin) execute function public.tg_keep_admin();

-- ----------------------------------------------------------------- pomocné funkce oprávnění

create function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
    select exists (
        select 1 from public.user_roles ur join public.roles r on r.id = ur.role_id
        where ur.user_id = auth.uid() and r.is_admin
    )
$$;

-- 'admin' | 'edit' | 'read' | null (bez přístupu); více rolí = nejvyšší právo
create function public.budget_access(p_budget uuid) returns text
language sql stable security definer set search_path = public as $$
    select case
        when auth.uid() is null then null
        when public.is_admin() then 'admin'
        else (
            select case max(case rp.access when 'edit' then 2 when 'read' then 1 end) when 2 then 'edit' when 1 then 'read' end
            from public.budgets b
            join public.role_permissions rp on rp.budget_code in (b.code, '*')
            join public.user_roles ur on ur.role_id = rp.role_id and ur.user_id = auth.uid()
            where b.id = p_budget
        )
    end
$$;

create function public.can_read_budget(p_budget uuid) returns boolean
language sql stable as $$ select public.budget_access(p_budget) is not null $$;

create function public.can_edit_budget(p_budget uuid) returns boolean
language sql stable as $$ select coalesce(public.budget_access(p_budget) in ('admin', 'edit'), false) $$;

-- práva přihlášeného uživatele k rozpočtům roku (pro zobrazení v aplikaci)
create function public.my_budget_access(p_year int)
returns table (budget_id uuid, access text)
language sql stable set search_path = public as $$
    select b.id, public.budget_access(b.id) from budgets b
    where b.year = p_year and public.budget_access(b.id) is not null
$$;

-- ----------------------------------------------------------------- RLS

alter table public.app_users enable row level security;
alter table public.years enable row level security;
alter table public.budgets enable row level security;
alter table public.budget_columns enable row level security;
alter table public.roles enable row level security;
alter table public.role_permissions enable row level security;
alter table public.user_roles enable row level security;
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

-- názvy rolí vidí každý přihlášený (zobrazují se u účtu); měnit je smí jen administrátor
create policy roles_select on public.roles for select to authenticated using (true);
create policy roles_write on public.roles for all to authenticated
    using (public.is_admin()) with check (public.is_admin());

create policy role_permissions_select on public.role_permissions for select to authenticated
    using (public.is_admin() or role_id in (select role_id from public.user_roles where user_id = auth.uid()));
create policy role_permissions_write on public.role_permissions for all to authenticated
    using (public.is_admin()) with check (public.is_admin());

create policy user_roles_select on public.user_roles for select to authenticated
    using (user_id = auth.uid() or public.is_admin());
create policy user_roles_write on public.user_roles for all to authenticated
    using (public.is_admin()) with check (public.is_admin());

create policy budget_columns_select on public.budget_columns for select to authenticated
    using (public.can_read_budget(budget_id));
create policy budget_columns_write on public.budget_columns for all to authenticated
    using (public.can_edit_budget(budget_id)) with check (public.can_edit_budget(budget_id));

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

-- Ponechá jen hodnoty existujících sloupců rozpočtu, jako neprázdný text do 200 znaků.
create function public._clean_extra(p_budget uuid, p_extra jsonb) returns jsonb
language sql stable as $$
    select coalesce(jsonb_object_agg(e.key, to_jsonb(left(e.value #>> '{}', 200))), '{}'::jsonb)
    from jsonb_each(case when jsonb_typeof(p_extra) = 'object' then p_extra else '{}'::jsonb end) e
    where e.key in (select id::text from public.budget_columns where budget_id = p_budget)
      and jsonb_typeof(e.value) in ('string', 'number')
      and coalesce(e.value #>> '{}', '') <> ''
$$;

-- ----------------------------------------------------------------- operace s položkami

create function public.add_item(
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
            coalesce(p_note, ''), _clean_extra(v_budget, p_extra))
    returning * into v_row;
    return v_row;
end $$;

create function public.update_item(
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
                     note = coalesce(p_note, ''), extra = _clean_extra(v_row.budget_id, p_extra)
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
    p_budget uuid, p_kind text, p_parent uuid, p_name text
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
    insert into chapters (budget_id, parent_id, kind, position, name)
    values (p_budget, p_parent, v_kind, v_pos, coalesce(p_name, ''))
    returning * into v_row;
    return v_row;
end $$;

create function public.update_chapter(
    p_chapter uuid, p_version int, p_name text
) returns public.chapters
language plpgsql set search_path = public as $$
declare
    v_row public.chapters;
begin
    select * into v_row from chapters where id = p_chapter;
    if not found then perform _conflict('Kapitolu'); end if;
    perform _require_edit(v_row.budget_id);
    update chapters set name = coalesce(p_name, '')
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

-- ----------------------------------------------------------------- vlastní sloupce rozpočtu

create function public.add_column(p_budget uuid, p_name text, p_type text default 'text') returns public.budget_columns
language plpgsql set search_path = public as $$
declare
    v_row public.budget_columns;
begin
    perform _require_edit(p_budget);
    perform _lock_budget(p_budget);
    insert into budget_columns (budget_id, name, type, position)
    values (p_budget, btrim(coalesce(p_name, '')), coalesce(p_type, 'text'),
            (select coalesce(max(position) + 1, 0) from budget_columns where budget_id = p_budget))
    returning * into v_row;
    return v_row;
end $$;

create function public.update_column(p_column uuid, p_name text, p_type text) returns public.budget_columns
language plpgsql set search_path = public as $$
declare
    v_row public.budget_columns;
begin
    select * into v_row from budget_columns where id = p_column;
    if not found then raise exception 'Sloupec mezitím smazal jiný uživatel.' using errcode = 'RB409'; end if;
    perform _require_edit(v_row.budget_id);
    update budget_columns set name = btrim(coalesce(p_name, '')), type = coalesce(p_type, type)
    where id = p_column returning * into v_row;
    return v_row;
end $$;

-- Smaže sloupec i jeho hodnoty u položek.
create function public.delete_column(p_column uuid) returns void
language plpgsql set search_path = public as $$
declare
    v_row public.budget_columns;
begin
    select * into v_row from budget_columns where id = p_column;
    if not found then return; end if;
    perform _require_edit(v_row.budget_id);
    perform _lock_budget(v_row.budget_id);
    update items set extra = extra - p_column::text where budget_id = v_row.budget_id and extra ? p_column::text;
    delete from budget_columns where id = p_column;
    update budget_columns c set position = r.rn
    from (select id, row_number() over (order by position, created_at) - 1 as rn from budget_columns where budget_id = v_row.budget_id) r
    where c.id = r.id and c.position <> r.rn;
end $$;

create function public.move_column(p_column uuid, p_index int) returns void
language plpgsql set search_path = public as $$
declare
    v_row public.budget_columns;
    v_ids uuid[];
begin
    select * into v_row from budget_columns where id = p_column;
    if not found then raise exception 'Sloupec mezitím smazal jiný uživatel.' using errcode = 'RB409'; end if;
    perform _require_edit(v_row.budget_id);
    perform _lock_budget(v_row.budget_id);
    select array_agg(id order by position, created_at) into v_ids from budget_columns where budget_id = v_row.budget_id and id <> p_column;
    v_ids := coalesce(v_ids, '{}');
    p_index := greatest(0, least(coalesce(p_index, cardinality(v_ids)), cardinality(v_ids)));
    v_ids := v_ids[1:p_index] || p_column || v_ids[p_index + 1:];
    update budget_columns c set position = x.ord - 1
    from unnest(v_ids) with ordinality x(id, ord) where c.id = x.id;
end $$;

-- ----------------------------------------------------------------- roky (jen administrátor)

-- Založí rok; volitelně zkopíruje strukturu a částky z roku p_source.
-- Práva rolí se vážou na kódy rozpočtů, takže platí i pro nový rok.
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
    create temporary table if not exists _column_map (old_id uuid primary key, new_id uuid not null) on commit drop;
    delete from _chapter_map;
    delete from _column_map;

    for b in select * from budgets where year = p_source loop
        insert into budgets (year, code, name) values (p_year, b.code, b.name) returning id into v_new_budget;
        insert into _chapter_map (old_id, new_id) select id, gen_random_uuid() from chapters where budget_id = b.id;
        insert into _column_map (old_id, new_id) select id, gen_random_uuid() from budget_columns where budget_id = b.id;
        insert into budget_columns (id, budget_id, name, type, position)
            select m.new_id, v_new_budget, c.name, c.type, c.position
            from budget_columns c join _column_map m on m.old_id = c.id where c.budget_id = b.id;
        insert into chapters (id, budget_id, parent_id, kind, position, name)
            select m.new_id, v_new_budget, null, c.kind, c.position, c.name
            from chapters c join _chapter_map m on m.old_id = c.id where c.budget_id = b.id;
        update chapters n set parent_id = mp.new_id
            from chapters c
            join _chapter_map m on m.old_id = c.id
            join _chapter_map mp on mp.old_id = c.parent_id
            where c.budget_id = b.id and n.id = m.new_id;
        insert into items (budget_id, chapter_id, position, name, allocated, spent, note, extra)
            select v_new_budget, m.new_id, i.position, i.name,
                   case when p_reset_allocated then 0 else i.allocated end, 0, i.note,
                   (select coalesce(jsonb_object_agg(cm.new_id::text, e.value), '{}'::jsonb)
                    from jsonb_each(i.extra) e join _column_map cm on cm.old_id::text = e.key)
            from items i join _chapter_map m on m.old_id = i.chapter_id where i.budget_id = b.id;
    end loop;
end $$;

-- ----------------------------------------------------------------- správa rolí (jen administrátor)

-- Nastaví uživateli přesně zadaný seznam rolí (jednou transakcí).
create function public.set_user_roles(p_user uuid, p_roles uuid[]) returns void
language plpgsql set search_path = public as $$
begin
    if not public.is_admin() then
        raise exception 'Role přiděluje jen administrátor.' using errcode = '42501';
    end if;
    p_roles := coalesce(p_roles, '{}');
    delete from user_roles where user_id = p_user and not (role_id = any (p_roles));
    insert into user_roles (user_id, role_id)
        select p_user, r from unnest(p_roles) r
        on conflict do nothing;
end $$;

-- ----------------------------------------------------------------- práva k funkcím

revoke execute on all functions in schema public from public, anon;
grant execute on function
    public.is_admin(), public.budget_access(uuid), public.can_read_budget(uuid), public.can_edit_budget(uuid),
    public.my_budget_access(int), public.set_user_roles(uuid, uuid[]),
    public.add_item(uuid, int, text, numeric, numeric, text, jsonb),
    public.update_item(uuid, int, text, numeric, numeric, text, jsonb),
    public.delete_item(uuid, int),
    public.move_item(uuid, int, uuid, int),
    public.add_chapter(uuid, text, uuid, text),
    public.update_chapter(uuid, int, text),
    public.add_column(uuid, text, text), public.update_column(uuid, text, text),
    public.delete_column(uuid), public.move_column(uuid, int),
    public.delete_chapter(uuid, int),
    public.move_chapter(uuid, int, uuid, text, int),
    public.create_year(int, int, boolean)
to authenticated;
-- interní funkce volají jen funkce výše (běží s právy volajícího)
grant execute on function
    public._require_edit(uuid), public._lock_budget(uuid), public._conflict(text),
    public._renumber_items(uuid), public._renumber_chapters(uuid, uuid, text), public._clean_extra(uuid, jsonb)
to authenticated;

-- ----------------------------------------------------------------- realtime

-- Změny se okamžitě propíší ostatním přihlášeným (každý dostane jen to, co smí číst).
alter publication supabase_realtime add table public.chapters, public.items, public.budgets, public.years, public.budget_columns,
    public.roles, public.role_permissions, public.user_roles;
