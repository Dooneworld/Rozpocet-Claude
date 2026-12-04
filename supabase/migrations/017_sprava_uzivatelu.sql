-- =============================================================================
-- Rozpočet ČSMP – migrace 017: zakládání a blokování uživatelů v aplikaci
--
-- Spusťte jednou v Supabase → SQL Editor (po 016_historie_cisla_sloupce.sql).
-- Patří k serverové funkci supabase/functions/admin-users (nasazení: docs/NASAZENI.md, krok 5a).
--
--   * app_users.blocked_at – zablokovaný uživatel (účet se nemaže, historie zůstává).
--     Zablokovaný se nepřihlásí (serverová funkce mu nastaví „ban“ v Supabase Auth) a databáze mu
--     navíc okamžitě odebere všechna práva (is_admin = false, budget_access = null), i kdyby měl
--     ještě platné přihlášení.
--   * app_users.must_change_password – po založení účtu nebo nastavení dočasného hesla
--     administrátorem si uživatel musí po přihlášení zvolit vlastní heslo.
--   * admin_prepare_user  – po založení účtu / novém dočasném hesle (jméno, role, povinná změna hesla).
--   * admin_set_blocked   – zablokování / odblokování (ne sebe, ne posledního aktivního administrátora).
--   * password_changed    – uživatel si změnil heslo (zruší povinnou změnu).
--   * user_activity       – navíc stav účtu (zablokován, čeká na změnu hesla).
-- Spustit ji lze opakovaně.
-- =============================================================================

alter table public.app_users add column if not exists blocked_at timestamptz;
alter table public.app_users add column if not exists must_change_password boolean not null default false;

-- ----------------------------------------------------------------- blokování v oprávněních

create or replace function public.is_blocked() returns boolean
language sql stable security definer set search_path = public as $$
    select coalesce((select blocked_at is not null from public.app_users where user_id = auth.uid()), false)
$$;

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
    select not public.is_blocked() and exists (
        select 1 from public.user_roles ur join public.roles r on r.id = ur.role_id
        where ur.user_id = auth.uid() and r.is_admin
    )
$$;

-- 'admin' | 'manage' | 'edit' | 'read' | null (bez přístupu); více rolí = nejvyšší právo; zablokovaný nic
create or replace function public.budget_access(p_budget uuid) returns text
language sql stable security definer set search_path = public as $$
    select case
        when auth.uid() is null then null
        when public.is_blocked() then null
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

-- ----------------------------------------------------------------- správa účtů (jen administrátor)

-- Po založení účtu nebo nastavení dočasného hesla: povinná změna hesla, volitelně jméno a role.
-- p_display_name = null jméno nemění, p_roles = null role nemění.
create or replace function public.admin_prepare_user(p_user uuid, p_display_name text default null, p_roles uuid[] default null)
returns void
language plpgsql security definer set search_path = public as $$
begin
    if not public.is_admin() then
        raise exception 'Účty spravuje jen administrátor.' using errcode = '42501';
    end if;
    if not exists (select 1 from app_users where user_id = p_user) then
        raise exception 'Uživatel neexistuje.' using errcode = 'RB400';
    end if;
    update app_users set
        must_change_password = true,
        display_name = coalesce(left(btrim(p_display_name), 100), display_name)
    where user_id = p_user;
    if p_roles is not null then
        perform public.set_user_roles(p_user, p_roles);
    end if;
end $$;

create or replace function public.admin_set_blocked(p_user uuid, p_blocked boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
    if not public.is_admin() then
        raise exception 'Účty spravuje jen administrátor.' using errcode = '42501';
    end if;
    if not exists (select 1 from app_users where user_id = p_user) then
        raise exception 'Uživatel neexistuje.' using errcode = 'RB400';
    end if;
    if p_blocked and p_user = auth.uid() then
        raise exception 'Sami sebe zablokovat nemůžete.' using errcode = 'RB400';
    end if;
    if p_blocked and not exists (
        select 1 from user_roles ur join roles r on r.id = ur.role_id join app_users a on a.user_id = ur.user_id
        where r.is_admin and a.blocked_at is null and ur.user_id <> p_user
    ) then
        raise exception 'Musí zůstat aspoň jeden aktivní administrátor.' using errcode = 'RB400';
    end if;
    update app_users set blocked_at = case when p_blocked then coalesce(blocked_at, now()) end
    where user_id = p_user;
end $$;

-- Uživatel si změnil heslo (po dočasném heslu od administrátora).
create or replace function public.password_changed() returns void
language plpgsql security definer set search_path = public as $$
begin
    update app_users set must_change_password = false where user_id = auth.uid();
end $$;

-- Aktivita uživatelů (jen administrátor) – navíc stav účtu.
drop function if exists public.user_activity();
create function public.user_activity()
returns table (user_id uuid, email text, display_name text, last_sign_in_at timestamptz, last_opened_at timestamptz,
               blocked_at timestamptz, must_change_password boolean, created_at timestamptz)
language plpgsql stable security definer set search_path = public as $$
begin
    if not public.is_admin() then
        raise exception 'Aktivitu uživatelů vidí jen administrátor.' using errcode = '42501';
    end if;
    return query
    select a.user_id, a.email, a.display_name, u.last_sign_in_at, a.last_opened_at, a.blocked_at, a.must_change_password, a.created_at
    from app_users a left join auth.users u on u.id = a.user_id
    order by greatest(coalesce(u.last_sign_in_at, '-infinity'), coalesce(a.last_opened_at, '-infinity')) desc, a.email;
end $$;

revoke execute on function public.is_blocked(), public.admin_prepare_user(uuid, text, uuid[]),
    public.admin_set_blocked(uuid, boolean), public.password_changed(), public.user_activity() from public, anon;
grant execute on function public.is_blocked(), public.admin_prepare_user(uuid, text, uuid[]),
    public.admin_set_blocked(uuid, boolean), public.password_changed(), public.user_activity() to authenticated;
