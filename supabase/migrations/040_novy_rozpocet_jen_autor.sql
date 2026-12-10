-- =============================================================================
-- Rozpočet ČSMP – migrace 040: nový rozpočet vidí jen ten, kdo ho založil
--
-- Spouští se automaticky po sloučení do main (workflow Migrace databáze).
--
-- Uživatel (2026-12-09): „Po vytvoření nového rozpočtu ho uvidí pouze ten, kdo ho přidal.
-- Ostatním je třeba přístup přidat.“
--
-- * Práva „Všechny rozpočty“ (role_permissions.budget_code = '*') by nový rozpočet zpřístupnila
--   všem rolím, proto se rozepíšou na jednotlivé dnešní rozpočty (každá role si zachová přesně
--   ten přístup, který dnes má) a '*' se už nepoužívá. Sloupec „Všechny“ v Administraci → Oprávnění
--   zůstává jen jako hromadné nastavení všech dnešních rozpočtů.
-- * user_budget_access – osobní přístup jednoho uživatele k rozpočtu (podle kódu, platí ve všech
--   letech jako práva rolí). Kdo založí rozpočet (a není administrátor), dostane k němu osobně
--   právo „správce rozpočtu“. Dřív ho dostaly všechny jeho role s právem správce, takže nový
--   rozpočet viděli i ostatní uživatelé těch rolí.
-- * Kopie rozpočtu pod novým kódem (Duplikovat) je také nový rozpočet: přístupy rolí se už
--   nekopírují, vidí ji zakladatel a administrátor. Podrobná práva v kapitolách se kopírují dál
--   (uplatní se, až administrátor roli přístup přidá). Kopie do jiného roku se stejným kódem
--   a kopie celého roku dál pokračují se stejnými právy.
-- * Osobní přístupy vidí a mění administrátor (Administrace → Oprávnění, řádky uživatelů).
-- =============================================================================

-- ----------------------------------------------------------------- '*' → jednotlivé rozpočty

insert into public.role_permissions (role_id, budget_code, access)
    select rp.role_id, c.code, rp.access
    from public.role_permissions rp
    cross join (select distinct code from public.budgets) c
    where rp.budget_code = '*'
on conflict (role_id, budget_code) do update
    set access = case when (case excluded.access when 'manage' then 3 when 'edit' then 2 else 1 end)
                         > (case role_permissions.access when 'manage' then 3 when 'edit' then 2 else 1 end)
                      then excluded.access else role_permissions.access end;
delete from public.role_permissions where budget_code = '*';

alter table public.role_permissions drop constraint if exists role_permissions_budget_code_check;
alter table public.role_permissions add constraint role_permissions_budget_code_check
    check (budget_code ~ '^[A-Z0-9_]{1,20}$');

-- ----------------------------------------------------------------- osobní přístupy

create table if not exists public.user_budget_access (
    user_id     uuid not null references public.app_users (user_id) on delete cascade,
    budget_code text not null check (budget_code ~ '^[A-Z0-9_]{1,20}$'),
    access      text not null check (access in ('read', 'edit', 'manage')),
    created_at  timestamptz not null default now(),
    primary key (user_id, budget_code)
);
create index if not exists user_budget_access_code_idx on public.user_budget_access (budget_code);
alter table public.user_budget_access enable row level security;
grant select, insert, update, delete on public.user_budget_access to authenticated;
revoke all on public.user_budget_access from anon;

drop policy if exists user_budget_access_select on public.user_budget_access;
create policy user_budget_access_select on public.user_budget_access for select to authenticated
    using (user_id = auth.uid() or public.is_admin());
drop policy if exists user_budget_access_write on public.user_budget_access;
create policy user_budget_access_write on public.user_budget_access for all to authenticated
    using (public.is_admin()) with check (public.is_admin());

-- ----------------------------------------------------------------- výpočet práv

