-- =============================================================================
-- Rozpočet ČSMP – migrace 044: tisk / PDF a export do Excelu v historii změn
--
-- Spouští se automaticky po sloučení do main (workflow Migrace databáze).
--
-- Uživatel (2026-12-11): v hlavičce tisku a PDF datum a jméno toho, kdo export vytvořil,
-- a také záznam do historie změn.
--
-- Každý tisk (i uložení do PDF) a export do Excelu zapíše aplikace funkcí log_export() do change_log:
--   entity = 'budget', entity_id = budget_id, entity_name = název rozpočtu, action = 'export',
--   field = 'export:print' | 'export:xlsx', detail = 'budget' (jeden rozpočet) | 'year' (celý rok).
-- Export celého roku zapíše záznam ke každému rozpočtu (všechny se stejným časem, aplikace je
-- v přehledu sloučí do jednoho řádku). Zapisuje se jen k rozpočtům, které uživatel smí číst.
-- V aplikaci patří do filtru „Ostatní“. Upozornění (e-mail, push) se o exportech NEposílají:
-- _notify_hidden() záznamy export:* vyřadí, stejně jako skryté sloupce.
-- =============================================================================

alter table public.change_log drop constraint if exists change_log_entity_check;
alter table public.change_log add constraint change_log_entity_check
    check (entity in ('item', 'chapter', 'column', 'budget'));
alter table public.change_log drop constraint if exists change_log_action_check;
alter table public.change_log add constraint change_log_action_check
    check (action in ('insert', 'update', 'delete', 'move', 'export'));

-- Zápis tisku / exportu do historie. Vrací počet zapsaných záznamů.
create or replace function public.log_export(p_budgets uuid[], p_format text, p_scope text default 'budget')
returns int
language plpgsql security definer set search_path = public as $$
declare
    n int;
begin
    if auth.uid() is null then
        raise exception 'Nepřihlášený uživatel.' using errcode = '42501';
    end if;
    if p_format is null or p_format not in ('print', 'xlsx') then
        raise exception 'Neznámý druh exportu.' using errcode = '22023';
    end if;
    if p_scope is null or p_scope not in ('budget', 'year') then
        raise exception 'Neznámý rozsah exportu.' using errcode = '22023';
    end if;
    insert into change_log (budget_id, user_id, user_label, entity, entity_id, entity_name, action, field, detail)
    select b.id, auth.uid(), _log_user_label(), 'budget', b.id, b.name, 'export', 'export:' || p_format, p_scope
      from budgets b
     where b.id = any (coalesce(p_budgets, '{}'))
       and public.can_read_budget(b.id);
    get diagnostics n = row_count;
    return n;
end $$;

revoke all on function public.log_export(uuid[], text, text) from public, anon;
grant execute on function public.log_export(uuid[], text, text) to authenticated;

-- Upozornění: exporty se neposílají (nejsou to změny), skryté sloupce beze změny.
create or replace function public._notify_hidden(p_root uuid, p_field text) returns boolean
language sql stable security definer set search_path = public as $$
    select coalesce(p_field like 'export:%', false) or (p_root is not null and p_field is not null and coalesce((
        select (case when p_field in ('allocated', 'spent', 'note') then p_field
                     when p_field like 'extra:%' then substr(p_field, 7) end) = any (r.hidden)
        from public._chapter_rights(p_root) r
    ), false))
$$;
