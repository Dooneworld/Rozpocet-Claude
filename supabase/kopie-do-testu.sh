#!/usr/bin/env bash
# Zkopíruje data z ostré databáze do testovací (jen jedním směrem: ostrá → test).
#
# Použití: SRC_URL=postgresql://…ostrá… DST_URL=postgresql://…test… supabase/kopie-do-testu.sh
#
# - Z ostré databáze se jen ČTE (pg_dump). Zapisuje se výhradně do DST_URL.
# - Struktura (tabulky, funkce, práva) se nekopíruje, tu v testu tvoří migrace. Test musí mít
#   proběhlé aspoň všechny migrace, které má ostrá (test smí být napřed), jinak skript nic nezmění.
# - V testu se nahradí data aplikace (roky, rozpočty, kapitoly, položky, role a jejich práva, historie,
#   nastavení aplikace). ÚČTY SE NEKOPÍRUJÍ: uživatelé testu (auth.users, app_users) zůstanou, i jejich
#   role (přiřadí se znovu podle názvu role; když role v ostré neexistuje, uživatel ji ztratí). Osobní
#   přístupy k rozpočtům (user_budget_access) se v testu vymažou, protože patří k rozpočtům testu.
# - Nekopíruje se nastavení odesílání (notify_config), fronta upozornění ani push odběry. Test posílá jen
#   zkušební upozornění (notify_config.only_test, migrace 050).
# - Vše proběhne v jedné transakci: při chybě zůstane test beze změny.
set -euo pipefail

: "${SRC_URL:?Chybí SRC_URL (ostrá databáze).}"
: "${DST_URL:?Chybí DST_URL (testovací databáze).}"
if [ "$SRC_URL" = "$DST_URL" ]; then
    echo "::error::Zdrojová a cílová databáze jsou stejné, kopie se nespustí."
    exit 1
fi

psql_src() { psql "$SRC_URL" -X -q -v ON_ERROR_STOP=1 "$@"; }
psql_dst() { psql "$DST_URL" -X -q -v ON_ERROR_STOP=1 "$@"; }

# Ochrana proti záměně: zdroj a cíl nesmí být tatáž databáze (server + databáze).
src_id=$(psql_src -tA -c "select concat_ws('|', inet_server_addr(), inet_server_port(), current_database())")
dst_id=$(psql_dst -tA -c "select concat_ws('|', inet_server_addr(), inet_server_port(), current_database())")
if [ "$src_id" = "$dst_id" ]; then
    echo "::error::Zdroj a cíl vypadají jako tatáž databáze, kopie se nespustí."
    exit 1
fi

# Test musí mít všechny migrace, které má ostrá.
src_m=$(psql_src -tA -c "select soubor from migrace.provedene order by 1")
dst_m=$(psql_dst -tA -c "select soubor from migrace.provedene order by 1")
missing=$(comm -23 <(echo "$src_m") <(echo "$dst_m") || true)
if [ -n "$missing" ]; then
    echo "::error::Testovací databázi chybí migrace, které má ostrá: $(echo $missing). Nejdřív je spusťte na testu."
    exit 1
fi

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# tabulky, které zůstanou v testu (účty, upozornění a měření limitů)
skip=(notify_config notify_outbox notify_events notify_cursor push_subscriptions app_users user_roles user_budget_access limits_measurements limits_alerts)
excl=()
for t in "${skip[@]}"; do excl+=(--exclude-table="public.$t"); done

echo "▶ Čtu data z ostré databáze"
pg_dump "$SRC_URL" --data-only --column-inserts --no-owner --no-privileges --schema=public "${excl[@]}" > "$work/public.sql"
test -s "$work/public.sql"
# pg_dump 17 přidává nastavení, které starší server nezná (verze ostré a testovací se mohou lišit)
sed -i '/^SET transaction_timeout/d' "$work/public.sql"

# vyprazdňuje se vše kromě účtů a upozornění (role uživatelů a osobní přístupy se vyprázdní taky)
keep=(notify_config notify_outbox notify_events notify_cursor push_subscriptions app_users limits_measurements limits_alerts)
keep_sql=$(printf "'%s'," "${keep[@]}"); keep_sql="${keep_sql%,}"

cat > "$work/pred.sql" <<SQL
-- 1) role uživatelů testu si zapamatovat podle názvu role (role se nahradí rolemi z ostré)
create temporary table _test_user_roles on commit drop as
    select ur.user_id, lower(btrim(r.name)) as role_name, r.is_admin
    from public.user_roles ur join public.roles r on r.id = ur.role_id;
-- 2) vyprázdnit data aplikace v testu (kromě účtů a upozornění); bez kaskády na zachované tabulky
set session_replication_role = replica;
do \$\$
declare v text;
begin
    select string_agg(format('public.%I', tablename), ', ') into v
    from pg_tables where schemaname = 'public' and tablename not in ($keep_sql);
    if v is not null then execute 'truncate table ' || v; end if;
end \$\$;
SQL

cat > "$work/po.sql" <<SQL
-- role uživatelů testu zpět podle názvu; kdo byl v testu administrátor, zůstane administrátorem
insert into public.user_roles (user_id, role_id)
select distinct t.user_id, r.id
from _test_user_roles t
join public.app_users u on u.user_id = t.user_id
join public.roles r on lower(btrim(r.name)) = t.role_name
   or (t.is_admin and r.is_admin)
on conflict do nothing;
set session_replication_role = origin;
-- test posílá jen zkušební upozornění
update public.notify_config set only_test = true where id;
SQL

echo "▶ Nahrávám data do testovací databáze"
psql_dst --single-transaction -o /dev/null \
    -f "$work/pred.sql" -f "$work/public.sql" -f "$work/po.sql"

echo "Hotovo: v testu jsou data z ostré databáze ($(psql_dst -tA -c "select count(*) from public.budgets") rozpočtů; účty testu zachovány: $(psql_dst -tA -c "select count(*) from public.app_users"))."
