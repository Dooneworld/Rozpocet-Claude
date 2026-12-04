-- =============================================================================
-- Rozpočet ČSMP – migrace 015: historie změn
--
-- Spusťte jednou v Supabase → SQL Editor (po 014_cerpani_do_vyse_zdroje.sql).
--
-- Tabulka change_log zaznamenává, kdo, kdy a co změnil (stará → nová hodnota):
--   * u položek: název, naplánováno (u příjmů přiděleno), čerpáno (u výdajů; čerpáno příjmů je
--     jen dopočtený součet), poznámka, hodnoty volitelných sloupců, čerpání po zdrojích,
--     přidání, smazání a přesun do jiné kapitoly,
--   * u kapitol: přidání, přejmenování, přesun a smazání.
-- Záznamy zapisují triggery přímo na tabulkách, takže zachytí změny z aplikace i přímý zápis
-- přes API. Nezaznamenává se: přečíslování pořadí, dopočty (systémové zápisy), kopie roku
-- a duplikace rozpočtu (nový rozpočet nemá historii) a mazání celé kapitoly nebo rozpočtu
-- po jednotlivých položkách (zaznamená se jen smazání kapitoly).
--
-- Kdo historii vidí: každý, kdo smí číst rozpočet. Záznamy o čerpání po zdrojích vydá databáze
-- jen tomu, kdo smí rozpad čerpání v dané kapitole vidět (právo spending 'view'/'edit').
-- Skryté sloupce (podrobná práva) skrývá aplikace stejně jako v tabulce.
-- Zapisovat do historie nemůže nikdo (jen triggery); historie se smaže se smazáním rozpočtu.
-- Vrácení hodnoty je běžná úprava položky (platí všechna práva a kontroly), proto nová funkce není potřeba.
--
-- Panel 🔔 v aplikaci:
--   * Novinky = změny od posledního spuštění aplikace uživatelem (app_users.last_opened_at,
--     funkce app_opened() ho při spuštění posune a vrátí předchozí hodnotu),
--   * Uživatelé = kdy se kdo naposledy přihlásil a spustil aplikaci (user_activity(), jen administrátor).
-- =============================================================================

create table public.change_log (
    id          bigint generated always as identity primary key,
    budget_id   uuid not null references public.budgets (id) on delete cascade,
    at          timestamptz not null default now(),
    user_id     uuid,                       -- null = zápis bez přihlášení (SQL Editor)
    user_label  text not null default '',   -- jméno nebo e-mail v okamžiku změny
    entity      text not null check (entity in ('item', 'chapter')),
    entity_id   uuid not null,
    entity_name text not null default '',   -- název položky / kapitoly v okamžiku změny
    chapter_id  uuid,                       -- kapitola položky (u kapitoly ona sama) v okamžiku změny
    root_id     uuid,                       -- její hlavní kapitola (podrobná práva, skryté sloupce)
    kind        text,                       -- 'expense' | 'income'
    action      text not null check (action in ('insert', 'update', 'delete', 'move')),
    field       text,                       -- 'name' | 'allocated' | 'spent' | 'note' | 'extra:<id sloupce>' | 'source:<id zdroje>'
    detail      text not null default '',   -- název sloupce nebo zdroje v okamžiku změny
    old_value   jsonb,
    new_value   jsonb
);
create index change_log_budget_idx on public.change_log (budget_id, id desc);
create index change_log_entity_idx on public.change_log (entity_id, id desc);

alter table public.change_log enable row level security;
create policy change_log_select on public.change_log for select to authenticated
    using (public.can_read_budget(budget_id)
           and (field is null or field not like 'source:%' or public._can(chapter_id, 'spending_view')));
-- žádná pravidla pro zápis: historii zapisují jen triggery
revoke all on public.change_log from anon;
revoke insert, update, delete, truncate on public.change_log from authenticated;
grant select on public.change_log to authenticated;

-- ----------------------------------------------------------------- pomocné funkce

create function public._log_user_label() returns text
language sql stable security definer set search_path = public as $$
    select coalesce((select coalesce(nullif(btrim(display_name), ''), email) from app_users where user_id = auth.uid()), '')
$$;

-- Rozpočet vznikl v této transakci (kopie roku, duplikace) nebo už neexistuje (mazání celého
-- rozpočtu): obsah se nezaznamenává.
create function public._log_new_budget(p_budget uuid) returns boolean
language sql stable security definer set search_path = public as $$
    select coalesce((select created_at = now() from budgets where id = p_budget), true)
$$;

