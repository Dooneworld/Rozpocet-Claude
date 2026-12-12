-- =============================================================================
-- Rozpočet ČSMP – migrace 046: zamykání kapitol a podkapitol
--
-- Spouští se automaticky po sloučení do main. Navazuje na 032–035 (konečné / uzamčené položky).
--
--   * Uzamknout lze i kapitolu nebo podkapitolu (chapters.final_at). Zamčená kapitola zamyká vše pod sebou:
--     své položky i podkapitoly (a jejich položky) – jsou jen pro čtení stejně jako uzamčená položka.
--     Do zamčené kapitoly nelze přidat položku ani podkapitolu, nic do ní přesunout ani z ní vyjmout,
--     nelze ji přejmenovat ani smazat (ani kapitolu, která zamčenou podkapitolu obsahuje).
--     Pořadí uvnitř zamčené kapitoly se měnit smí (jako u uzamčené položky).
--   * Zamčenou kapitolu samotnou lze přesunout (i s obsahem) – ne však do jiné zamčené kapitoly a ne pod
--     hlavní kapitolu s jinými sloupci, pokud by se tím ztratily vyplněné hodnoty sloupců jejích položek.
--   * Vlastní zámek položky zůstává samostatný: po odemčení kapitoly má každá položka zase svůj původní stav.
--   * Zamykat a odemykat smí ten, kdo má právo „Uzamykat položky a kapitoly“ (role_chapter_rights.can_finalize,
--     stejné právo jako u položek, platí pro celou hlavní kapitolu); administrátor vždy.
--   * Historie a upozornění: uzamčení a odemčení kapitoly (pole 'final' u entity 'chapter').
--   * Kopie roku a rozpočtu začínají odemčené (final_at se nekopíruje).
-- =============================================================================

alter table public.chapters add column if not exists final_at timestamptz;
alter table public.chapters add column if not exists final_by uuid;

-- ----------------------------------------------------------------- pomocné funkce

-- Nejbližší zamčená kapitola: sama kapitola nebo některá nadřazená (null = nic nad ní není zamčené).
create function public._chapter_lock(p_chapter uuid) returns uuid
language sql stable security definer set search_path = public as $$
    with recursive up as (
        select id, parent_id, final_at, 0 as d from chapters where id = p_chapter
        union all
        select c.id, c.parent_id, c.final_at, up.d + 1 from chapters c join up on c.id = up.parent_id
    )
    select id from up where final_at is not null order by d limit 1
$$;

-- Je zamčená kapitola sama, nebo některá z jejích podkapitol (v libovolné hloubce)?
create function public._subtree_lock(p_chapter uuid) returns uuid
language sql stable security definer set search_path = public as $$
    with recursive sub as (
        select id, final_at, 0 as d from chapters where id = p_chapter
        union all
        select c.id, c.final_at, sub.d + 1 from chapters c join sub on c.parent_id = sub.id
    )
    select id from sub where final_at is not null order by d limit 1
$$;

-- Chyba „kapitola je zamčená“ s názvem kapitoly, která zámek drží.
create function public._locked_chapter_error(p_lock uuid) returns void
language plpgsql stable security definer set search_path = public as $$
begin
    raise exception 'Kapitola „%“ je uzamčená – je jen pro čtení. Nejdřív ji odemkněte.',
        coalesce(nullif((select name from chapters where id = p_lock), ''), '(bez názvu)') using errcode = 'RB400';
end $$;

-- ----------------------------------------------------------------- položky v zamčené kapitole

