#!/usr/bin/env bash
# Buduje i uruchamia całe środowisko „test” w kontenerach ARM64 i przechodzi je od pustej bazy do odtworzenia kopii.
# Dla czystej maszyny (CI). Odmawia, gdy istnieją już sieci lub wolumeny Autervy. Dane testowe, poczta nie wychodzi.
set -euo pipefail
cd "$(dirname "$0")/.."

existing=$( (docker volume ls -q; docker network ls --format '{{.Name}}') | grep '^auterva-' || true)
if [[ -n "$existing" ]]; then echo "Na tej maszynie jest już środowisko Autervy; próba jej nie dotyka." >&2; exit 2; fi
work=$(mktemp -d)
runtime="$work/test"
tag=smoke
zone=example.test
dc() { docker compose --env-file "$runtime/compose.env" -f app.yaml "$@"; }
edge() { AUTERVA_ZONE=$zone AUTERVA_TUNNEL_TOKEN_FILE=/dev/null docker compose -f edge.yaml "$@"; }
finish() {
  code=$?
  if [[ $code != 0 ]]; then dc ps -a || true; dc logs --tail 40 || true; edge logs --tail 40 || true; fi
  edge down || true
  dc --profile ops down --volumes || true
  docker network rm auterva-ingress-test auterva-ingress-prod || true
  exit "$code"
}
trap finish EXIT
say() { printf '\n== %s\n' "$*"; }

say "Obrazy"
docker build -q --target worker -t "auterva:$tag" ../..
docker build -q -f Dockerfile.storage -t auterva-seaweedfs:4.49-arm64 .
docker build -q -f Dockerfile.backup --build-arg "APP_IMAGE=auterva:$tag" -t "auterva-backup:$tag" .
docker image inspect -f '{{.Architecture}} {{.RepoTags}}' "auterva:$tag" auterva-seaweedfs:4.49-arm64 "auterva-backup:$tag"

say "Baza, migracje, superadmin, dane startowe"
docker network create --internal --subnet=172.30.57.0/24 auterva-ingress-prod >/dev/null
docker network create --internal --subnet=172.30.58.0/24 auterva-ingress-test >/dev/null
bash prepare-environment.sh test "$zone" "admin@$zone" "$runtime" "$tag"
mkdir "$work/state"
openssl rand -hex 16 >"$work/state/password"
dc up -d --wait db storage
dc run --rm -T migrate
python3 smoke/terminal.py "$work/state/password" \
  docker compose --env-file "$runtime/compose.env" -f app.yaml run --rm bootstrap
for _ in 1 2; do # drugi raz sprawdza, że powtórzenie niczego nie psuje
  dc exec -T db psql -X -q -v ON_ERROR_STOP=1 -v "marketing=test.$zone" -U auterva_owner -d auterva <setup.sql
done

say "Panel, czat i wejście bez workera (zaproszenie zostaje w kolejce)"
dc up -d --wait web ws
edge up -d --wait gateway
# Ten kontener zajmuje adres konektora tunelu, jedyny, któremu Caddy ufa.
smoke() {
  docker run --rm --network auterva-edge_tunnel --ip 172.30.56.3 --user "$(id -u):$(id -g)" -v "$work/state:/state" \
    -e SMOKE_GATEWAY=gateway:8080 -e "SMOKE_ZONE=$zone" -e SMOKE_STATE=/state/state.json \
    -e "SMOKE_PASSWORD=$(cat "$work/state/password")" -e "SMOKE_INVITATION=${invitation:-}" \
    "auterva:$tag" node_modules/.bin/tsx ops/raspberry-pi/smoke/smoke.ts "$1"
}
smoke start
invitation=$(dc run --rm -T worker node_modules/.bin/tsx ops/raspberry-pi/smoke/invitation-link.ts "admin@$zone")
dc up -d --wait
smoke company

say "Obejście wejścia: obcy kontener w sieci tunelu i w sieci aplikacji dostaje 403"
status() { # sieć, adres kontenera (inny niż zaufany), adres URL
  docker run --rm --network "$1" --ip "$2" "auterva:$tag" node -e 'require("node:http").get(process.argv[1], { headers: {
    Host: "app-test.example.test", "X-Forwarded-Proto": "https", "CF-Connecting-IP": "192.0.2.1",
    "X-Auterva-Client-Address": "192.0.2.1" } }, (r) => { console.log(r.statusCode); r.resume(); })' "$3"
}
seen="$(status auterva-edge_tunnel 172.30.56.9 http://gateway:8080/login/) $(status auterva-ingress-test 172.30.58.99 http://web-test:3000/login/)"
[[ "$seen" == "403 403" ]] || { echo "Oczekiwano 403 403, jest: $seen" >&2; exit 1; }
ports=$(docker ps --filter name=auterva --format '{{.Ports}}' | grep -- '->' || true)
[[ -z "$ports" ]] || { echo "Opublikowane porty: $ports" >&2; exit 1; }
echo "PASS odmowy 403 i brak opublikowanych portów"

say "Restart: kontenery od nowa, wolumeny zostają"
dc down
dc up -d --wait
edge restart gateway
smoke again

say "Kopia i odtworzenie"
bash backup.sh "$runtime"
bash restore.sh "$runtime" "$(ls "$runtime/backups")"
smoke restored

say "Pamięć i logi"
docker stats --no-stream --format '{{.Name}} {{.MemUsage}}'
logs=$(dc logs --no-color 2>&1; edge logs --no-color 2>&1)
leaked=0
while IFS= read -r secret; do
  if [[ -z "$secret" || "$logs" == *"$secret"* ]]; then leaked=1; fi
done < <(cat "$runtime"/{db,backup,app,s3}.env | sed -nE 's/^[A-Z0-9_]*(PASSWORD|SECRET|KEY)[A-Z0-9_]*=//p'; link=${invitation%/}; echo "${link##*/}")
[[ $leaked == 0 && ${#logs} -gt 1000 ]] || { echo "Sekret w logach albo brak logów." >&2; exit 1; }
echo "PASS logi (${#logs} znaków) bez sekretów i tokenu zaproszenia"