create function public._log(
    p_budget uuid, p_entity text, p_entity_id uuid, p_name text, p_chapter uuid, p_root uuid, p_kind text,
    p_action text, p_field text, p_detail text, p_old jsonb, p_new jsonb
) returns void
language sql security definer set search_path = public as $$
    insert into change_log (budget_id, user_id, user_label, entity, entity_id, entity_name, chapter_id, root_id, kind,
                            action, field, detail, old_value, new_value)
    values (p_budget, auth.uid(), _log_user_label(), p_entity, p_entity_id, coalesce(p_name, ''), p_chapter, p_root, p_kind,
            p_action, p_field, coalesce(p_detail, ''), p_old, p_new)
$$;

-- ----------------------------------------------------------------- položky

create function public.tg_log_item() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_root uuid;
    v_kind text;
    k text;
    v_old text;
    v_new text;
begin
    if public._is_system() then return null; end if;
    -- kopie roku nebo rozpočtu (rozpočet vznikl v této transakci) a mazání celého rozpočtu
    if _log_new_budget(case when tg_op = 'DELETE' then old.budget_id else new.budget_id end) then return null; end if;

    if tg_op = 'INSERT' then
        select c.kind into v_kind from chapters c where c.id = new.chapter_id;
        perform _log(new.budget_id, 'item', new.id, new.name, new.chapter_id, _root_chapter(new.chapter_id), v_kind,
                     'insert', null, null, null, to_jsonb(new.name));
        return null;
    end if;

    if tg_op = 'DELETE' then
        -- mazání kapitoly: zaznamená se jen smazání kapitoly
        if not exists (select 1 from chapters where id = old.chapter_id) then return null; end if;
        select c.kind into v_kind from chapters c where c.id = old.chapter_id;
        perform _log(old.budget_id, 'item', old.id, old.name, old.chapter_id, _root_chapter(old.chapter_id), v_kind,
                     'delete', null, null, to_jsonb(old.name), null);
        return null;
    end if;

    -- UPDATE
    v_root := _root_chapter(new.chapter_id);
    select c.kind into v_kind from chapters c where c.id = new.chapter_id;
    if new.chapter_id is distinct from old.chapter_id then
        perform _log(new.budget_id, 'item', new.id, new.name, new.chapter_id, v_root, v_kind, 'move', 'chapter', null,
                     jsonb_build_object('id', old.chapter_id, 'name', (select name from chapters where id = old.chapter_id)),
                     jsonb_build_object('id', new.chapter_id, 'name', (select name from chapters where id = new.chapter_id)));
    end if;
    if new.name is distinct from old.name then
        perform _log(new.budget_id, 'item', new.id, new.name, new.chapter_id, v_root, v_kind, 'update', 'name', null,
                     to_jsonb(old.name), to_jsonb(new.name));
    end if;
    if new.allocated is distinct from old.allocated then
        perform _log(new.budget_id, 'item', new.id, new.name, new.chapter_id, v_root, v_kind, 'update', 'allocated', null,
                     to_jsonb(old.allocated), to_jsonb(new.allocated));
    end if;
    -- čerpáno příjmů je jen dopočtený součet čerpání výdajů (zaznamená se u výdajů)
    if new.spent is distinct from old.spent and v_kind = 'expense' then
        perform _log(new.budget_id, 'item', new.id, new.name, new.chapter_id, v_root, v_kind, 'update', 'spent', null,
                     to_jsonb(old.spent), to_jsonb(new.spent));
    end if;
    if new.note is distinct from old.note then
        perform _log(new.budget_id, 'item', new.id, new.name, new.chapter_id, v_root, v_kind, 'update', 'note', null,
                     to_jsonb(old.note), to_jsonb(new.note));
    end if;
    -- hodnoty sloupců: jen ve stejné hlavní kapitole (při přesunu jinam se sloupce mění celé)
    -- a jen existujících sloupců (smazání sloupce odebere hodnoty samo)
    if new.extra is distinct from old.extra and v_root = _root_chapter(old.chapter_id) then
        for k in select key from jsonb_object_keys(old.extra) key union select key from jsonb_object_keys(new.extra) key loop
            v_old := old.extra ->> k;
            v_new := new.extra ->> k;
            if v_old is distinct from v_new and exists (select 1 from chapter_columns where id::text = k) then
                perform _log(new.budget_id, 'item', new.id, new.name, new.chapter_id, v_root, v_kind, 'update', 'extra:' || k,
                             (select name from chapter_columns where id::text = k),
                             to_jsonb(coalesce(v_old, '')), to_jsonb(coalesce(v_new, '')));
            end if;
        end loop;
    end if;
    return null;
end $$;

create trigger items_log after insert or update or delete on public.items
    for each row execute function public.tg_log_item();

-- ----------------------------------------------------------------- čerpání po zdrojích

create function public.tg_log_item_spending() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_item public.items;
    v_kind text;
    v_source uuid := case when tg_op = 'DELETE' then old.source_id else new.source_id end;
