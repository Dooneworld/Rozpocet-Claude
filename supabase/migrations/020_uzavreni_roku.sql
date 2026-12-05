-- 020: uzavření roku (zámek) a oprávnění role „Správa roků“.
--
-- Uzavřený rok (years.locked_at není null) je pro všechny jen ke čtení: jeho rozpočty, kapitoly,
-- položky, sloupce ani čerpání nelze měnit, přidávat ani mazat – a to ani administrátorem.
-- Hlídají to triggery přímo v databázi, nezávisle na aplikaci. Uzavřený rok nelze ani přejmenovat
-- či smazat; nejdřív se musí odemknout. Přístupy (kdo co vidí) zůstávají beze změny.
--
-- Přejmenování, smazání, uzavření a odemčení roku smí administrátor a role s novým právem
-- roles.can_manage_years (nastavuje se v Administraci → Role).
--
-- Výjimka: zápisy bez přihlášení (SQL Editor, obnova zálohy) zámek nehlídá – stejně jako podrobná práva.

alter table public.roles add column if not exists can_manage_years boolean not null default false;
alter table public.years add column if not exists locked_at timestamptz;
alter table public.years add column if not exists locked_by uuid;

-- ----------------------------------------------------------------- kdo smí spravovat roky

create function public.can_manage_years() returns boolean
language sql stable security definer set search_path = public as $$
    select public.is_admin() or exists (
        select 1 from public.user_roles ur join public.roles r on r.id = ur.role_id
        where ur.user_id = auth.uid() and r.can_manage_years
    )
$$;

-- ----------------------------------------------------------------- zámek roku v databázi

create function public._year_locked(p_year int) returns boolean
language sql stable security definer set search_path = public as $$
    select exists (select 1 from public.years where year = p_year and locked_at is not null)
$$;

create function public._budget_locked(p_budget uuid) returns boolean
language sql stable security definer set search_path = public as $$
    select exists (
        select 1 from public.budgets b join public.years y on y.year = b.year
        where b.id = p_budget and y.locked_at is not null
    )
$$;

create function public._deny_locked() returns void
language plpgsql as $$
begin
    raise exception 'Rok je uzavřený – rozpočet je jen pro čtení.' using errcode = 'RB400';
end $$;

-- rozpočty: přidání, změna (i přesun do jiného roku), smazání
create function public.tg_budget_year_lock() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    if auth.uid() is null then return case when tg_op = 'DELETE' then old else new end; end if;
    if tg_op in ('UPDATE', 'DELETE') and public._year_locked(old.year) then perform public._deny_locked(); end if;
    if tg_op in ('INSERT', 'UPDATE') and public._year_locked(new.year) then perform public._deny_locked(); end if;
    return case when tg_op = 'DELETE' then old else new end;
end $$;

create trigger budgets_year_lock before insert or update or delete on public.budgets
    for each row execute function public.tg_budget_year_lock();

-- kapitoly, položky, sloupce, čerpání po zdrojích (všechny mají budget_id)
create function public.tg_budget_data_lock() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    if auth.uid() is null then return case when tg_op = 'DELETE' then old else new end; end if;
    if tg_op in ('UPDATE', 'DELETE') and public._budget_locked(old.budget_id) then perform public._deny_locked(); end if;
    if tg_op in ('INSERT', 'UPDATE') and public._budget_locked(new.budget_id) then perform public._deny_locked(); end if;
    return case when tg_op = 'DELETE' then old else new end;
end $$;

-- název začíná „a_“, aby trigger běžel před ostatními (BEFORE triggery běží podle abecedy)
create trigger a_chapters_year_lock before insert or update or delete on public.chapters
    for each row execute function public.tg_budget_data_lock();
create trigger a_items_year_lock before insert or update or delete on public.items
    for each row execute function public.tg_budget_data_lock();
create trigger a_chapter_columns_year_lock before insert or update or delete on public.chapter_columns
    for each row execute function public.tg_budget_data_lock();
create trigger a_item_spending_year_lock before insert or update or delete on public.item_spending
    for each row execute function public.tg_budget_data_lock();

