-- =============================================================================
-- Rozpočet ČSMP – migrace 032: konečné (uzamčené) položky a vyrovnání alokace
--
-- Spouští se automaticky po sloučení do main (supabase/migrate.sh). Spustit ji lze jen jednou.
--
--   * Nové podrobné právo role v hlavní kapitole: role_chapter_rights.can_finalize („Uzamykat položky“).
--     Bez nastavení (null) ho má správce rozpočtu, právo úprav ne; administrátor vždy.
--     Kdo ho má, vidí na pravém konci řádku položky zaškrtávátko „konečná“.
--   * Konečná položka (items.final_at) je jen pro čtení: nelze ji přejmenovat, měnit částky, poznámku,
--     hodnoty sloupců ani čerpání po zdrojích, přesunout do jiné kapitoly ani smazat – ani administrátorem.
--     Odemknout (odškrtnout) ji smí jen ten, kdo má právo ji uzamknout.
--   * Vyrovnání (settle_item): u položky konečné nebo přečerpané, kde se alokováno liší od vyčerpáno,
--     se alokace nastaví na vyčerpáno a rozdíl se převede na jinou položku stejné kapitoly
--     (přebytek se do ní přidá, chybějící částka se z ní ubere – jen z její nevyčerpané alokace).
--     Jedna transakce, jeden příkaz (kontrola výdajů ≤ příjmů platí pro výsledek). Je to jediná
--     změna povolená u konečné položky. Vyžaduje právo měnit alokaci v kapitole; uzavřený rok ji odmítne.
--   * Historie: uzamčení a odemčení položky (pole 'final'); vyrovnání se zapíše jako změna alokace obou položek.
-- =============================================================================

alter table public.role_chapter_rights add column if not exists can_finalize boolean;
alter table public.items add column if not exists final_at timestamptz;
alter table public.items add column if not exists final_by uuid;

-- ----------------------------------------------------------------- výsledná práva uživatele

drop function public.my_chapter_rights(int);
drop function public._chapter_rights(uuid);

-- Jako v migraci 029, navíc finalize (uzamykat položky).
create function public._chapter_rights(p_chapter uuid)
returns table (chapter_id uuid, level text, allocated boolean, spent boolean, extra boolean,
               note boolean, structure boolean, columns boolean, hidden text[], spending text, finalize boolean)
language plpgsql stable security definer set search_path = public as $$
#variable_conflict use_column
declare
    v_root uuid := public._root_chapter(p_chapter);
    v_budget uuid;
    v_kind text;
    v_level text;
begin
    select c.budget_id, c.kind into v_budget, v_kind from public.chapters c where c.id = v_root;
    if v_budget is null then return; end if;
    v_level := public.budget_access(v_budget);
    if v_level is null then return; end if;
    if v_level = 'admin' then
        return query select v_root, v_level, true, true, true, true, true, true, '{}'::text[], 'edit'::text, true;
        return;
    end if;
    return query
    with r0 as (
        select rp.access as acc, x.can_allocated as a, x.can_extra as e, x.can_note as n,
               x.can_structure as s, x.can_columns as k, coalesce(x.hidden, '{}'::text[]) as h, x.spending as sp0,
               x.can_finalize as f
        from public.budgets b
        join public.role_permissions rp on rp.budget_code in (b.code, '*')
        join public.user_roles ur on ur.role_id = rp.role_id and ur.user_id = auth.uid()
        left join public.role_chapter_rights x on x.role_id = rp.role_id and x.chapter_id = v_root
        where b.id = v_budget
    ), r as (
        select r0.*,
               (r0.acc = 'manage' or (r0.acc = 'edit' and v_kind = 'expense')) as m,
               coalesce(r0.sp0, case when r0.acc = 'manage' then 'edit' else 'none' end) as sp
        from r0
    )
    select v_root, v_level,
        coalesce(bool_or(r.m and coalesce(r.a, true)), false),
        coalesce(bool_or(r.m and r.sp = 'edit'), false),
        coalesce(bool_or(r.m and coalesce(r.e, true)), false),
        coalesce(bool_or(r.m and coalesce(r.n, true)), false),
        coalesce(bool_or(r.m and coalesce(r.s, true)), false),
        coalesce(bool_or(r.m and coalesce(r.k, r.acc = 'manage')), false),
        coalesce((select array_agg(distinct hh order by hh) from r r1, unnest(r1.h) hh
                  where not exists (select 1 from r r2 where not (r2.h @> array[hh]))), '{}'::text[]),
        case
            when coalesce(bool_or(r.m and r.sp = 'edit'), false) then 'edit'
            when coalesce(bool_or((r.acc = 'manage' or v_kind = 'expense') and r.sp in ('view', 'edit')), false) then 'view'
            else 'none'
        end,
        coalesce(bool_or(r.m and coalesce(r.f, r.acc = 'manage')), false)
    from r;