-- Jako v migraci 034, navíc zámek kapitoly (vlastní nebo zděděný od nadřazené kapitoly).
create or replace function public.tg_item_final() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_lock uuid;
begin
    -- bez přihlášení (SQL Editor, obnova zálohy) a systémové zápisy (dopočet čerpání zdrojů, převod sloupců)
    if auth.uid() is null or public._is_system() then
        return case when tg_op = 'DELETE' then old else new end;
    end if;

    if tg_op = 'INSERT' then
        v_lock := _chapter_lock(new.chapter_id);
        if v_lock is not null then perform _locked_chapter_error(v_lock); end if;
        if new.final_at is not null then
            if coalesce(current_setting('rozpocet.copying_year', true), '') = '1' or _log_new_budget(new.budget_id) then
                new.final_at := null; new.final_by := null; -- kopie rozpočtu nebo roku začíná odemčená
            elsif not _can(new.chapter_id, 'finalize') then
                perform _deny('Nemáte oprávnění označit položku jako konečnou.');
            end if;
        end if;
        return new;
    end if;

    if tg_op = 'DELETE' then
        -- kaskáda po smazání kapitoly nebo rozpočtu
        if not exists (select 1 from chapters where id = old.chapter_id)
           or not exists (select 1 from budgets where id = old.budget_id) then
            return old;
        end if;
        v_lock := _chapter_lock(old.chapter_id);
        if v_lock is not null then perform _locked_chapter_error(v_lock); end if;
        if old.final_at is null then return old; end if;
        raise exception 'Položka je označena jako konečná – je jen pro čtení. Nejdřív zrušte označení.' using errcode = 'RB400';
    end if;

    -- UPDATE: uzamčení / odemčení položky (i v zamčené kapitole – vlastní stav položky)
    if new.final_at is distinct from old.final_at and (new.final_at is null) <> (old.final_at is null) then
        if not _can(old.chapter_id, 'finalize') then
            perform _deny('Nemáte oprávnění měnit označení „konečná“ v této kapitole.');
        end if;
        if new.final_at is null then new.final_by := null; else new.final_by := auth.uid(); end if;
    end if;

    -- zamčená kapitola: obsah položek ani jejich umístění se nemění (pořadí v kapitole ano)
    v_lock := _chapter_lock(old.chapter_id);
    if v_lock is null and new.chapter_id is distinct from old.chapter_id then
        v_lock := _chapter_lock(new.chapter_id); -- přesun do zamčené kapitoly
    end if;
    if v_lock is not null and (
           new.chapter_id is distinct from old.chapter_id or new.name is distinct from old.name
           or new.allocated is distinct from old.allocated or new.spent is distinct from old.spent
           or new.note is distinct from old.note or new.spending_rev is distinct from old.spending_rev
           or _clean_extra(new.chapter_id, old.extra) is distinct from _clean_extra(new.chapter_id, new.extra)) then
        perform _locked_chapter_error(v_lock);
    end if;

    if old.final_at is null or new.final_at is null then return new; end if;

    -- konečná položka zůstává konečná: obsah se nemění (pořadí a kapitola ano)
    -- přesun do jiné kapitoly je povolen (034); hodnoty sloupců se při něm převedou jako v move_item
    if new.name is distinct from old.name
       or new.spent is distinct from old.spent or new.note is distinct from old.note
       or new.spending_rev is distinct from old.spending_rev
       or _clean_extra(new.chapter_id, case when new.chapter_id is distinct from old.chapter_id
                then _move_item_extra(old.extra, _root_chapter(old.chapter_id), _root_chapter(new.chapter_id))
                else old.extra end)
          is distinct from _clean_extra(new.chapter_id, new.extra)
       or (new.allocated is distinct from old.allocated
           and not (coalesce(current_setting('rozpocet.settling', true), '') = '1'
                    and sign(new.spent - new.allocated) * sign(old.spent - old.allocated) >= 0
                    and abs(new.spent - new.allocated) < abs(old.spent - old.allocated))) then
        raise exception 'Položka je označena jako konečná – je jen pro čtení. Jedinou povolenou změnou je vyrovnání alokace.'
            using errcode = 'RB400';
    end if;
    return new;
end $$;

-- ----------------------------------------------------------------- zamčená kapitola

-- Běží po hlídání uzavřeného roku (a_…) a před právy (chapters_rights); názvy BEFORE triggerů určují pořadí.
create function public.tg_chapter_final() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_lock uuid;
    v_old_root uuid;
    v_new_root uuid;
