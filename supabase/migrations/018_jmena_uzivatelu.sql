-- =============================================================================
-- Rozpočet ČSMP – migrace 018: zobrazovaná jména uživatelů ve výpisech
--
-- Spusťte jednou v Supabase → SQL Editor (po 017_sprava_uzivatelu.sql).
--
-- Aplikace ukazuje v historii změn (a dalších výpisech) místo e-mailu zobrazované jméno,
-- které nastavuje administrátor (Administrace → Uživatelé). Ostatní uživatelé ale tabulku
-- app_users číst nesmějí (vidí jen svůj řádek), proto tato funkce vrací jen ID a jméno
-- uživatelů, kteří jméno mají – žádné e-maily. Bez jména zůstává ve výpisech e-mail.
-- Spustit ji lze opakovaně.
-- =============================================================================

create or replace function public.user_names()
returns table (user_id uuid, display_name text)
language sql stable security definer set search_path = public as $$
    select a.user_id, btrim(a.display_name)
    from app_users a
    where auth.uid() is not null and btrim(a.display_name) <> ''
$$;

revoke execute on function public.user_names() from public, anon;
grant execute on function public.user_names() to authenticated;