end $$;

create or replace function public._can(p_chapter uuid, p_what text) returns boolean
language sql stable security definer set search_path = public as $$
    select coalesce((
        select case p_what
            when 'allocated' then r.allocated when 'spent' then r.spent when 'extra' then r.extra
            when 'note' then r.note when 'structure' then r.structure when 'columns' then r.columns
            when 'spending_view' then r.spending in ('view', 'edit')
            when 'spending_edit' then r.spending = 'edit'
            when 'finalize' then r.finalize
        end
        from public._chapter_rights(p_chapter) r
    ), false)
$$;

create function public.my_chapter_rights(p_year int)
returns table (chapter_id uuid, level text, allocated boolean, spent boolean, extra boolean,
               note boolean, structure boolean, columns boolean, hidden text[], spending text, finalize boolean)
language sql stable set search_path = public as $$
    select r.* from public.budgets b
    join public.chapters c on c.budget_id = b.id and c.parent_id is null
    cross join lateral public._chapter_rights(c.id) r
    where b.year = p_year
$$;

revoke execute on function public._chapter_rights(uuid), public.my_chapter_rights(int) from public, anon;
grant execute on function public._chapter_rights(uuid), public.my_chapter_rights(int) to authenticated;

-- ----------------------------------------------------------------- nastavení podrobných práv (administrátor)

drop function public.set_chapter_rights(uuid, uuid, boolean, boolean, boolean, boolean, boolean, text[], text);

-- Jako v migraci 012, navíc p_finalize (null = ponechat, u nového řádku výchozí podle práva role).
create function public.set_chapter_rights(
    p_role uuid, p_chapter uuid, p_allocated boolean, p_extra boolean, p_note boolean,
    p_structure boolean, p_columns boolean, p_hidden text[], p_spending text default null, p_finalize boolean default null
) returns void
language plpgsql set search_path = public as $$
begin
    if not public.is_admin() then
        raise exception 'Podrobná práva nastavuje jen administrátor.' using errcode = '42501';
    end if;
    if p_spending is not null and p_spending not in ('none', 'view', 'edit') then
        raise exception 'Neplatné právo k čerpání po zdrojích.' using errcode = 'RB400';
    end if;
    insert into role_chapter_rights (role_id, chapter_id, budget_id, can_allocated, can_extra, can_note,
                                     can_structure, can_columns, hidden, spending, can_finalize)
    select p_role, p_chapter, c.budget_id, coalesce(p_allocated, true), coalesce(p_extra, true), coalesce(p_note, true),
           coalesce(p_structure, true), coalesce(p_columns, false),
           coalesce((select array_agg(distinct h order by h) from unnest(p_hidden) h where h is not null and h <> ''), '{}'),
           coalesce(p_spending, 'none'), p_finalize
    from chapters c where c.id = p_chapter
    on conflict (role_id, chapter_id) do update set
        can_allocated = excluded.can_allocated, can_extra = excluded.can_extra, can_note = excluded.can_note,
        can_structure = excluded.can_structure, can_columns = excluded.can_columns, hidden = excluded.hidden,
        spending = coalesce(p_spending, role_chapter_rights.spending),
        can_finalize = coalesce(p_finalize, role_chapter_rights.can_finalize);
    if not found then
        raise exception 'Kapitola mezitím byla smazána.' using errcode = 'RB409';
    end if;
end $$;

revoke execute on function public.set_chapter_rights(uuid, uuid, boolean, boolean, boolean, boolean, boolean, text[], text, boolean) from public, anon;
grant execute on function public.set_chapter_rights(uuid, uuid, boolean, boolean, boolean, boolean, boolean, text[], text, boolean) to authenticated;

-- ----------------------------------------------------------------- konečná položka = jen pro čtení