begin
    if public._is_system() then return null; end if;
    select * into v_item from items where id = case when tg_op = 'DELETE' then old.item_id else new.item_id end;
    if not found then return null; end if; -- smazání položky (rozpad se maže s ní)
    if _log_new_budget(v_item.budget_id) then return null; end if;
    if tg_op = 'UPDATE' and new.amount = old.amount then return null; end if;
    select c.kind into v_kind from chapters c where c.id = v_item.chapter_id;
    perform _log(v_item.budget_id, 'item', v_item.id, v_item.name, v_item.chapter_id, _root_chapter(v_item.chapter_id), v_kind,
                 'update', 'source:' || v_source, (select name from items where id = v_source),
                 to_jsonb(case when tg_op = 'INSERT' then 0 else old.amount end),
                 to_jsonb(case when tg_op = 'DELETE' then 0 else new.amount end));
    return null;
end $$;

create trigger item_spending_log after insert or update or delete on public.item_spending
    for each row execute function public.tg_log_item_spending();

-- ----------------------------------------------------------------- kapitoly

create function public.tg_log_chapter() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_root uuid;
begin
    if public._is_system() then return null; end if;
    if _log_new_budget(case when tg_op = 'DELETE' then old.budget_id else new.budget_id end) then return null; end if;

    if tg_op = 'INSERT' then
        perform _log(new.budget_id, 'chapter', new.id, new.name, new.id, _root_chapter(new.id), new.kind,
                     'insert', null, null, null, to_jsonb(new.name));
        return null;
    end if;

    if tg_op = 'DELETE' then
        -- mazání nadřazené kapitoly: zaznamená se jen ta nejvyšší
        if old.parent_id is not null and not exists (select 1 from chapters where id = old.parent_id) then
            return null;
        end if;
        perform _log(old.budget_id, 'chapter', old.id, old.name, old.id,
                     case when old.parent_id is null then old.id else _root_chapter(old.parent_id) end, old.kind,
                     'delete', null, null, to_jsonb(old.name), null);
        return null;
    end if;

    -- UPDATE (pořadí a pořadí částek se nezaznamenávají)
    v_root := _root_chapter(new.id);
    if new.parent_id is distinct from old.parent_id or new.kind is distinct from old.kind then
        perform _log(new.budget_id, 'chapter', new.id, new.name, new.id, v_root, new.kind, 'move', 'chapter', null,
                     jsonb_build_object('id', old.parent_id, 'kind', old.kind, 'name', (select name from chapters where id = old.parent_id)),
                     jsonb_build_object('id', new.parent_id, 'kind', new.kind, 'name', (select name from chapters where id = new.parent_id)));
    end if;
    if new.name is distinct from old.name then
        perform _log(new.budget_id, 'chapter', new.id, new.name, new.id, v_root, new.kind, 'update', 'name', null,
                     to_jsonb(old.name), to_jsonb(new.name));
    end if;
    return null;
end $$;

create trigger chapters_log after insert or update or delete on public.chapters
    for each row execute function public.tg_log_chapter();

-- ----------------------------------------------------------------- poslední spuštění a aktivita uživatelů

alter table public.app_users add column if not exists last_opened_at timestamptz;

-- Zavolá aplikace při spuštění: uloží čas spuštění a vrátí předchozí (od té doby jsou „Novinky“).
create function public.app_opened() returns timestamptz
language plpgsql security definer set search_path = public as $$
declare
    v_prev timestamptz;
begin
    if auth.uid() is null then return null; end if;
    select last_opened_at into v_prev from app_users where user_id = auth.uid();
    update app_users set last_opened_at = now() where user_id = auth.uid();
    return v_prev;
end $$;

-- Aktivita uživatelů (jen administrátor): poslední přihlášení (Supabase Auth) a poslední spuštění aplikace.
create function public.user_activity()
returns table (user_id uuid, email text, display_name text, last_sign_in_at timestamptz, last_opened_at timestamptz)
language plpgsql stable security definer set search_path = public as $$
begin
    if not public.is_admin() then
        raise exception 'Aktivitu uživatelů vidí jen administrátor.' using errcode = '42501';
    end if;
    return query
    select a.user_id, a.email, a.display_name, u.last_sign_in_at, a.last_opened_at
    from app_users a left join auth.users u on u.id = a.user_id
    order by greatest(coalesce(u.last_sign_in_at, '-infinity'), coalesce(a.last_opened_at, '-infinity')) desc, a.email;
end $$;

revoke execute on function public.app_opened(), public.user_activity() from public, anon;
grant execute on function public.app_opened(), public.user_activity() to authenticated;

revoke execute on function public._log(uuid, text, uuid, text, uuid, uuid, text, text, text, text, jsonb, jsonb),
    public._log_user_label(), public._log_new_budget(uuid),
    public.tg_log_item(), public.tg_log_item_spending(), public.tg_log_chapter() from public, anon, authenticated;
