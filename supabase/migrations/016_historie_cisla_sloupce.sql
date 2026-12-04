-- =============================================================================
-- Rozpočet ČSMP – migrace 016: historie změn – čísla položek a kapitol, změny sloupců
--
-- Spusťte jednou v Supabase → SQL Editor (po 015_historie_zmen.sql).
--
--   * Každý záznam historie si uloží číslo položky nebo kapitoly v okamžiku změny
--     (change_log.entity_number, např. „1.2“), takže i u smazané položky je vidět, která to byla.
--   * Nově se zaznamenává přidání, přejmenování, změna typu a smazání volitelného sloupce
--     (entity = 'column'; entity_number = číslo hlavní kapitoly, detail = její název).
--     Pořadí a šířka sloupců se nezaznamenávají.
-- Starší záznamy číslo nemají (aplikace ukáže aktuální číslo, pokud položka existuje).
-- =============================================================================

alter table public.change_log add column if not exists entity_number text not null default '';
alter table public.change_log drop constraint if exists change_log_entity_check;
alter table public.change_log add constraint change_log_entity_check check (entity in ('item', 'chapter', 'column'));

-- ----------------------------------------------------------------- číslování (stejně jako aplikace)

-- Číslo kapitoly: hlavní kapitoly se číslují zvlášť ve výdajích a v příjmech od 1; podkapitola
-- následuje za přímými položkami nadřazené kapitoly (kapitola 1 se dvěma položkami má podkapitolu 1.3).
-- p_position = pořadí, které se má použít (u smazané kapitoly její původní pořadí).
create function public._chapter_number_at(p_budget uuid, p_parent uuid, p_kind text, p_position int) returns text
language plpgsql stable security definer set search_path = public as $$
begin
    if p_parent is null then
        return ((select count(*) from chapters
                 where budget_id = p_budget and parent_id is null and kind = p_kind and position < p_position) + 1)::text;
    end if;
    return public._chapter_number(p_parent) || '.' ||
        ((select count(*) from items where chapter_id = p_parent)
         + (select count(*) from chapters where parent_id = p_parent and position < p_position) + 1)::text;
end $$;

create function public._chapter_number(p_chapter uuid) returns text
language plpgsql stable security definer set search_path = public as $$
declare
    r public.chapters;
begin
    select * into r from chapters where id = p_chapter;
    if not found then return ''; end if;
    return public._chapter_number_at(r.budget_id, r.parent_id, r.kind, r.position);
end $$;

-- Číslo položky s daným pořadím v kapitole.
create function public._item_number_at(p_chapter uuid, p_position int) returns text
language sql stable security definer set search_path = public as $$
    select case when exists (select 1 from chapters where id = p_chapter) then
        public._chapter_number(p_chapter) || '.' ||
        ((select count(*) from items where chapter_id = p_chapter and position < p_position) + 1)::text
    else '' end
$$;

-- ----------------------------------------------------------------- doplnění čísla do záznamu

-- Číslo se doplní při zápisu záznamu: u položky a kapitoly z jejího aktuálního umístění (u smazané
-- z umístění před smazáním, které trigger předá v entity_number jako „@<pořadí>“).
create function public.tg_change_log_number() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_pos int;
    r public.chapters;
begin
    if new.entity_number like '@%' then
        v_pos := substr(new.entity_number, 2)::int;
        if new.entity = 'item' then
            new.entity_number := _item_number_at(new.chapter_id, v_pos);
        else
            new.entity_number := '';
        end if;
        return new;
    end if;
    if new.entity_number <> '' then return new; end if;
    if new.entity = 'item' then
        new.entity_number := coalesce((select _item_number_at(i.chapter_id, i.position) from items i where i.id = new.entity_id), '');
    elsif new.entity = 'chapter' then
        new.entity_number := _chapter_number(new.entity_id);
    elsif new.entity = 'column' then
        new.entity_number := _chapter_number(new.chapter_id);
    end if;
    return new;
end $$;

create trigger change_log_number before insert on public.change_log
    for each row execute function public.tg_change_log_number();