-- Běží po hlídání uzavřeného roku (a_…) a před podrobnými právy (items_rights); názvy BEFORE triggerů
-- určují pořadí.
create function public.tg_item_final() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    -- bez přihlášení (SQL Editor, obnova zálohy) a systémové zápisy (dopočet čerpání zdrojů, převod sloupců)
    if auth.uid() is null or public._is_system() then
        return case when tg_op = 'DELETE' then old else new end;
    end if;

    if tg_op = 'INSERT' then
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
        if old.final_at is null then return old; end if;
        -- kaskáda po smazání kapitoly nebo rozpočtu
        if not exists (select 1 from chapters where id = old.chapter_id)
           or not exists (select 1 from budgets where id = old.budget_id) then
            return old;
        end if;
        raise exception 'Položka je označena jako konečná – je jen pro čtení. Nejdřív zrušte označení.' using errcode = 'RB400';
    end if;

    -- UPDATE: uzamčení / odemčení
    if new.final_at is distinct from old.final_at and (new.final_at is null) <> (old.final_at is null) then
        if not _can(old.chapter_id, 'finalize') then
            perform _deny('Nemáte oprávnění měnit označení „konečná“ v této kapitole.');
        end if;
        if new.final_at is null then new.final_by := null; else new.final_by := auth.uid(); end if;
    end if;
    if old.final_at is null or new.final_at is null then return new; end if;

    -- konečná položka zůstává konečná: obsah se nemění (pořadí v kapitole ano)
    if new.chapter_id is distinct from old.chapter_id or new.name is distinct from old.name
       or new.spent is distinct from old.spent or new.note is distinct from old.note
       or new.spending_rev is distinct from old.spending_rev
       or _clean_extra(new.chapter_id, old.extra) is distinct from _clean_extra(new.chapter_id, new.extra)
       or (new.allocated is distinct from old.allocated
           and not (coalesce(current_setting('rozpocet.settling', true), '') = '1' and new.allocated = new.spent)) then
        raise exception 'Položka je označena jako konečná – je jen pro čtení. Jedinou povolenou změnou je vyrovnání alokace.'
            using errcode = 'RB400';
    end if;
    return new;
end $$;

create trigger items_final before insert or update or delete on public.items
    for each row execute function public.tg_item_final();

-- Uzamčení / odemčení položky. p_version = verze položky v aplikaci (souběžné úpravy).
create function public.set_item_final(p_item uuid, p_version int, p_final boolean) returns public.items
language plpgsql set search_path = public as $$
declare
    v_row public.items;
begin
    select * into v_row from items where id = p_item;
    if not found then perform _conflict('Položku'); end if;
    perform _require_edit(v_row.budget_id);
    if not _can(v_row.chapter_id, 'finalize') then
        perform _deny('Nemáte oprávnění měnit označení „konečná“ v této kapitole.');
    end if;
    if p_version is not null and v_row.version <> p_version then perform _conflict('Položku'); end if;
    if coalesce(p_final, false) = (v_row.final_at is not null) then return v_row; end if;
    update items set final_at = case when coalesce(p_final, false) then now() end
    where id = p_item
    returning * into v_row;
    return v_row;
end $$;

-- Vyrovnání alokace: položka p_item dostane alokováno = vyčerpáno, rozdíl převezme položka p_other
-- ze stejné kapitoly. Jen u konečné nebo přečerpané položky.
create function public.settle_item(p_item uuid, p_version int, p_other uuid, p_other_version int) returns void
language plpgsql set search_path = public as $$
declare
    v_row public.items;
    v_other public.items;
    v_kind text;
    v_diff numeric;
    v_free text;
    v_need text;
