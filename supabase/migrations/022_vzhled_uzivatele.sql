-- =============================================================================
-- Rozpočet ČSMP – migrace 022: vzhled (motiv) uložený u uživatelského účtu
--
-- Spusťte jednou v Supabase → SQL Editor (po 021_nastaveni_aplikace.sql).
--
-- Zvolený režim zobrazení (Nastavení → Režim zobrazení) se ukládá k účtu, takže platí
-- po přihlášení na jakémkoli zařízení. Prázdná hodnota (null) = uživatel si nic nezvolil
-- a platí výchozí motiv nastavený administrátorem (Administrace → Nastavení).
--
-- Tabulku app_users smí měnit jen administrátor, proto si vlastní motiv každý nastaví
-- funkcí set_my_theme(), která mění výhradně sloupec theme vlastního řádku.
-- Spustit ji lze opakovaně.
-- =============================================================================

alter table public.app_users add column if not exists theme text;

do $$ begin
    if not exists (select 1 from pg_constraint where conname = 'app_users_theme_check') then
        alter table public.app_users add constraint app_users_theme_check
            check (theme is null or theme in ('system', 'light', 'dark'));
    end if;
end $$;

-- Nastaví motiv přihlášeného uživatele; null = vrátit výchozí motiv administrátora.
create or replace function public.set_my_theme(p_theme text)
returns void
language plpgsql security definer set search_path = public as $$
begin
    if auth.uid() is null then
        raise exception 'Nepřihlášený uživatel' using errcode = '42501';
    end if;
    if p_theme is not null and p_theme not in ('system', 'light', 'dark') then
        raise exception 'Neznámý motiv: %', p_theme using errcode = '22023';
    end if;
    update app_users set theme = p_theme where user_id = auth.uid();
end $$;

revoke execute on function public.set_my_theme(text) from public, anon;
grant execute on function public.set_my_theme(text) to authenticated;
