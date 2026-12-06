-- =============================================================================
-- Rozpočet ČSMP – migrace 029: podrobná práva v kapitolách platí i pro správce rozpočtu
--
-- Spusťte jednou v Supabase → SQL Editor (po 028_spravce_zaklada.sql).
-- Spustit ji lze opakovaně. Data se nemění.
--
-- Dosud správce rozpočtu (manage) smel v rozpočtu vše a podrobná práva (role_chapter_rights) se
-- na něj neuplatňovala. Nově se uplatňují stejně jako u práva úprav:
--   * bez nastavení (bez řádku) smí správce dál vše: částky, sloupce, poznámky, strukturu,
--     správu sloupců i čerpání po zdrojích, nic nemá skryté;
--   * s nastavením platí zaškrtnutá práva a skryté sloupce dané hlavní kapitoly;
--   * oproti právu úprav smí navíc příjmové kapitoly a hlavní kapitoly (zakládat; mazat, přesouvat
--     a přejmenovávat jen s právem ke struktuře dané kapitoly) a pořadí částek.
-- Administrátor smí vždy vše.
-- =============================================================================

create or replace function public._chapter_rights(p_chapter uuid)
returns table (chapter_id uuid, level text, allocated boolean, spent boolean, extra boolean,
               note boolean, structure boolean, columns boolean, hidden text[], spending text)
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
        return query select v_root, v_level, true, true, true, true, true, true, '{}'::text[], 'edit'::text;
        return;
    end if;
    return query
    with r0 as (
        select rp.access as acc, x.can_allocated as a, x.can_extra as e, x.can_note as n,
               x.can_structure as s, x.can_columns as k, coalesce(x.hidden, '{}'::text[]) as h, x.spending as sp0
        from public.budgets b
        join public.role_permissions rp on rp.budget_code in (b.code, '*')
        join public.user_roles ur on ur.role_id = rp.role_id and ur.user_id = auth.uid()
        left join public.role_chapter_rights x on x.role_id = rp.role_id and x.chapter_id = v_root
        where b.id = v_budget
    ), r as (
        -- m = role, která podle podrobných práv v této kapitole smí měnit (správce: i příjmy)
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
        end
    from r;
end $$;

-- Bez kontroly jen administrátor, zápis bez přihlášení, systémový zápis, kaskáda po smazání
-- rozpočtu (027) a kopie roku (028). Správce rozpočtu už prochází podrobnými právy.
create or replace function public._rights_bypass(p_budget uuid) returns boolean
language sql stable security definer set search_path = public as $$
    select auth.uid() is null or public._is_system()
        or coalesce(public.budget_access(p_budget) = 'admin', false)
        or not exists (select 1 from public.budgets where id = p_budget)
        or coalesce(current_setting('rozpocet.copying_year', true), '') = '1'
$$;

create or replace function public._is_budget_manager(p_budget uuid) returns boolean
language sql stable security definer set search_path = public as $$
    select coalesce(public.budget_access(p_budget) = 'manage', false)
$$;

-- Jako v migraci 009; hlavní kapitoly smí navíc správce rozpočtu (mazat, přesouvat a přejmenovat
-- jen s právem ke struktuře dané kapitoly).
create or replace function public.tg_chapter_rights() returns trigger
language plpgsql security definer set search_path = public as $$
declare
    v_budget uuid := case when tg_op = 'DELETE' then old.budget_id else new.budget_id end;
    v_manager boolean;
begin
    if public._rights_bypass(v_budget) then
        return case when tg_op = 'DELETE' then old else new end;
    end if;
    v_manager := public._is_budget_manager(v_budget);

    if tg_op = 'INSERT' then
        if new.parent_id is null then
            if v_manager then return new; end if;
            perform _deny('Hlavní kapitoly zakládá jen správce rozpočtu nebo administrátor (nemáte oprávnění).');
        end if;
        if not _can(new.parent_id, 'structure') then
            perform _deny('Nemáte oprávnění přidávat podkapitoly do této kapitoly.');
        end if;
        return new;
    end if;

    if tg_op = 'DELETE' then
        if old.parent_id is null then
            if not v_manager then
                perform _deny('Hlavní kapitoly maže jen správce rozpočtu nebo administrátor (nemáte oprávnění).');
            end if;
            if not _can(old.id, 'structure') then
                perform _deny('Nemáte oprávnění smazat tuto kapitolu.');
            end if;
            return old;
        end if;
        -- kaskáda po smazání nadřazené kapitoly
        if not exists (select 1 from chapters where id = old.parent_id) then return old; end if;
        if not _can(old.parent_id, 'structure') then
            perform _deny('Nemáte oprávnění mazat podkapitoly v této kapitole.');
        end if;
        return old;
    end if;

    -- UPDATE: hlídají se název, umístění a druh (verzi, autora a pořadí částek řeší jiné triggery)
    if new.name is not distinct from old.name and new.parent_id is not distinct from old.parent_id
       and new.position is not distinct from old.position and new.kind is not distinct from old.kind then
        return new;
    end if;
    if old.parent_id is null then
        if (new.parent_id is not null or new.kind <> old.kind or new.position <> old.position) and not v_manager then
            perform _deny('Hlavní kapitoly přesouvá jen správce rozpočtu nebo administrátor (nemáte oprávnění).');
        end if;
        if not _can(old.id, 'structure') then
            perform _deny('Nemáte oprávnění upravovat ani přesouvat tuto kapitolu.');
        end if;
        if new.parent_id is not null and not _can(new.parent_id, 'structure') then
            perform _deny('Nemáte oprávnění přesunout kapitolu do cílové kapitoly.');
        end if;
        return new;
    end if;
    if new.parent_id is null then
        if not v_manager then
            perform _deny('Z podkapitoly smí udělat hlavní kapitolu jen správce rozpočtu nebo administrátor (nemáte oprávnění).');
        end if;
        if not _can(old.id, 'structure') then
            perform _deny('Nemáte oprávnění upravovat ani přesouvat podkapitoly v této kapitole.');
        end if;
        return new;
    end if;
    if not _can(old.id, 'structure') then
        perform _deny('Nemáte oprávnění upravovat ani přesouvat podkapitoly v této kapitole.');
    end if;
    if new.parent_id is distinct from old.parent_id and not _can(new.parent_id, 'structure') then
        perform _deny('Nemáte oprávnění přesunout kapitolu do cílové kapitoly.');
    end if;
    return new;
end $$;

revoke execute on function public._is_budget_manager(uuid) from public, anon;