-- 'admin' | 'manage' | 'edit' | 'read' | null; role i osobní přístup, platí nejvyšší
create or replace function public.budget_access(p_budget uuid) returns text
language sql stable security definer set search_path = public as $$
    select case
        when auth.uid() is null then null
        when public.is_blocked() then null
        when public.is_admin() then 'admin'
        else (
            select case max(case a.access when 'manage' then 3 when 'edit' then 2 when 'read' then 1 end)
                       when 3 then 'manage' when 2 then 'edit' when 1 then 'read' end
            from (
                select rp.access
                from public.budgets b
                join public.role_permissions rp on rp.budget_code = b.code
                join public.user_roles ur on ur.role_id = rp.role_id and ur.user_id = auth.uid()
                where b.id = p_budget
                union all
                select ua.access
                from public.budgets b
                join public.user_budget_access ua on ua.budget_code = b.code and ua.user_id = auth.uid()
                where b.id = p_budget
            ) a
        )
    end
$$;

create or replace function public.is_budget_manager() returns boolean
language sql stable security definer set search_path = public as $$
    select not public.is_blocked() and (
        exists (
            select 1 from public.role_permissions rp
            join public.user_roles ur on ur.role_id = rp.role_id and ur.user_id = auth.uid()
            where rp.access = 'manage'
        )
        or exists (select 1 from public.user_budget_access where user_id = auth.uid() and access = 'manage')
    )
$$;

-- nový kód nesmí kolidovat ani s osobními přístupy (po smazaném rozpočtu)
create or replace function public.new_budget_code() returns text
language plpgsql volatile security definer set search_path = public as $$
declare
    v text;
begin
    loop
        v := 'R' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 10));
        exit when not exists (select 1 from budgets where code = v)
              and not exists (select 1 from role_permissions where budget_code = v)
              and not exists (select 1 from user_budget_access where budget_code = v);
    end loop;
    return v;
end $$;

-- nový rozpočet od správce: osobní právo správce jen pro zakladatele (dřív všechny jeho role s manage)
create or replace function public.tg_budget_manager_grant() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    if auth.uid() is null or public.is_admin() or current_setting('rozpocet.copying_year', true) = '1' then
        return new;
    end if;
    -- kód, který už patří rozpočtu z jiného roku, smí správce použít jen u rozpočtu, který už spravuje
    -- (kopie do dalšího roku); jinak by si přes kód přidělil práva k cizímu rozpočtu
    if exists (select 1 from budgets where code = new.code)
       or exists (select 1 from role_permissions where budget_code = new.code)
       or exists (select 1 from user_budget_access where budget_code = new.code) then
        if not exists (select 1 from role_permissions rp
                       join user_roles ur on ur.role_id = rp.role_id and ur.user_id = auth.uid()
                       where rp.access = 'manage' and rp.budget_code = new.code)
           and not exists (select 1 from user_budget_access
                           where user_id = auth.uid() and budget_code = new.code and access = 'manage') then
            raise exception 'Tento rozpočet nespravujete.' using errcode = '42501';
        end if;
        return new;
    end if;
    insert into user_budget_access (user_id, budget_code, access)
        values (auth.uid(), new.code, 'manage')
    on conflict (user_id, budget_code) do update set access = 'manage';
    return new;
end $$;

-- ----------------------------------------------------------------- podrobná práva v kapitolách

create or replace function public._chapter_rights(p_chapter uuid)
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
        join public.role_permissions rp on rp.budget_code = b.code
        join public.user_roles ur on ur.role_id = rp.role_id and ur.user_id = auth.uid()
        left join public.role_chapter_rights x on x.role_id = rp.role_id and x.chapter_id = v_root
        where b.id = v_budget
        union all
        -- osobní přístup (zakladatel rozpočtu, migrace 040): bez podrobných práv = výchozí podle úrovně
        select ua.access, null, null, null, null, null, '{}'::text[], null, null
        from public.budgets b
        join public.user_budget_access ua on ua.budget_code = b.code and ua.user_id = auth.uid()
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

-- ----------------------------------------------------------------- kopie rozpočtu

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

    -- kopie pod novým kódem je nový rozpočet: vidí ho jen ten, kdo ho založil (trigger budgets_manager_grant)
    -- a administrátor; ostatním přístup přidá administrátor (migrace 040)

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