begin
    select * into v_row from items where id = p_item;
    if not found then perform _conflict('Položku'); end if;
    perform _require_edit(v_row.budget_id);
    perform _lock_budget(v_row.budget_id);
    select * into v_row from items where id = p_item;
    if p_version is not null and v_row.version <> p_version then perform _conflict('Položku'); end if;
    select * into v_other from items where id = p_other;
    if not found then perform _conflict('Druhou položku'); end if;
    if p_other_version is not null and v_other.version <> p_other_version then perform _conflict('Druhou položku'); end if;
    if v_other.id = v_row.id or v_other.chapter_id <> v_row.chapter_id then
        raise exception 'Alokaci lze převést jen mezi položkami stejné kapitoly.' using errcode = 'RB400';
    end if;
    if v_other.final_at is not null then
        raise exception 'Položka „%“ je konečná – její alokaci nelze měnit.', v_other.name using errcode = 'RB400';
    end if;
    if not _can(v_row.chapter_id, 'allocated') then
        perform _deny('Nemáte oprávnění měnit alokaci v této kapitole.');
    end if;
    select kind into v_kind from chapters where id = v_row.chapter_id;
    v_diff := v_row.allocated - v_row.spent;
    if v_diff = 0 then
        raise exception 'Alokace položky už odpovídá vyčerpání.' using errcode = 'RB400';
    end if;
    if v_row.final_at is null and not (v_kind = 'expense' and v_diff < 0) then
        raise exception 'Vyrovnat lze jen konečnou nebo přečerpanou položku.' using errcode = 'RB400';
    end if;
    if v_diff < 0 and v_other.allocated - v_other.spent < -v_diff then
        v_free := replace(replace(to_char(greatest(v_other.allocated - v_other.spent, 0), 'FM999,999,999,990.00'), ',', ' '), '.', ',') || ' Kč';
        v_need := replace(replace(to_char(-v_diff, 'FM999,999,999,990.00'), ',', ' '), '.', ',') || ' Kč';
        raise exception 'Položka „%“ nemá dost nevyčerpané alokace (zbývá %, potřeba %).',
            v_other.name, v_free, v_need using errcode = 'RB400';
    end if;
    perform set_config('rozpocet.settling', '1', true);
    -- jedním příkazem: kontroly součtů (výdaje ≤ příjmy, čerpání zdrojů ≤ přiděleno) vidí až výsledek
    update items set allocated = case when id = v_row.id then v_row.spent else v_other.allocated + v_diff end
    where id in (v_row.id, v_other.id);
    perform set_config('rozpocet.settling', '', true);
end $$;

revoke execute on function public.set_item_final(uuid, int, boolean), public.settle_item(uuid, int, uuid, int) from public, anon;
grant execute on function public.set_item_final(uuid, int, boolean), public.settle_item(uuid, int, uuid, int) to authenticated;

-- ----------------------------------------------------------------- historie: uzamčení a odemčení

create function public.tg_log_item_final() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_kind text;
begin
    if public._is_system() or _log_new_budget(new.budget_id) then return null; end if;
    if (new.final_at is null) = (old.final_at is null) then return null; end if;
    select c.kind into v_kind from chapters c where c.id = new.chapter_id;
    perform _log(new.budget_id, 'item', new.id, new.name, new.chapter_id, _root_chapter(new.chapter_id), v_kind,
                 'update', 'final', null, to_jsonb(old.final_at is not null), to_jsonb(new.final_at is not null));
    return null;
end $$;

create trigger items_log_final after update of final_at on public.items
    for each row execute function public.tg_log_item_final();

-- ----------------------------------------------------------------- kopie roku a rozpočtu přenesou i právo uzamykat


-- Jako v migraci 028 (create_year) a 027 (duplicate_budget); podrobná práva se kopírují i s can_finalize.
-- Položky kopie začínají odemčené (final_at se nekopíruje).

create or replace function public.create_year(
    p_year int, p_source int default null, p_reset_allocated boolean default false,
    p_codes text[] default null, p_structure boolean default true
)
returns void
language plpgsql security definer set search_path = public as $$
declare
    b record;
    v_new_budget uuid;