begin
    if auth.uid() is null or public._is_system() then
        return case when tg_op = 'DELETE' then old else new end;
    end if;

    if tg_op = 'INSERT' then
        if new.final_at is not null then
            if coalesce(current_setting('rozpocet.copying_year', true), '') = '1' or _log_new_budget(new.budget_id) then
                new.final_at := null; new.final_by := null;
            elsif new.parent_id is null or not _can(new.parent_id, 'finalize') then
                perform _deny('Nemáte oprávnění uzamknout kapitolu.');
            else
                new.final_by := auth.uid();
            end if;
        end if;
        if new.parent_id is not null then
            v_lock := _chapter_lock(new.parent_id);
            if v_lock is not null then perform _locked_chapter_error(v_lock); end if;
        end if;
        return new;
    end if;

    if tg_op = 'DELETE' then
        -- kaskáda po smazání nadřazené kapitoly nebo celého rozpočtu
        if not exists (select 1 from budgets where id = old.budget_id)
           or (old.parent_id is not null and not exists (select 1 from chapters where id = old.parent_id)) then
            return old;
        end if;
        v_lock := coalesce(_chapter_lock(old.id), _subtree_lock(old.id));
        if v_lock is not null then perform _locked_chapter_error(v_lock); end if;
        return old;
    end if;

    -- UPDATE: uzamčení / odemčení
    if (new.final_at is null) <> (old.final_at is null) then
        if not _can(old.id, 'finalize') then
            perform _deny('Nemáte oprávnění zamykat ani odemykat kapitoly v této kapitole.');
        end if;
        if new.final_at is null then new.final_by := null; else new.final_by := auth.uid(); end if;
    end if;

    v_lock := _chapter_lock(old.id); -- stav před změnou (tato kapitola nebo nadřazená)
    if v_lock is not null and new.name is distinct from old.name then
        perform _locked_chapter_error(v_lock);
    end if;
    if new.parent_id is distinct from old.parent_id then
        -- z kapitoly zamčené nadřazenou kapitolou nic nevyjmeme
        if v_lock is not null and v_lock <> old.id then perform _locked_chapter_error(v_lock); end if;
        -- do zamčené kapitoly nic nepřesuneme
        if new.parent_id is not null then
            v_lock := _chapter_lock(new.parent_id);
            if v_lock is not null then perform _locked_chapter_error(v_lock); end if;
        end if;
        -- zamčená kapitola smí jinam, jen když nepřijde o vyplněné hodnoty sloupců
        if old.final_at is not null or _subtree_lock(old.id) is not null then
            v_old_root := _root_chapter(old.id);
            v_new_root := case when new.parent_id is null then old.id else _root_chapter(new.parent_id) end;
            if v_new_root <> old.id and v_new_root is distinct from v_old_root
               and not _same_columns(v_old_root, v_new_root)
               and exists (
                   with recursive sub as (
                       select id from chapters where id = old.id
                       union all
                       select c.id from chapters c join sub on c.parent_id = sub.id
                   )
                   select 1 from items i
                   where i.chapter_id in (select id from sub)
                     and exists (select 1 from jsonb_each_text(i.extra) e where btrim(e.value) <> '')) then
                raise exception 'Zamčenou kapitolu nelze přesunout pod kapitolu s jinými sloupci – ztratily by se hodnoty jejích položek.'
                    using errcode = 'RB400';
            end if;
        end if;
    end if;
    return new;
end $$;

create trigger chapters_final before insert or update or delete on public.chapters
    for each row execute function public.tg_chapter_final();

-- Uzamčení / odemčení kapitoly. p_version = verze kapitoly v aplikaci (souběžné úpravy).
create function public.set_chapter_final(p_chapter uuid, p_version int, p_final boolean) returns public.chapters
language plpgsql set search_path = public as $$
declare
    v_row public.chapters;
begin
    select * into v_row from chapters where id = p_chapter;
    if not found then perform _conflict('Kapitolu'); end if;
    perform _require_edit(v_row.budget_id);
    if not _can(v_row.id, 'finalize') then
        perform _deny('Nemáte oprávnění zamykat ani odemykat kapitoly v této kapitole.');
    end if;
    if p_version is not null and v_row.version <> p_version then perform _conflict('Kapitolu'); end if;
    if coalesce(p_final, false) = (v_row.final_at is not null) then return v_row; end if;
    update chapters set final_at = case when coalesce(p_final, false) then now() end
    where id = p_chapter
    returning * into v_row;
    return v_row;
end $$;

revoke execute on function public.set_chapter_final(uuid, int, boolean) from public, anon;
grant execute on function public.set_chapter_final(uuid, int, boolean) to authenticated;
revoke execute on function public._chapter_lock(uuid), public._subtree_lock(uuid), public._locked_chapter_error(uuid) from public, anon;
grant execute on function public._chapter_lock(uuid), public._subtree_lock(uuid), public._locked_chapter_error(uuid) to authenticated;

-- ----------------------------------------------------------------- historie: uzamčení a odemčení kapitoly

create function public.tg_log_chapter_final() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    if public._is_system() or _log_new_budget(new.budget_id) then return null; end if;
    if (new.final_at is null) = (old.final_at is null) then return null; end if;
    perform _log(new.budget_id, 'chapter', new.id, new.name, new.id, _root_chapter(new.id), new.kind,
                 'update', 'final', null, to_jsonb(old.final_at is not null), to_jsonb(new.final_at is not null));
    return null;
end $$;

create trigger chapters_log_final after update of final_at on public.chapters
    for each row execute function public.tg_log_chapter_final();
