#!/bin/sh
# Uruchamia go raz obraz postgres, przy pustym wolumenie: tworzy rolę aplikacji odrębną od właściciela schematu.
set -eu

: "${POSTGRES_APP_PASSWORD:?}"
psql -X -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" <<'SQL'
\getenv app_password POSTGRES_APP_PASSWORD
CREATE ROLE auterva_app LOGIN PASSWORD :'app_password';
SQL
psql -X -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" --file /etc/auterva/grants.sql