begin
    if not (public.is_admin() or public.is_budget_manager()) then
        raise exception 'Rok může založit jen administrátor nebo správce rozpočtu.' using errcode = '42501';
    end if;
    -- kopie roku zachovává kódy, takže práva platí dál; nové přístupy se nepřidělují (tg_budget_manager_grant)
    perform set_config('rozpocet.copying_year', '1', true);
    if exists (select 1 from years where year = p_year) then
        raise exception 'Rok % už existuje.', p_year using errcode = 'RB400';
    end if;
    insert into years (year) values (p_year);
    if p_source is null then perform set_config('rozpocet.copying_year', '', true); return; end if;
    if not exists (select 1 from years where year = p_source) then
        raise exception 'Zdrojový rok neexistuje.' using errcode = 'RB400';
    end if;

    create temporary table if not exists _chapter_map (old_id uuid primary key, new_id uuid not null) on commit drop;
    create temporary table if not exists _column_map (old_id uuid primary key, new_id uuid not null) on commit drop;

    for b in select * from budgets where year = p_source and (p_codes is null or code = any (p_codes))
             order by position, created_at, code loop
        insert into budgets (year, code, name) values (p_year, b.code, b.name) returning id into v_new_budget;
        if not coalesce(p_structure, true) then continue; end if;

        delete from _chapter_map where true;
        delete from _column_map where true;
        insert into _chapter_map (old_id, new_id) select id, gen_random_uuid() from chapters where budget_id = b.id;
        insert into chapters (id, budget_id, parent_id, kind, position, name, amount_order)
            select m.new_id, v_new_budget, null, c.kind, c.position, c.name, c.amount_order
            from chapters c join _chapter_map m on m.old_id = c.id where c.budget_id = b.id;
        update chapters n set parent_id = mp.new_id
            from chapters c
            join _chapter_map m on m.old_id = c.id
            join _chapter_map mp on mp.old_id = c.parent_id
            where c.budget_id = b.id and n.id = m.new_id;
        insert into _column_map (old_id, new_id)
            select cc.id, gen_random_uuid() from chapter_columns cc where cc.budget_id = b.id;
        insert into chapter_columns (id, chapter_id, budget_id, name, type, position, width)
            select cm.new_id, chm.new_id, v_new_budget, cc.name, cc.type, cc.position, cc.width
            from chapter_columns cc
            join _column_map cm on cm.old_id = cc.id
            join _chapter_map chm on chm.old_id = cc.chapter_id
            where cc.budget_id = b.id;
        insert into items (budget_id, chapter_id, position, name, allocated, spent, note, extra)
            select v_new_budget, m.new_id, i.position, i.name,
                   case when p_reset_allocated then 0 else i.allocated end, 0, i.note,
                   (select coalesce(jsonb_object_agg(cm.new_id::text, e.value), '{}'::jsonb)
                    from jsonb_each(i.extra) e join _column_map cm on cm.old_id::text = e.key)
            from items i join _chapter_map m on m.old_id = i.chapter_id where i.budget_id = b.id;
        -- podrobná práva rolí; skryté volitelné sloupce dostanou nová id
        insert into role_chapter_rights (role_id, chapter_id, budget_id, can_allocated, can_extra, can_note,
                                         can_structure, can_columns, hidden, spending, can_finalize)
            select x.role_id, m.new_id, v_new_budget, x.can_allocated, x.can_extra, x.can_note,
                   x.can_structure, x.can_columns,
                   coalesce((select array_agg(coalesce(cm.new_id::text, h) order by h)
                             from unnest(x.hidden) h left join _column_map cm on cm.old_id::text = h
                             where cm.new_id is not null or h in ('allocated', 'spent', 'remaining', 'note')), '{}'),
                   x.spending, x.can_finalize
            from role_chapter_rights x join _chapter_map m on m.old_id = x.chapter_id
            where x.budget_id = b.id;
    end loop;
    perform set_config('rozpocet.copying_year', '', true);
end $$;

create or replace function public.duplicate_budget(p_budget uuid, p_year int, p_code text, p_name text, p_amounts text default 'allocated')
returns uuid
language plpgsql security definer set search_path = public as $$
declare
    v_src budgets%rowtype;
    v_new uuid;
    v_code text := upper(btrim(coalesce(p_code, '')));
    v_ids uuid[];
