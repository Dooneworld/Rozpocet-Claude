-- =============================================================================
-- Rozpočet ČSMP – migrace 045: odkazy přímo na rozpočet, kapitolu a položku
--
-- Spouští se automaticky po sloučení do main (workflow Migrace databáze).
--
-- Uživatel (2026-12-11): adresa stránky má nést, co je otevřené (rok, rozpočet, položka), hlavně pro
-- odkazy z e-mailových a push upozornění a pro „Kopírovat odkaz“ v nabídce položky.
--
-- Odkaz nese stálá id (uuid) rozpočtu a položky, ne kód ani číslo: kód rozpočtu je skrytý interní
-- identifikátor a číslo položky (3.2) se mění přesunem. Aplikace z odkazu otevře rozpočet; když ho
-- v načteném roce nenajde, zeptá se funkce link_target(), zda rozpočet existuje (třeba v jiném roce)
-- a zda ho uživatel smí číst – aby místo prázdné stránky ukázala srozumitelnou hlášku.
--
-- Upozornění: položky zprávy nově nesou budget_id, entity_id a chapter_id (změny) a budget_id
-- (události), z nichž funkce notify-send skládá odkazy do e-mailu a push oznámení.
-- =============================================================================

-- Cíl odkazu: { status: 'ok', year, code } | { status: 'denied' } | { status: 'missing' }.
-- Neprozradí nic o rozpočtu, který uživatel nesmí číst (ani název, ani rok).
create or replace function public.link_target(p_budget uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
    b record;
begin
    if auth.uid() is null then
        raise exception 'Nepřihlášený uživatel.' using errcode = '42501';
    end if;
    select id, year, code into b from budgets where id = p_budget;
    if not found then return jsonb_build_object('status', 'missing'); end if;
    if not public.can_read_budget(b.id) then return jsonb_build_object('status', 'denied'); end if;
    return jsonb_build_object('status', 'ok', 'year', b.year, 'code', b.code);
end $$;

revoke execute on function public.link_target(uuid) from public, anon;
grant execute on function public.link_target(uuid) to authenticated;

-- Změna v upozornění: navíc id rozpočtu, položky / kapitoly / sloupce a kapitoly (pro odkaz).
create or replace function public._notify_change_entry(c public.change_log, b public.budgets) returns jsonb
language sql stable as $$
    select jsonb_build_object('t', 'change', 'id', c.id, 'at', c.at, 'actor', c.user_label,
        'year', b.year, 'budget', b.name, 'entity', c.entity, 'name', c.entity_name, 'number', c.entity_number, 'kind', c.kind,
        'action', c.action, 'field', c.field, 'detail', c.detail, 'old', c.old_value, 'new', c.new_value,
        'budget_id', c.budget_id, 'entity_id', c.entity_id, 'chapter_id', c.chapter_id)
$$;

-- Událost (čerpání přes práh, nový rozpočet): id rozpočtu se uloží i do data, takže se dostane do zprávy.
create or replace function public._notify_event(
    p_type text, p_budget uuid, p_chapter uuid, p_role uuid, p_target uuid, p_data jsonb
) returns void
language sql security definer set search_path = public as $$
    insert into notify_events (type, actor, actor_label, budget_id, chapter_id, role_id, target_user, data)
    values (p_type, auth.uid(), _log_user_label(), p_budget, p_chapter, p_role, p_target,
            coalesce(p_data, '{}'::jsonb)
            || case when p_budget is not null then jsonb_build_object('budget_id', p_budget) else '{}'::jsonb end)
$$;
