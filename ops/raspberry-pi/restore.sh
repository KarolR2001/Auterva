#!/usr/bin/env bash
# Odtwarza kopię do NOWEJ bazy i NOWEGO bucketa, a po udanych kontrolach przełącza na nie środowisko.
# Dotychczasowa baza i media zostają na miejscu. Użycie: bash restore.sh KATALOG_ŚRODOWISKA ID_KOPII
set -euo pipefail
umask 077

runtime=${1:?Podaj katalog środowiska}
backup=${2:?Podaj identyfikator kopii (nazwę katalogu w backups/)}
here=$(cd "$(dirname "$0")" && pwd)
if ! [[ "$backup" =~ ^[A-Za-z0-9_-]+$ && -d "$runtime/backups/$backup" ]]; then
  echo "Nie ma kopii $backup w $runtime/backups." >&2
  exit 2
fi
dc() { docker compose --env-file "$runtime/compose.env" -f "$here/app.yaml" "$@"; }
stamp=$(date -u +%Y%m%d%H%M%S)
database="auterva_r$stamp"
bucket="auterva-media-r$stamp"
files=(app.env migrate.env backup.env s3.env)

dc up -d --wait db storage
dc run --rm -T backup verify "--backup=/backups/$backup"

unchanged() {
  echo "Odtworzenie nie powiodło się. Środowisko dalej używa dotychczasowej bazy i mediów." >&2
  dc up -d web ws worker media-worker || true
}
trap unchanged EXIT
dc stop web ws worker media-worker

# Adres z hasłem przechodzi przez zmienną środowiska, nie przez argumenty polecenia.
source_url=$(sed -n 's/^DATABASE_URL=//p' "$runtime/migrate.env")
export RESTORE_DATABASE_URL="${source_url%/*}/$database" RESTORE_S3_BUCKET="$bucket"
dc run --rm -T -e RESTORE_DATABASE_URL -e RESTORE_S3_BUCKET backup \
  restore "--backup=/backups/$backup" --allow-remote --create-bucket
dc exec -T db psql -X -q -v ON_ERROR_STOP=1 -U auterva_owner -d "$database" -f /etc/auterva/grants.sql

saved="$runtime/before-restore-$stamp"
mkdir -- "$saved"
for file in "${files[@]}"; do
  cp -p -- "$runtime/$file" "$saved/$file"
  sed -e "s|^\(DATABASE_URL=.*/\)[^/]*$|\1$database|" -e "s|^S3_BUCKET=.*|S3_BUCKET=$bucket|" \
    "$saved/$file" >"$runtime/$file.new"
done
again="docker compose --env-file '$runtime/compose.env' -f '$here/app.yaml'"
back="cp -p '$saved'/*.env '$runtime/' && $again up -d --wait"
complete=
switched() {
  echo "Kopia jest odtworzona w bazie $database i buckecie $bucket, ale środowisko nie wstało." >&2
  # Bez kompletu plików ponowienie połączyłoby nową bazę ze starym bucketem.
  if [[ -n "$complete" ]]; then echo "Ponowienie: $again run --rm migrate && $again up -d --wait" >&2; fi
  echo "Powrót do poprzednich danych: $back" >&2
}
trap switched EXIT
for file in "${files[@]}"; do mv -- "$runtime/$file.new" "$runtime/$file"; done
complete=1

dc run --rm -T migrate
dc up -d --wait
trap - EXIT
echo "Środowisko działa na bazie $database i buckecie $bucket."
echo "Powrót do poprzednich danych: $back"
