#!/usr/bin/env bash
# Spustí na databázi nové migrace ze supabase/migrations/ (ty, které tam ještě neproběhly).
#
# Použití: DB_URL=postgresql://... supabase/migrate.sh
#
# - Provedené migrace se evidují v tabulce migrace.provedene (samostatné schéma, aplikace ho nevidí).
# - Každá migrace běží v jedné transakci i se zápisem do evidence: buď proběhne celá, nebo vůbec.
#   Při chybě skript skončí s chybou a další migrace už nespouští.
# - První spuštění na databázi, kde už aplikace je (existuje public.budgets) a evidence ještě není,
#   zapíše migrace do čísla BASELINE jako provedené bez spuštění (ty běžely ručně v SQL Editoru).
#   Na úplně prázdné databázi se spustí všechny migrace od 001.
set -euo pipefail

BASELINE="${BASELINE:-029}"
: "${DB_URL:?Chybí proměnná DB_URL (připojovací řetězec k databázi).}"
cd "${MIGRATIONS_DIR:-$(dirname "$0")/migrations}"

psql_q() { psql "$DB_URL" -X -q -v ON_ERROR_STOP=1 "$@"; }

had_table=$(psql_q -tA -c "select to_regclass('migrace.provedene') is not null")
had_app=$(psql_q -tA -c "select to_regclass('public.budgets') is not null")

psql_q <<'SQL'
create schema if not exists migrace;
create table if not exists migrace.provedene (
    soubor    text primary key,
    provedeno timestamptz not null default now(),
    jak       text not null default 'automaticky'
);
revoke all on schema migrace from public;
SQL

if [ "$had_table" = "f" ] && [ "$had_app" = "t" ]; then
    echo "První spuštění na existující databázi: migrace do $BASELINE se zapíšou jako již provedené (ručně)."
    for f in *.sql; do
        [[ "${f%%_*}" > "$BASELINE" ]] && continue
        psql_q -c "insert into migrace.provedene (soubor, jak) values ('$f', 'ručně (před automatizací)') on conflict do nothing"
    done
fi

applied=$(psql_q -tA -c "select soubor from migrace.provedene")
count=0
for f in *.sql; do
    if grep -qxF "$f" <<<"$applied"; then continue; fi
    echo "▶ Spouštím $f"
    if ! psql_q --single-transaction -f "$f" -c "insert into migrace.provedene (soubor) values ('$f')"; then
        echo "::error::Migrace $f selhala, nic z ní se neuložilo. Další migrace se nespustily."
        exit 1
    fi
    count=$((count + 1))
done
echo "Hotovo: spuštěno nových migrací: $count."