begin
    if not (is_admin() or budget_access(p_budget) = 'manage') then
        raise exception 'Rozpočet může zkopírovat jen administrátor nebo správce rozpočtu.' using errcode = '42501';
    end if;
    if p_amounts is null or p_amounts not in ('all', 'allocated', 'none') then
        raise exception 'Neplatná volba částek.' using errcode = 'RB400';
    end if;
    select * into v_src from budgets where id = p_budget;
    if not found then raise exception 'Rozpočet mezitím smazal jiný uživatel.' using errcode = 'RB409'; end if;
    if not exists (select 1 from years where year = p_year) then
        raise exception 'Cílový rok neexistuje.' using errcode = 'RB400';
    end if;
    if v_code = '' then
        -- kód nezadán (aplikace ho už neukazuje): do jiného roku, kde rozpočet ještě není, pokračuje
        -- stejný rozpočet (stejný kód = stejná práva, skryté sloupce i pořadí), jinak vznikne nový kód
        if p_year <> v_src.year and not exists (select 1 from budgets where year = p_year and code = v_src.code) then
            v_code := v_src.code;
        else
            v_code := new_budget_code();
        end if;
    elsif v_code !~ '^[A-Z0-9_]{1,20}$' then
        raise exception 'Kód rozpočtu smí obsahovat jen písmena A–Z, číslice a podtržítko (max. 20 znaků).' using errcode = 'RB400';
    end if;
    if exists (select 1 from budgets where year = p_year and code = v_code) then
        raise exception 'Rozpočet % už v roce % existuje.', v_code, p_year using errcode = 'RB400';
    end if;

    insert into budgets (year, code, name)
        values (p_year, v_code, coalesce(nullif(btrim(coalesce(p_name, '')), ''), v_src.name))
        returning id into v_new;

    -- kopie pod novým kódem dostane stejné přístupy rolí jako zdroj (dřív ji viděl jen administrátor)
    if v_code <> v_src.code then
        insert into role_permissions (role_id, budget_code, access)
            select role_id, v_code, access from role_permissions where budget_code = v_src.code
            on conflict do nothing;
    end if;

    create temporary table if not exists _dup_chapter_map (old_id uuid primary key, new_id uuid not null) on commit drop;
    create temporary table if not exists _dup_column_map (old_id uuid primary key, new_id uuid not null) on commit drop;
    create temporary table if not exists _dup_item_map (old_id uuid primary key, new_id uuid not null) on commit drop;
    delete from _dup_chapter_map where true;
    delete from _dup_column_map where true;
    delete from _dup_item_map where true;

    insert into _dup_chapter_map (old_id, new_id) select id, gen_random_uuid() from chapters where budget_id = p_budget;
    insert into chapters (id, budget_id, parent_id, kind, position, name, amount_order)
        select m.new_id, v_new, null, c.kind, c.position, c.name, c.amount_order
        from chapters c join _dup_chapter_map m on m.old_id = c.id where c.budget_id = p_budget;
    update chapters n set parent_id = mp.new_id
        from chapters c
        join _dup_chapter_map m on m.old_id = c.id
        join _dup_chapter_map mp on mp.old_id = c.parent_id
        where c.budget_id = p_budget and n.id = m.new_id;
    insert into _dup_column_map (old_id, new_id)
        select cc.id, gen_random_uuid() from chapter_columns cc where cc.budget_id = p_budget;
    insert into chapter_columns (id, chapter_id, budget_id, name, type, position, width)
        select cm.new_id, chm.new_id, v_new, cc.name, cc.type, cc.position, cc.width
        from chapter_columns cc
        join _dup_column_map cm on cm.old_id = cc.id
        join _dup_chapter_map chm on chm.old_id = cc.chapter_id
        where cc.budget_id = p_budget;
    insert into _dup_item_map (old_id, new_id) select id, gen_random_uuid() from items where budget_id = p_budget;
    insert into items (id, budget_id, chapter_id, position, name, allocated, spent, note, extra)
        select im.new_id, v_new, m.new_id, i.position, i.name,
               case when p_amounts = 'none' then 0 else i.allocated end,
               case when p_amounts = 'all' then i.spent else 0 end,
               i.note,
               (select coalesce(jsonb_object_agg(cm.new_id::text, e.value), '{}'::jsonb)
                from jsonb_each(i.extra) e join _dup_column_map cm on cm.old_id::text = e.key)
        from items i
        join _dup_chapter_map m on m.old_id = i.chapter_id
        join _dup_item_map im on im.old_id = i.id
        where i.budget_id = p_budget;
    if p_amounts = 'all' then
        perform _copy_item_spending(p_budget, v_new,
            (select array_agg(old_id order by old_id) from _dup_item_map),
            (select array_agg(new_id order by old_id) from _dup_item_map));
    end if;

    -- podrobná práva rolí (jako create_year); skryté volitelné sloupce dostanou nová id
    insert into role_chapter_rights (role_id, chapter_id, budget_id, can_allocated, can_extra, can_note,
                                     can_structure, can_columns, hidden, spending, can_finalize)
        select x.role_id, m.new_id, v_new, x.can_allocated, x.can_extra, x.can_note,
               x.can_structure, x.can_columns,
               coalesce((select array_agg(coalesce(cm.new_id::text, h) order by h)
                         from unnest(x.hidden) h left join _dup_column_map cm on cm.old_id::text = h
                         where cm.new_id is not null or h in ('allocated', 'spent', 'remaining', 'note')), '{}'),
               x.spending, x.can_finalize
        from role_chapter_rights x join _dup_chapter_map m on m.old_id = x.chapter_id
        where x.budget_id = p_budget;

    -- ve stejném roce hned za zdroj (jinak pořadí určí trigger budgets_position)
    if p_year = v_src.year then
        select array_agg(id order by position, created_at, code) into v_ids from budgets where year = p_year and id <> v_new;
        perform move_budget(v_new, array_position(v_ids, p_budget));
    end if;
    return v_new;
end $$;
