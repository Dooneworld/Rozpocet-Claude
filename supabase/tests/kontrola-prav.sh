#!/usr/bin/env bash
# Spustí kontrolu oprávnění (kontrola-prav.sql) na testovací databázi Supabase.
# Nic neukládá: celá kontrola běží v jedné transakci zakončené ROLLBACK.
#
# Použití: DB_URL=postgresql://... supabase/tests/kontrola-prav.sh
#   CEKAT_NA_MIGRACE=900  – kolik sekund nejvýš čekat, než na databázi doběhnou migrace z repozitáře
#                           (workflow Migrace databáze běží po sloučení souběžně); výchozí 900
set -euo pipefail
: "${DB_URL:?Chybí proměnná DB_URL (připojovací řetězec k testovací databázi).}"
cd "$(dirname "$0")"

# pojistka: na ostrou databázi se kontrola nikdy nespustí
if [[ "$DB_URL" == *oudniizkiccgtrsdiieo* ]]; then
    echo "::error::Kontrola oprávnění se spouští jen na testovací databázi, ne na ostré."
    exit 1
fi

psql_q() { psql "$DB_URL" -X -q -v ON_ERROR_STOP=1 "$@"; }

# 1) počkat, až databáze bude mít všechny migrace z repozitáře
limit="${CEKAT_NA_MIGRACE:-900}"
start=$(date +%s)
while :; do
    applied=$(psql_q -tA -c "select soubor from migrace.provedene")
    pending=()
    for f in ../migrations/*.sql; do
        f=$(basename "$f")
        grep -qxF "$f" <<<"$applied" || pending+=("$f")
    done
    [ ${#pending[@]} -eq 0 ] && break
    if [ $(( $(date +%s) - start )) -ge "$limit" ]; then
        echo "::error::Na testovací databázi chybí migrace: ${pending[*]}. Zkontrolujte běh workflow Migrace databáze na větvi test."
        exit 1
    fi
    echo "Čekám na migrace (${pending[*]}) …"
    sleep 20
done
echo "Testovací databáze má všechny migrace z repozitáře."

# 2) kontrola oprávnění
out=$(mktemp)
set +e
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -f kontrola-prav.sql 2>&1 | tee "$out"
rc=${PIPESTATUS[0]}
set -e

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
    { set +e  # grep bez shody vrací 1 – souhrn nesmí shodit úspěšnou kontrolu
        if [ "$rc" -eq 0 ]; then echo "### ✅ Kontrola oprávnění na testovací databázi prošla"
        else echo "### ❌ Kontrola oprávnění na testovací databázi selhala"; fi
        echo
        grep -E '^✓' "$out" | sed 's/^/- /'
        grep -oE 'SELHALO: .*' "$out" | head -1 | sed 's/^/- ❌ /'
        if [ "$rc" -ne 0 ] && ! grep -q 'SELHALO' "$out"; then
            echo '```'; grep -E 'ERROR|FATAL' "$out" | head -5; echo '```'
        fi
        echo
        echo "_Kontrola běží v jedné transakci zakončené ROLLBACK – v databázi nic nezůstalo._"
    } >> "$GITHUB_STEP_SUMMARY"
    set -e
fi
[ "$rc" -eq 0 ] || echo "::error::Kontrola oprávnění selhala – viz výpis výše (řádek SELHALO)."
exit "$rc"
