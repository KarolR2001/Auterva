# Auterva na własnym serwerze ARM64 (Raspberry Pi) z Cloudflare Tunnel

Instrukcja uruchamia w Dockerze jedno albo dwa oddzielne środowiska (`test`, `prod`) i wspólne wejście. Serwer nie otwiera żadnego portu: ruch wchodzi tunelem. W przykładach `TWOJA_STREFA` to domena dodana do Cloudflare, a `~/auterva` to katalog z repozytorium.

Do prób używaj `test` i danych testowych. Jeden dysk i jedno łącze nie spełniają celów dostępności z [kontraktu środowisk](../contracts/environments-hosts-operations.md), więc produkcja wymaga osobnej decyzji właściciela (#90).

| Adres | `test` | `prod` |
|---|---|---|
| Panel superadmina | `app-test.TWOJA_STREFA` | `app.TWOJA_STREFA` |
| Panel firmy | `test-panel-<slug>.TWOJA_STREFA` | `panel-<slug>.TWOJA_STREFA` |
| Oferta firmy | `test-oferta-<slug>.TWOJA_STREFA` | `oferta-<slug>.TWOJA_STREFA` |
| Strona Autervy | `test.TWOJA_STREFA` | `TWOJA_STREFA` |

**Domeny własne firm nie działają w tym zestawie**: wejście odrzuca adresy spoza `TWOJA_STREFA`, a panel nie ma dostępu do zewnętrznego DNS. Domenę da się dodać na karcie firmy, ale nie da się jej potwierdzić ani aktywować: przy rekordzie CNAME widać „cel jeszcze nieskonfigurowany”, a diagnostyka podaje, że platforma nie ma konfiguracji domen własnych. Samo ustawienie `AUTERVA_CUSTOM_DOMAIN_CNAME_TARGET` tego nie zmieni. Oferta działa pod adresem z tabeli; obsługa domen własnych należy do #90.

## Wymagania

- Serwer ARM64 z 64-bitowym systemem, 8 GB RAM i co najmniej 40 GB wolnego miejsca, najlepiej na SSD. Jedno środowisko ma limity pamięci na razem 3 GB.
- Docker Engine z Compose, `git`, `openssl`. Użytkownik uruchamia `docker` bez `sudo`.
- `docker info` bez ostrzeżenia `No memory limit support`. Jeśli jest, dopisz `cgroup_enable=memory cgroup_memory=1` na końcu jedynej linii `/boot/firmware/cmdline.txt` i uruchom serwer ponownie. Bez tego limity pamięci nie działają.
- Wolne podsieci `172.30.56.0/24`, `172.30.57.0/24` i `172.30.58.0/24`.
- Szyfrowany dysk albo pewność, że nikt obcy nie ma dostępu do serwera: sekrety leżą w plikach.

## Przygotowanie (raz)

1. Pobierz kod i zbuduj obrazy. Tag to skrót commita, więc wiadomo, co działa. Przy pierwszym razie zacznij od `git clone https://github.com/KarolR2001/Auterva.git ~/auterva`.

   ```sh
   cd ~/auterva && git switch main && git pull --ff-only
   TAG=$(git rev-parse --short=12 HEAD)
   docker build --target worker -t auterva:$TAG .
   docker build -f ops/raspberry-pi/Dockerfile.storage -t auterva-seaweedfs:4.49-arm64 ops/raspberry-pi
   docker build -f ops/raspberry-pi/Dockerfile.backup --build-arg APP_IMAGE=auterva:$TAG -t auterva-backup:$TAG ops/raspberry-pi
   ```

2. Utwórz sieci. Wejście używa obu, także gdy działa tylko `test`:

   ```sh
   docker network create --internal --subnet=172.30.57.0/24 auterva-ingress-prod
   docker network create --internal --subnet=172.30.58.0/24 auterva-ingress-test
   ```

3. Wygeneruj konfigurację i sekrety poza repozytorium. Skrypt nie nadpisuje istniejącego katalogu i nie wypisuje sekretów. Podaj skrzynkę, na którą wolno wysyłać pocztę testową:

   ```sh
   mkdir -p ~/auterva-runtime && chmod 700 ~/auterva-runtime
   bash ops/raspberry-pi/prepare-environment.sh test TWOJA_STREFA TWOJA_SKRZYNKA ~/auterva-runtime/test $TAG
   ```

4. **Zapisz kopię katalogu `~/auterva-runtime/test` poza serwerem, w bezpiecznym miejscu.** Bez `backup.env` nie da się odczytać kopii, a bez `app.env` nie zadziałają logowanie dwuskładnikowe i kolejka poczty.

5. Poczta. Domyślny `MAIL_PROVIDER=sink` niczego nie wysyła, więc zaproszenie administratora firmy nie dojdzie. Do prawdziwego zaproszenia ustaw w `app.env`: `MAIL_PROVIDER=resend`, `RESEND_API_KEY` i `MAIL_FROM`, np. `MAIL_FROM=Auterva <test@TWOJA_DOMENA_POCZTY>`, bez cudzysłowów. Domenę nadawcy najpierw [dodaj i potwierdź w Resend](https://resend.com/docs/dashboard/domains/introduction) rekordami DNS, które poda; bez tego wysyłka się nie uda. W Cloudflare te rekordy mają mieć wyłączone proxy („DNS only”). Poczta trafi tylko na adresy z `MAIL_ALLOWED_RECIPIENTS`.

## Start testu

Polecenia w tej instrukcji używają skrótu `dc` i dwóch zmiennych tunelu. **Wklej ten blok na początku każdej nowej sesji**, także przed aktualizacją i cofnięciem:

```sh
cd ~/auterva/ops/raspberry-pi
dc() { docker compose --env-file ~/auterva-runtime/test/compose.env -f ~/auterva/ops/raspberry-pi/app.yaml "$@"; }
export AUTERVA_ZONE=TWOJA_STREFA AUTERVA_TUNNEL_TOKEN_FILE=$HOME/auterva-runtime/edge/tunnel-token
```

Pierwszy start:

```sh
dc up -d --wait db storage
dc run --rm migrate
dc run --rm bootstrap        # pyta o nazwę, e-mail i hasło superadmina; działa tylko na pustej bazie
dc exec -T db psql -X -v ON_ERROR_STOP=1 -v marketing=test.TWOJA_STREFA -U auterva_owner -d auterva < setup.sql
dc up -d --wait
```

Hasło superadmina ma od 12 do 256 znaków. Ostrzeżenie o OpenSSL przy `migrate` można pominąć.

`setup.sql` dodaje adres strony Autervy i kategorie pojazdów (osobowy, bus, van, premium). Bez kategorii nie da się opublikować pojazdu, a panel ich nie tworzy. Listę zmień przed uruchomieniem, jeśli ma być inna.

## Wejście z internetu

W Cloudflare:

1. Utwórz tunel zarządzany z panelu i zapisz jego token w pliku. Kontener czyta go jako zwykły użytkownik, dlatego chroni go katalog `700`, a sam plik ma prawa `644`:

   ```sh
   mkdir -p ~/auterva-runtime/edge && chmod 700 ~/auterva-runtime/edge
   nano ~/auterva-runtime/edge/tunnel-token && chmod 644 ~/auterva-runtime/edge/tunnel-token
   ```

2. Dodaj w tunelu trasy `*.TWOJA_STREFA` i `TWOJA_STREFA`, obie do `http://gateway:8080`. Sprawdź, czy w DNS są dla nich rekordy wskazujące tunel. Jeśli któregoś brakuje, dodaj rekord `CNAME` z włączonym proxy: nazwa `*` albo `@`, cel `ID_TUNELU.cfargotunnel.com` (ID jest na stronie tunelu). Dokładny rekord innej usługi ma pierwszeństwo przed `*`, więc nie nadpisuj istniejących.
3. Włącz „Always Use HTTPS”.
4. Dodaj regułę pamięci podręcznej „Bypass cache” dla całej strefy.
5. Wyłącz „Remove visitor IP headers”, a „Pseudo IPv4” ustaw na „Off”. Pierwsze usuwa adres klienta i wszystko dostaje 403, drugie go podmienia.

Potem na serwerze, w sesji z blokiem z „Startu testu”:

```sh
docker compose -f ~/auterva/ops/raspberry-pi/edge.yaml up -d --wait
```

Zdjęcie do 10 MB mieści się w limicie Cloudflare (100 MB w planie Free), a czat wysyła sygnał co 30 s, więc bezczynność nie zrywa połączenia.

## Co sprawdzić po starcie

- `dc ps`: `db`, `storage`, `web`, `ws` mają `healthy`, `worker` i `media-worker` działają. Kolumna portów nie pokazuje `->`.
- `https://app-test.TWOJA_STREFA/api/health/ready/` odpowiada 200, a `https://nieznany.TWOJA_STREFA/` 404.
- Logowanie superadmina wymaga kodu z aplikacji uwierzytelniającej.
- Nowa firma, zaproszenie, logowanie administratora, pojazd ze zdjęciem, publiczna oferta i czat w obie strony.
- `docker stats --no-stream`: usługi nie dochodzą do limitów pamięci.

403 na każdym adresie oznacza, że żądanie nie przyszło tunelem albo nie ma `CF-Connecting-IP` (punkt 5 wyżej).

## Kopia i odtworzenie

Kopia obejmuje bazę i zdjęcia, jest zaszyfrowana, a zestawy starsze niż 30 dni są usuwane. Zasady i odtworzenie jednej firmy: [runbook](../runbooks/backup-restore.md). Wpis w `crontab -e`:

```cron
0 3 * * * bash $HOME/auterva/ops/raspberry-pi/backup.sh $HOME/auterva-runtime/test >> $HOME/auterva-runtime/test/backup.log 2>&1
```

Kod inny niż 0 oznacza brak aktualnej kopii; zestaw nikogo o tym nie powiadamia. Kopiuj `backups/` codziennie na inny komputer lub dysk, bo awaria dysku serwera zabiera też kopie.

```sh
ls ~/auterva-runtime/test/backups
bash ~/auterva/ops/raspberry-pi/restore.sh ~/auterva-runtime/test ID_KOPII
```

Odtworzenie najpierw sprawdza kopię, potem wgrywa ją do nowej bazy i nowego bucketa i dopiero wtedy przełącza środowisko. Błąd przed przełączeniem zostawia dotychczasowe dane w użyciu. Gdy usługi nie wstaną już po przełączeniu, skrypt wypisze polecenia ponowienia i powrotu. Po odtworzeniu wszyscy logują się ponownie. Poprzednie pliki konfiguracji są w `before-restore-…`; stara baza i media zostają na dysku do ręcznego usunięcia.

Na nowym serwerze: wykonaj kroki 1 i 2 z przygotowania, przywróć katalog środowiska razem z `backups/` pod tą samą ścieżką (inną wpisz w `compose.env`), wpisz w `compose.env` tag obrazów zbudowanych w kroku 1 (`AUTERVA_IMAGE_TAG`) i wynik `echo "$(id -u):$(id -g)"` (`AUTERVA_OPERATOR`), a potem uruchom `restore.sh`. Na końcu uruchom wejście jak w „Wejściu z internetu”.

## Aktualizacja z `main`

1. Zrób kopię: `bash ~/auterva/ops/raspberry-pi/backup.sh ~/auterva-runtime/test`. Zapisz jej identyfikator i obecny `AUTERVA_IMAGE_TAG` z `compose.env`.
2. Pobierz kod i zbuduj obrazy z nowym tagiem jak w kroku 1 przygotowania.
3. Wpisz nowy tag w `compose.env`, a potem, w sesji z blokiem z „Startu testu”:

   ```sh
   dc run --rm migrate && dc up -d --wait
   ```

4. Po zmianie `Caddyfile` lub `edge.yaml` uruchom `docker compose -f ~/auterva/ops/raspberry-pi/edge.yaml up -d --wait --force-recreate`.

## Cofnięcie

Wpisz w `compose.env` poprzedni tag i wykonaj `dc up -d --wait`. Jeśli aktualizacja zawierała migrację, której stara wersja nie obsługuje, po zmianie tagu uruchom `restore.sh` z kopią sprzed aktualizacji. Zmiany zapisane po tej kopii nie będą widoczne; zostają w poprzedniej bazie. Aby do nich wrócić, najpierw przywróć w `compose.env` nowszy tag, a potem użyj polecenia powrotu, które wypisał `restore.sh`.

Nie używaj `dc down --volumes`: usuwa bazę i zdjęcia.

## Próba na czystej maszynie

`bash ops/raspberry-pi/smoke/run.sh` buduje zestaw i przechodzi całą tę ścieżkę na danych testowych, bez Cloudflare i bez poczty. Odmawia, gdy na maszynie jest już środowisko Autervy. W CI robi to workflow „Raspberry Pi stack” na ARM64.
