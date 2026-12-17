-- =============================================================================
-- Rozpočet ČSMP – migrace 051: záznamy o tisku / PDF a exportu do Excelu vidí jen administrátor
--
-- Spouští se automaticky po sloučení do test a do main (workflow Migrace databáze).
--
-- Uživatel (2026-12-14): „Nech tisk/PDF ale jen pro admina. Ostatním neukazuj.“
-- Záznamy action = 'export' (migrace 044) se dál zapisují za každého uživatele, ale číst je smí jen
-- administrátor. Ostatní záznamy historie beze změny.
-- =============================================================================

drop policy if exists change_log_select on public.change_log;
create policy change_log_select on public.change_log for select to authenticated
    using (public.can_read_budget(budget_id)
           and (field is null or field not like 'source:%' or public._can(chapter_id, 'spending_view'))
           and (action <> 'export' or public.is_admin()));