-- Smazaná položka: číslo podle původního pořadí (po smazání se zbytek ještě nepřečísloval).
create or replace function public.tg_log_item() returns trigger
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
        insert into change_log (budget_id, user_id, user_label, entity, entity_id, entity_name, entity_number,
                                chapter_id, root_id, kind, action, old_value)
        values (old.budget_id, auth.uid(), _log_user_label(), 'item', old.id, old.name, '@' || old.position,
                old.chapter_id, _root_chapter(old.chapter_id), v_kind, 'delete', to_jsonb(old.name));
        return null;
    end if;

    -- UPDATE
    v_root := _root_chapter(new.chapter_id);
    select c.kind into v_kind from chapters c where c.id = new.chapter_id;
    if new.chapter_id is distinct from old.chapter_id then
        perform _log(new.budget_id, 'item', new.id, new.name, new.chapter_id, v_root, v_kind, 'move', 'chapter', null,
                     jsonb_build_object('id', old.chapter_id, 'name', (select name from chapters where id = old.chapter_id),
                                        'number', _chapter_number(old.chapter_id)),
                     jsonb_build_object('id', new.chapter_id, 'name', (select name from chapters where id = new.chapter_id),
                                        'number', _chapter_number(new.chapter_id)));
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

-- Smazaná kapitola: číslo podle původního umístění.
create or replace function public.tg_log_chapter() returns trigger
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
        insert into change_log (budget_id, user_id, user_label, entity, entity_id, entity_name, entity_number,
                                chapter_id, root_id, kind, action, old_value)
        values (old.budget_id, auth.uid(), _log_user_label(), 'chapter', old.id, old.name,
                _chapter_number_at(old.budget_id, old.parent_id, old.kind, old.position), old.id,
                case when old.parent_id is null then old.id else _root_chapter(old.parent_id) end, old.kind,
                'delete', to_jsonb(old.name));
        return null;
    end if;

    v_root := _root_chapter(new.id);
    if new.parent_id is distinct from old.parent_id or new.kind is distinct from old.kind then
        perform _log(new.budget_id, 'chapter', new.id, new.name, new.id, v_root, new.kind, 'move', 'chapter', null,
                     jsonb_build_object('id', old.parent_id, 'kind', old.kind, 'name', (select name from chapters where id = old.parent_id),
                                        'number', _chapter_number(old.parent_id)),
                     jsonb_build_object('id', new.parent_id, 'kind', new.kind, 'name', (select name from chapters where id = new.parent_id),
                                        'number', _chapter_number(new.parent_id)));
    end if;
    if new.name is distinct from old.name then
        perform _log(new.budget_id, 'chapter', new.id, new.name, new.id, v_root, new.kind, 'update', 'name', null,
                     to_jsonb(old.name), to_jsonb(new.name));
    end if;
    return null;
end $$;

-- ----------------------------------------------------------------- volitelné sloupce

create function public.tg_log_column() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_ch public.chapters;
begin
    if public._is_system() then return null; end if;
    if _log_new_budget(case when tg_op = 'DELETE' then old.budget_id else new.budget_id end) then return null; end if;
    select * into v_ch from chapters where id = case when tg_op = 'DELETE' then old.chapter_id else new.chapter_id end;
    if not found then return null; end if; -- smazání celé kapitoly
    if tg_op = 'INSERT' then
        perform _log(new.budget_id, 'column', new.id, new.name, new.chapter_id, new.chapter_id, v_ch.kind,
                     'insert', null, v_ch.name, null, to_jsonb(new.name));
    elsif tg_op = 'DELETE' then
        perform _log(old.budget_id, 'column', old.id, old.name, old.chapter_id, old.chapter_id, v_ch.kind,
                     'delete', null, v_ch.name, to_jsonb(old.name), null);
    else
        if new.name is distinct from old.name then
            perform _log(new.budget_id, 'column', new.id, new.name, new.chapter_id, new.chapter_id, v_ch.kind,
                         'update', 'name', v_ch.name, to_jsonb(old.name), to_jsonb(new.name));
        end if;
        if new.type is distinct from old.type then
            perform _log(new.budget_id, 'column', new.id, new.name, new.chapter_id, new.chapter_id, v_ch.kind,
                         'update', 'type', v_ch.name, to_jsonb(old.type), to_jsonb(new.type));
        end if;
    end if;
    return null;
end $$;

create trigger chapter_columns_log after insert or update of name, type or delete on public.chapter_columns
    for each row execute function public.tg_log_column();

revoke execute on function public._chapter_number_at(uuid, uuid, text, int), public._chapter_number(uuid),
    public._item_number_at(uuid, int), public.tg_change_log_number(), public.tg_log_column()
    from public, anon, authenticated;
