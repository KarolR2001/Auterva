#!/usr/bin/env bash
# Kopia bazy i mediów jednego środowiska, usunięcie zestawów starszych niż 30 dni i kontrola wieku najnowszego.
# Użycie: bash backup.sh KATALOG_ŚRODOWISKA. Kod inny niż 0 oznacza brak aktualnej, kompletnej kopii.
set -euo pipefail

runtime=${1:?Podaj katalog środowiska}
here=$(cd "$(dirname "$0")" && pwd)
run() { docker compose --env-file "$runtime/compose.env" -f "$here/app.yaml" run --rm -T backup "$@"; }

run backup
run prune
run age
