#!/usr/bin/env bash
# Zkopíruje data z ostré databáze do testovací (jen jedním směrem: ostrá → test).
#
# Použití: SRC_URL=postgresql://…ostrá… DST_URL=postgresql://…test… supabase/kopie-do-testu.sh
#
# - Z ostré databáze se jen ČTE (pg_dump). Zapisuje se výhradně do DST_URL.
# - Struktura (tabulky, funkce, práva) se nekopíruje, tu v testu tvoří migrace. Test musí mít
#   proběhlé aspoň všechny migrace, které má ostrá (test smí být napřed), jinak skript nic nezmění.
# - V testu se nahradí všechna data aplikace i účty (auth.users, auth.identities): po kopii se do testu
#   přihlašuje stejným e-mailem a heslem jako do ostré aplikace.
# - Nekopíruje se nastavení odesílání (notify_config: klíče a adresa funkce testu), fronta upozornění ani
#   push odběry. Upozornění se v testu všem vypnou (app_users.notify = {}), aby test nikomu neposílal
#   e-maily ani push; kdo je chce v testu zkoušet, zapne si je v testu znovu.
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

skip=(notify_config notify_outbox notify_events notify_cursor push_subscriptions)
excl=()
for t in "${skip[@]}"; do excl+=(--exclude-table="public.$t"); done

echo "▶ Čtu data z ostré databáze"
pg_dump "$SRC_URL" --data-only --column-inserts --no-owner --no-privileges --schema=public "${excl[@]}" > "$work/public.sql"
pg_dump "$SRC_URL" --data-only --column-inserts --no-owner --no-privileges \
    --table=auth.users --table=auth.identities > "$work/auth.sql"
test -s "$work/public.sql"
# pg_dump 17 přidává nastavení, které starší server nezná (verze ostré a testovací se mohou lišit)
sed -i '/^SET transaction_timeout/d' "$work/public.sql" "$work/auth.sql"

cat > "$work/pred.sql" <<SQL
-- 1) vyprázdnit data aplikace v testu (kromě nastavení odesílání testu)
do \$\$
declare v text;
begin
    select string_agg(format('public.%I', tablename), ', ') into v
    from pg_tables where schemaname = 'public' and tablename not in ('notify_config');
    if v is not null then execute 'truncate table ' || v || ' restart identity cascade'; end if;
end \$\$;
-- 2) smazat účty testu (navazující tabulky auth se smažou kaskádou)
delete from auth.users where true;
-- 3) nahrát data bez spouštění triggerů (historie změn, upozornění, kontrola cizích klíčů)
set session_replication_role = replica;
SQL

cat > "$work/po.sql" <<SQL
set session_replication_role = origin;
-- upozornění v testu všem vypnout, ať test neposílá e-maily ani push ostrým uživatelům
update public.app_users set notify = '{}'::jsonb where notify <> '{}'::jsonb;
SQL

echo "▶ Nahrávám data do testovací databáze"
psql_dst --single-transaction -o /dev/null \
    -f "$work/pred.sql" -f "$work/auth.sql" -f "$work/public.sql" -f "$work/po.sql"

echo "Hotovo: v testu jsou data z ostré databáze ($(psql_dst -tA -c "select count(*) from public.budgets") rozpočtů, $(psql_dst -tA -c "select count(*) from public.app_users") uživatelů)."
