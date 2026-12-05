-- =============================================================================
-- Rozpočet ČSMP – migrace 023: osobní nastavení uživatele
--
-- Spusťte jednou v Supabase → SQL Editor (po 022_vzhled_uzivatele.sql).
--
-- Nastavení → Osobní nastavení se ukládá k účtu (platí na každém zařízení):
--   * co otevřít po přihlášení (poslední, nebo pevně zvolený rok a rozpočet),
--   * sbalené kapitoly pro každý rozpočet a výchozí rozbalení (vše / jen hlavní kapitoly),
--   * vlastní skryté sloupce (jen zobrazení, oprávnění nemění),
--   * hustota tabulky (běžná / kompaktní).
-- Obsah sloupce prefs ověřuje aplikace (model.js normalizePrefs); databáze hlídá jen,
-- že jde o objekt rozumné velikosti. Mění ho jen sám uživatel funkcí set_my_prefs().
-- Spustit ji lze opakovaně.
-- =============================================================================

alter table public.app_users add column if not exists prefs jsonb not null default '{}'::jsonb;

do $$ begin
    if not exists (select 1 from pg_constraint where conname = 'app_users_prefs_check') then
        alter table public.app_users add constraint app_users_prefs_check
            check (jsonb_typeof(prefs) = 'object' and pg_column_size(prefs) <= 65536);
    end if;
end $$;

-- Uloží osobní nastavení přihlášeného uživatele (celý objekt nahradí).
create or replace function public.set_my_prefs(p_prefs jsonb)
returns void
language plpgsql security definer set search_path = public as $$
begin
    if auth.uid() is null then
        raise exception 'Nepřihlášený uživatel' using errcode = '42501';
    end if;
    if p_prefs is null or jsonb_typeof(p_prefs) <> 'object' then
        raise exception 'Osobní nastavení musí být objekt' using errcode = '22023';
    end if;
    update app_users set prefs = p_prefs where user_id = auth.uid();
end $$;

revoke execute on function public.set_my_prefs(jsonb) from public, anon;
grant execute on function public.set_my_prefs(jsonb) to authenticated;
