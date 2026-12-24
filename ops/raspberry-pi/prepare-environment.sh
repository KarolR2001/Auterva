#!/usr/bin/env bash
set -euo pipefail
umask 077

if [[ $# != 5 ]]; then
  echo "Użycie: bash prepare-environment.sh prod|test domena adres-testowy katalog-absolutny tag-obrazu" >&2
  exit 2
fi

environment=$1
zone=$2
tester=$3
directory=$4
image_tag=$5

if ! [[ "$zone" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ &&
  "$tester" =~ ^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]+$ &&
  "$directory" =~ ^/[a-zA-Z0-9_./-]+$ && "$directory" != */ &&
  "$image_tag" =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$ ]]; then
  echo "Nieprawidłowa domena, skrzynka, ścieżka katalogu lub tag obrazu." >&2
  exit 2
fi

case "$environment" in
  prod)
    app_host="app.$zone"
    admin_prefix="panel-"
    public_prefix="oferta-"
    proxy_ip="172.30.57.10"
    ;;
  test)
    app_host="app-test.$zone"
    admin_prefix="test-panel-"
    public_prefix="test-oferta-"
    proxy_ip="172.30.58.10"
    ;;
  *)
    echo "Wybierz prod albo test." >&2
    exit 2
    ;;
esac

if git -C "$(dirname "$directory")" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  echo "Wskaż katalog runtime poza repozytorium." >&2
  exit 2
fi
mkdir -- "$directory" # Istniejący katalog przerywa skrypt: nic nie jest nadpisywane.
trap 'rm -rf -- "$directory"; echo "Nie udało się przygotować środowiska; usunięto niepełny katalog." >&2' EXIT
mkdir -- "$directory/tls" "$directory/backups"
owner_password=$(openssl rand -hex 32)
app_password=$(openssl rand -hex 32)
access_key=$(openssl rand -hex 12)
secret_key=$(openssl rand -hex 32)
bucket="auterva-$environment-media"

cat >"$directory/compose.env" <<EOF
AUTERVA_ENV=$environment
AUTERVA_RUNTIME_DIR=$directory
AUTERVA_IMAGE_TAG=$image_tag
AUTERVA_PROXY_IP=$proxy_ip
AUTERVA_OPERATOR=$(id -u):$(id -g)
EOF
cat >"$directory/db.env" <<EOF
POSTGRES_DB=auterva
POSTGRES_USER=auterva_owner
POSTGRES_PASSWORD=$owner_password
POSTGRES_APP_PASSWORD=$app_password
EOF
printf 'DATABASE_URL=postgresql://auterva_owner:%s@db:5432/auterva\n' "$owner_password" >"$directory/migrate.env"
cat >"$directory/backup.env" <<EOF
DATABASE_URL=postgresql://auterva_owner:$owner_password@db:5432/auterva
BACKUP_ENCRYPTION_KEY=$(openssl rand -hex 32)
OPERATOR_ID=operator-$environment
EOF
cat >"$directory/app.env" <<EOF
DATABASE_URL=postgresql://auterva_app:$app_password@db:5432/auterva
BETTER_AUTH_SECRET=$(openssl rand -hex 32)
BETTER_AUTH_URL=https://$app_host
AUTERVA_ADMIN_BASE_DOMAIN=$zone
AUTERVA_PUBLIC_BASE_DOMAIN=$zone
AUTERVA_ADMIN_HOST_PREFIX=$admin_prefix
AUTERVA_PUBLIC_HOST_PREFIX=$public_prefix
MAIL_PAYLOAD_KEY=$(openssl rand -hex 32)
MAIL_ENVIRONMENT=preview
MAIL_PROVIDER=sink
MAIL_ALLOWED_RECIPIENTS=$tester
EOF
cat >"$directory/storage.env" <<EOF
AWS_ACCESS_KEY_ID=$access_key
AWS_SECRET_ACCESS_KEY=$secret_key
S3_BUCKET=$bucket
EOF
cat >"$directory/s3.env" <<EOF
S3_ENDPOINT=https://storage:8334
S3_REGION=us-east-1
S3_BUCKET=$bucket
S3_ACCESS_KEY_ID=$access_key
S3_SECRET_ACCESS_KEY=$secret_key
EOF

# Prywatne CA wystawia jeden certyfikat dla wewnętrznego S3, a jego klucz jest od razu usuwany. Ważność 10 lat:
# wygaśnięcie zatrzymałoby zapis zdjęć, a certyfikat nie wychodzi poza sieć Dockera.
(
  cd "$directory/tls"
  openssl req -x509 -newkey rsa:3072 -nodes -days 3650 -sha256 \
    -keyout ca.key -out ca.crt -subj "/CN=Auterva $environment Storage CA" 2>openssl.log
  openssl req -new -newkey rsa:2048 -nodes \
    -keyout storage.key -out storage.csr -subj /CN=storage 2>>openssl.log
  printf '%s\n' 'subjectAltName=DNS:storage' 'extendedKeyUsage=serverAuth' >storage.ext
  openssl x509 -req -in storage.csr -CA ca.crt -CAkey ca.key -CAcreateserial \
    -out storage.crt -days 3650 -sha256 -extfile storage.ext 2>>openssl.log
  openssl verify -CAfile ca.crt storage.crt >/dev/null
  chmod 644 ca.crt storage.crt
  rm -f -- ca.key ca.srl storage.csr storage.ext openssl.log
)
trap - EXIT

printf 'Zapisano pliki środowiska %s w %s.\n' "$environment" "$directory"
