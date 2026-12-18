#!/usr/bin/env bash
# Lokální test SQL schématu: založí čistou databázi, napodobí Supabase, spustí migraci a testy.
# Použití: PGHOST=... PGPORT=... PGUSER=postgres supabase/tests/run.sh
set -euo pipefail
cd "$(dirname "$0")"
DB=rozpocet_test
psql -q -v ON_ERROR_STOP=1 -d postgres -c "drop database if exists $DB" -c "create database $DB"
psql -q -v ON_ERROR_STOP=1 -d $DB -f 00_supabase_stub.sql
for m in ../migrations/*.sql; do psql -q -v ON_ERROR_STOP=1 -d $DB -f "$m"; done
for t in [1-9][0-9]_*.sql; do psql -q -v ON_ERROR_STOP=1 -d $DB -o /dev/null -f "$t"; done

# kontrola oprávnění (stejná sada běží i na testovací databázi, workflow kontrola-prav.yml)
psql -q -v ON_ERROR_STOP=1 -d $DB -f kontrola-prav.sql
echo "SQL testy: OK"