-- uzavřený rok nelze smazat ani změnit jeho letopočet
create function public.tg_year_lock() returns trigger
language plpgsql security definer set search_path = public as $$
begin
    if auth.uid() is null then return case when tg_op = 'DELETE' then old else new end; end if;
    if old.locked_at is not null and (tg_op = 'DELETE' or new.year <> old.year) then
        raise exception 'Rok % je uzavřený. Nejdřív ho odemkněte.', old.year using errcode = 'RB400';
    end if;
    return case when tg_op = 'DELETE' then old else new end;
end $$;

create trigger years_lock before update or delete on public.years
    for each row execute function public.tg_year_lock();

-- ----------------------------------------------------------------- operace s rokem

-- Uzavření / odemčení roku.
create function public.set_year_locked(p_year int, p_locked boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
    if not public.can_manage_years() then
        raise exception 'Uzavřít nebo odemknout rok smí jen role s oprávněním Správa roků.' using errcode = '42501';
    end if;
    if not exists (select 1 from years where year = p_year) then
        raise exception 'Rok % neexistuje.', p_year using errcode = 'RB400';
    end if;
    if coalesce(p_locked, false) then
        update years set locked_at = coalesce(locked_at, now()), locked_by = coalesce(locked_by, auth.uid()) where year = p_year;
    else
        update years set locked_at = null, locked_by = null where year = p_year;
    end if;
end $$;

-- Přejmenování roku (jako v 019, ale smí ho i role se Správou roků; uzavřený rok ne).
create or replace function public.rename_year(p_old int, p_new int)
returns void
language plpgsql security definer set search_path = public as $$
begin
    if not public.can_manage_years() then
        raise exception 'Rok může přejmenovat jen role s oprávněním Správa roků.' using errcode = '42501';
    end if;
    if p_new is null or p_new < 1900 or p_new > 2999 then
        raise exception 'Neplatný rok.' using errcode = 'RB400';
    end if;
    if not exists (select 1 from years where year = p_old) then
        raise exception 'Rok % neexistuje.', p_old using errcode = 'RB400';
    end if;
    if public._year_locked(p_old) then
        raise exception 'Rok % je uzavřený. Nejdřív ho odemkněte.', p_old using errcode = 'RB400';
    end if;
    if p_new = p_old then return; end if;
    if exists (select 1 from years where year = p_new) then
        raise exception 'Rok % už existuje.', p_new using errcode = 'RB400';
    end if;
    insert into years (year, created_at) select p_new, created_at from years where year = p_old;
    update budgets set year = p_new where year = p_old;
    delete from years where year = p_old;
end $$;

-- Smazání roku i se všemi rozpočty (kaskádou). Dřív přímým DELETE (jen admin), teď funkcí,
-- aby ho smazala i role se Správou roků bez ohledu na svá práva k jednotlivým rozpočtům.
create function public.delete_year(p_year int) returns void
language plpgsql security definer set search_path = public as $$
begin
    if not public.can_manage_years() then
        raise exception 'Rok může smazat jen role s oprávněním Správa roků.' using errcode = '42501';
    end if;
    if not exists (select 1 from years where year = p_year) then
        raise exception 'Rok % neexistuje.', p_year using errcode = 'RB400';
    end if;
    if public._year_locked(p_year) then
        raise exception 'Rok % je uzavřený. Nejdřív ho odemkněte.', p_year using errcode = 'RB400';
    end if;
    perform set_config('rozpocet.system', 'on', true); -- podrobná práva k položkám se při kaskádě nehlídají
    delete from years where year = p_year;
    perform set_config('rozpocet.system', '', true);
end $$;

revoke all on function
    public.can_manage_years(), public.set_year_locked(int, boolean), public.rename_year(int, int), public.delete_year(int),
    public._year_locked(int), public._budget_locked(uuid), public._deny_locked()
from public, anon;
grant execute on function
    public.can_manage_years(), public.set_year_locked(int, boolean), public.rename_year(int, int), public.delete_year(int),
    public._year_locked(int), public._budget_locked(uuid), public._deny_locked()
to authenticated;
