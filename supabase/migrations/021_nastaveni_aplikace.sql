-- Rozpočet ČSMP – migrace 021: nastavení aplikace a volby při založení roku
--
-- Spusťte jednou v Supabase → SQL Editor (po 020_uzavreni_roku.sql).
--
-- 1) Tabulka app_settings (jediný řádek) – nastavení platné pro všechny uživatele.
--    Mění ho jen administrátor (Administrace → Nastavení), číst ho smí každý přihlášený:
--      org_name       – název organizace (hlavička, přihlášení, název okna): „Rozpočet <org_name>“
--      warn_percent   – od kolika % čerpání je ukazatel oranžový (100 % zelená, nad 100 % červená)
--      admin_contact  – kontakt na správce na přihlašovací stránce (zapomenuté heslo)
--      announcement   – oznámení pro všechny (prázdné = žádné); announcement_at = kdy se naposledy změnilo
--      idle_minutes   – odhlášení po nečinnosti v minutách (0 = vypnuto)
--      default_theme  – výchozí motiv pro uživatele, kteří si žádný nezvolili ('system' | 'light' | 'dark')
--    Nepřihlášení (přihlašovací stránka) dostanou jen název organizace a kontakt přes login_settings().
--
-- 2) create_year má dvě nové volby: které rozpočty zdrojového roku zkopírovat (p_codes, null = všechny)
--    a zda kopírovat strukturu (p_structure; false = jen prázdné rozpočty se stejným kódem a názvem).
--    Částky jako dosud: p_reset_allocated = vynulovat naplánované/přidělené; čerpání se nekopíruje nikdy.

-- ----------------------------------------------------------------- nastavení aplikace

create table if not exists public.app_settings (
    id             boolean primary key default true check (id),
    org_name       text not null default 'ČSMP' check (char_length(org_name) <= 60),
    warn_percent   int  not null default 90 check (warn_percent between 1 and 100),
    admin_contact  text not null default '' check (char_length(admin_contact) <= 200),
    announcement   text not null default '' check (char_length(announcement) <= 1000),
    announcement_at timestamptz,
    idle_minutes   int  not null default 0 check (idle_minutes between 0 and 1440),
    default_theme  text not null default 'system' check (default_theme in ('system', 'light', 'dark')),
    updated_at     timestamptz not null default now(),
    updated_by     uuid
);
insert into public.app_settings (id) values (true) on conflict (id) do nothing;

alter table public.app_settings enable row level security;
drop policy if exists app_settings_select on public.app_settings;
create policy app_settings_select on public.app_settings for select to authenticated using (true);
drop policy if exists app_settings_update on public.app_settings;
create policy app_settings_update on public.app_settings for update to authenticated
    using (public.is_admin()) with check (public.is_admin());
-- řádek je jen jeden: nikdo ho nepřidá ani nesmaže
revoke all on public.app_settings from anon;
revoke insert, delete, truncate on public.app_settings from authenticated;
grant select, update on public.app_settings to authenticated;

create or replace function public.tg_app_settings() returns trigger
language plpgsql set search_path = public as $$
begin
    new.id := true;
    new.org_name := btrim(new.org_name);
    new.admin_contact := btrim(new.admin_contact);
    new.announcement := btrim(new.announcement);
    if new.announcement is distinct from old.announcement then
        new.announcement_at := case when new.announcement = '' then null else now() end;
    else
        new.announcement_at := old.announcement_at;
    end if;
    new.updated_at := now();
    new.updated_by := auth.uid();
    return new;
end $$;
drop trigger if exists app_settings_touch on public.app_settings;
create trigger app_settings_touch before update on public.app_settings
    for each row execute function public.tg_app_settings();

-- Pro přihlašovací stránku (i bez přihlášení): jen název organizace a kontakt na správce.
create or replace function public.login_settings()
returns table (org_name text, admin_contact text)
language sql stable security definer set search_path = public as $$
    select s.org_name, s.admin_contact from app_settings s where s.id
$$;
revoke execute on function public.login_settings() from public;
grant execute on function public.login_settings() to anon, authenticated;

-- změna nastavení (např. nové oznámení) se hned propíše přihlášeným
do $$ begin
    if not exists (select 1 from pg_publication_tables
                   where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'app_settings') then
        alter publication supabase_realtime add table public.app_settings;
    end if;
end $$;

-- ----------------------------------------------------------------- založení roku s volbami

-- Jako v migraci 012 (+ where true z 010) a navíc výběr rozpočtů (p_codes) a volba struktury (p_structure).
drop function if exists public.create_year(int, int, boolean);
create or replace function public.create_year(
    p_year int, p_source int default null, p_reset_allocated boolean default false,
    p_codes text[] default null, p_structure boolean default true
)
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
end $$;
revoke execute on function public.create_year(int, int, boolean, text[], boolean) from public, anon;
grant execute on function public.create_year(int, int, boolean, text[], boolean) to authenticated;
