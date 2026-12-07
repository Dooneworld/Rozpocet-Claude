#!/usr/bin/env bash
# Test automatického spouštění migrací (supabase/migrate.sh) na čistém PostgreSQL.
# Použití: PGHOST=... PGPORT=... PGUSER=postgres PGPASSWORD=... supabase/tests/migrate_test.sh
set -euo pipefail
cd "$(dirname "$0")"
MIGRATE="$PWD/../migrate.sh"
DB=rozpocet_migrace_test
export DB_URL="postgresql:///$DB"

fresh_db() {
    psql -q -v ON_ERROR_STOP=1 -d postgres -c "drop database if exists $DB" -c "create database $DB"
    psql -q -v ON_ERROR_STOP=1 -d $DB -f 00_supabase_stub.sql
}
count() { psql -tA -d $DB -c "select count(*) from migrace.provedene $1"; }
fail() { echo "CHYBA: $*"; exit 1; }
total=$(ls ../migrations/*.sql | wc -l)

# 1) Prázdná databáze: proběhnou všechny migrace, druhé spuštění nic nedělá.
fresh_db
"$MIGRATE" >/dev/null
[ "$(count "")" = "$total" ] || fail "na prázdné DB neproběhly všechny migrace"
"$MIGRATE" | grep -q "spuštěno nových migrací: 0" || fail "druhé spuštění znovu spouštělo migrace"

# 2) Existující databáze s ručně spuštěnými migracemi do 029: zapíšou se, spustí se jen novější.
fresh_db
for m in ../migrations/*.sql; do
    [[ "$(basename "$m")" > "030" ]] && break
    psql -q -v ON_ERROR_STOP=1 -d $DB -f "$m"
done
out=$("$MIGRATE")
grep -q "migrace do 029 se zapíšou jako již provedené" <<<"$out" || fail "chybí převzetí ručních migrací"
[ "$(count "where jak like 'ručně%'")" = "29" ] || fail "ručně provedených migrací nemá být jiný počet než 29"
[ "$(count "where jak = 'automaticky'")" = "$((total - 29))" ] || fail "neproběhly migrace od 030"

# 3) Chybná migrace: nic z ní nezůstane, další se nespustí, workflow selže.
tmp=$(mktemp -d)
cp ../migrations/*.sql "$tmp/"
printf "create table public.test_x (id int);\nselect 1/0;\n" > "$tmp/998_chybna.sql"
printf "create table public.test_y (id int);\n" > "$tmp/999_dalsi.sql"
if MIGRATIONS_DIR="$tmp" "$MIGRATE" >/dev/null 2>&1; then fail "chybná migrace neskončila chybou"; fi
[ "$(psql -tA -d $DB -c "select to_regclass('public.test_x') is null and to_regclass('public.test_y') is null")" = "t" ] \
    || fail "po chybné migraci zůstaly změny nebo proběhla další migrace"
[ "$(count "where soubor like '99%'")" = "0" ] || fail "chybná migrace se zapsala jako provedená"
rm -rf "$tmp"

psql -q -d postgres -c "drop database $DB"
echo "Test migrací: OK"
