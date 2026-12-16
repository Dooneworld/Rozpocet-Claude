#!/usr/bin/env bash
# Test kopie dat ostrá → test (supabase/kopie-do-testu.sh) na dvou čistých databázích.
# Použití: PGHOST=... PGPORT=... PGUSER=postgres PGPASSWORD=... supabase/tests/kopie_test.sh
set -euo pipefail
cd "$(dirname "$0")"
COPY="$PWD/../kopie-do-testu.sh"
fail() { echo "CHYBA: $*"; exit 1; }
q() { psql -X -tA -v ON_ERROR_STOP=1 -d "$1" -c "$2"; }

for d in rozpocet_kopie_src rozpocet_kopie_dst; do
    psql -q -v ON_ERROR_STOP=1 -d postgres -c "drop database if exists $d" -c "create database $d"
    psql -q -v ON_ERROR_STOP=1 -d $d -f 00_supabase_stub.sql
    psql -q -v ON_ERROR_STOP=1 -d $d -c "create table auth.identities (id uuid primary key default gen_random_uuid(), user_id uuid references auth.users on delete cascade, provider text)"
    DB_URL="postgresql:///$d" ../migrate.sh >/dev/null 2>&1
done
S=rozpocet_kopie_src; D=rozpocet_kopie_dst
psql -q -v ON_ERROR_STOP=1 -d $S <<'SQL'
insert into auth.users (id, email) values ('00000000-0000-0000-0000-000000000001', 'admin@example.org'),
                                          ('00000000-0000-0000-0000-000000000002', 'user@example.org');
insert into auth.identities (user_id, provider) select id, 'email' from auth.users;
insert into public.user_roles (user_id, role_id) select u.user_id, r.id from public.app_users u, public.roles r
 where u.email = 'admin@example.org' and r.name = 'Administrátor';
update public.app_users set notify = '{"events":{"change":["email"]}}';
insert into public.years (year) values (2026);
SQL
psql -q -v ON_ERROR_STOP=1 -d $D <<'SQL'
insert into auth.users (id, email) values ('00000000-0000-0000-0000-000000000009', 'test@example.org');
insert into public.user_roles (user_id, role_id) select u.user_id, r.id from public.app_users u, public.roles r
 where u.email = 'test@example.org' and r.name = 'Administrátor';
insert into public.years (year) values (2030);
SQL

# 1) Stejný zdroj a cíl se odmítne.
if SRC_URL="postgresql:///$S" DST_URL="postgresql:///$S" "$COPY" >/dev/null 2>&1; then fail "kopie do sebe sama neselhala"; fi

# 2) Cíl bez migrace, kterou má zdroj, se odmítne a nezmění.
q $D "delete from migrace.provedene where soubor = (select max(soubor) from migrace.provedene)" >/dev/null
if SRC_URL="postgresql:///$S" DST_URL="postgresql:///$D" "$COPY" >/dev/null 2>&1; then fail "kopie do zastaralého testu neselhala"; fi
[ "$(q $D "select string_agg(year::text, ',') from public.years")" = "2030" ] || fail "zastaralý test se změnil"
q $S "delete from migrace.provedene where soubor = (select max(soubor) from migrace.provedene)" >/dev/null

# 3) Kopie: data ze zdroje, účty testu zůstanou (bez účtů ze zdroje), správce testu je dál správcem,
#    test posílá jen zkušební upozornění, zdroj beze změny.
q $S "update public.roles set name = 'Admin ostrá' where is_admin" >/dev/null
SRC_URL="postgresql:///$S" DST_URL="postgresql:///$D" "$COPY" >/dev/null
[ "$(q $D "select string_agg(year::text, ',') from public.years")" = "2026" ] || fail "roky se nezkopírovaly"
[ "$(q $D "select string_agg(email, ',' order by email) from auth.users")" = "test@example.org" ] || fail "účty testu se změnily"
[ "$(q $D "select string_agg(email, ',') from public.app_users")" = "test@example.org" ] || fail "app_users testu se změnily"
[ "$(q $D "select string_agg(r.name, ',') from public.user_roles ur join public.roles r on r.id = ur.role_id")" = "Admin ostrá" ] \
    || fail "správce testu nezůstal správcem"
[ "$(q $D "select only_test from public.notify_config")" = "t" ] || fail "test neposílá jen zkušební upozornění"
[ "$(q $S "select only_test from public.notify_config")" = "f" ] || fail "zdroj se změnil"
[ "$(q $S "select count(*) from public.app_users where notify <> '{}'::jsonb")" = "2" ] || fail "zdroj se změnil"

# 4) only_test: notify_tick nepřipraví upozornění na změny, zkušební zpráva ve frontě zůstane.
q $D "insert into public.notify_outbox (user_id, channel, payload) select user_id, 'email', '{\"test\":true}' from public.app_users" >/dev/null
q $D "select public.notify_tick()" >/dev/null
[ "$(q $D "select count(*) from public.notify_outbox")" = "1" ] || fail "test připravil i skutečná upozornění"

psql -q -d postgres -c "drop database $S" -c "drop database $D"
echo "Kopie do testu: OK"
