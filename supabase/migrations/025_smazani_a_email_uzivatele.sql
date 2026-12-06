-- =============================================================================
-- Rozpočet ČSMP – migrace 025: smazání uživatele a změna jeho e-mailu (administrátor)
--
-- Spusťte jednou v Supabase → SQL Editor (po 024_presun_podkapitoly_sloupce.sql).
-- Patří k serverové funkci supabase/functions/admin-users (po této migraci ji nasaďte znovu,
-- docs/NASAZENI.md, krok 5a).
--
--   * admin_prepare_delete – kontrola před smazáním účtu (ne sebe, ne posledního aktivního
--     administrátora). Historie změn zůstane: záznamy si nesou jméno autora (change_log.user_label),
--     chybějící jména se před smazáním doplní. Účet pak smaže serverová funkce v Supabase Auth;
--     s ním zmizí app_users a user_roles (on delete cascade).
--   * admin_prepare_email  – kontrola před změnou e-mailu (platný tvar, nikdo jiný ho nemá).
--     Nový e-mail platí hned i pro přihlášení (bez potvrzovacího e-mailu).
--   * on_auth_user_email   – při změně e-mailu v Supabase Auth (z aplikace i z dashboardu)
--     se přepíše i app_users.email.
-- Spustit ji lze opakovaně.
-- =============================================================================

create or replace function public.admin_prepare_delete(p_user uuid) returns void
language plpgsql security definer set search_path = public as $$
declare
    v_label text;
begin
    if not public.is_admin() then
        raise exception 'Účty spravuje jen administrátor.' using errcode = '42501';
    end if;
    select coalesce(nullif(btrim(display_name), ''), email) into v_label from app_users where user_id = p_user;
    if not found then
        raise exception 'Uživatel neexistuje.' using errcode = 'RB400';
    end if;
    if p_user = auth.uid() then
        raise exception 'Sami sebe smazat nemůžete.' using errcode = 'RB400';
    end if;
    if exists (select 1 from user_roles ur join roles r on r.id = ur.role_id where ur.user_id = p_user and r.is_admin)
       and not exists (
        select 1 from user_roles ur join roles r on r.id = ur.role_id join app_users a on a.user_id = ur.user_id
        where r.is_admin and a.blocked_at is null and ur.user_id <> p_user
    ) then
        raise exception 'Musí zůstat aspoň jeden aktivní administrátor.' using errcode = 'RB400';
    end if;
    -- historie změn: autor zůstane čitelný i po smazání účtu
    update change_log set user_label = v_label
    where user_id = p_user and coalesce(btrim(user_label), '') = '';
end $$;

create or replace function public.admin_prepare_email(p_user uuid, p_email text) returns void
language plpgsql security definer set search_path = public as $$
declare
    v_email text := lower(btrim(coalesce(p_email, '')));
begin
    if not public.is_admin() then
        raise exception 'Účty spravuje jen administrátor.' using errcode = '42501';
    end if;
    if not exists (select 1 from app_users where user_id = p_user) then
        raise exception 'Uživatel neexistuje.' using errcode = 'RB400';
    end if;
    if v_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then
        raise exception 'Neplatný e-mail.' using errcode = 'RB400';
    end if;
    if exists (select 1 from app_users where lower(email) = v_email and user_id <> p_user) then
        raise exception 'Účet s tímto e-mailem už existuje.' using errcode = 'RB400';
    end if;
end $$;

-- změna e-mailu v Supabase Auth → app_users
create or replace function public.tg_auth_user_email() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    update public.app_users set email = coalesce(new.email, '') where user_id = new.id;
    return new;
end $$;

drop trigger if exists on_auth_user_email on auth.users;
create trigger on_auth_user_email after update of email on auth.users
    for each row when (new.email is distinct from old.email) execute function public.tg_auth_user_email();

revoke execute on function public.admin_prepare_delete(uuid), public.admin_prepare_email(uuid, text) from public, anon;
grant execute on function public.admin_prepare_delete(uuid), public.admin_prepare_email(uuid, text) to authenticated;
revoke execute on function public.tg_auth_user_email() from public, anon, authenticated;
