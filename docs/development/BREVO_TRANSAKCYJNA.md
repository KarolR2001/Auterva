# Brevo: poczta transakcyjna Autervy

Zakres: zaproszenia administratora firmy, reset hasła i przypomnienia usługi.
Worker nadal obsługuje `resend` oraz testowy `sink`. Ten dokument opisuje
konfigurację i kontrolowany odbiór `brevo`; sam kod ani testy fixture nie
potwierdzają rzeczywistej dostarczalności wiadomości.

## Kontrakt i zasada ponawiania

- Endpoint: `POST https://api.brevo.com/v3/smtp/email`, nagłówek HTTP
  `api-key`, nadawca `sender.email`, odbiorca `to[].email`, temat `subject`
  i wyłącznie tekst `textContent`. Worker przekazuje UUID zadania w polu JSON
  `headers.idempotencyKey`. Udokumentowane okno deduplikacji to **30 minut**;
  opis dotyczy wysyłki batch. API zgłasza ponowienie jako
  `duplicate_parameter`, bez ID pierwszej wiadomości. Dlatego kod nie
  odtwarza próby Brevo po rozpoczęciu wywołania HTTP, również przed upływem
  30 minut. Nie zakłada, że deduplikacja obejmuje pojedynczą wiadomość.
- Przed wywołaniem sieciowym worker trwale zapisuje `firstSendAt` oraz
  `MAIL_BREVO_ATTEMPT`. Po odpowiedzi `201` z niepustym `messageId` zapisuje
  `SENT` (zaakceptowano przez dostawcę, to jeszcze nie dowód dostarczenia).
  `duplicate_parameter`, timeout, zerwane połączenie, odpowiedź bez ID i
  niejednoznaczne błędy kończą jako `UNCERTAIN` z
  `MAIL_OUTCOME_UNKNOWN`. Nie wolno ich automatycznie ponawiać. Jawnie
  odrzucone żądanie, np. błędne dane z `400` innym niż duplikat, kończy
  jako `FAILED`.
- Po restarcie i po przełączeniu Brevo na Resend rozpoczęta próba Brevo
  pozostaje `UNCERTAIN`. Ponowne zaproszenie wymaga najpierw sprawdzenia
  stanu i cofnięcia starego zaproszenia w panelu. Dotychczasowy Resend
  zachowuje własną obsługę retry w swoim 24-godzinnym oknie klucza.
- Przed każdym wysłaniem nadal obowiązuje sprawdzenie firmy, roli,
  aktualnego zaproszenia/resetu/przypomnienia, hosta i listy dozwolonych
  odbiorców poza produkcją. Zaszyfrowany format istniejących zadań się
  nie zmienia.

## Przygotowanie konta Brevo

1. Dokończ weryfikację konta i uprawnienie do wysyłki transakcyjnej.
   Potwierdź własność domeny nadawczej w DNS i nadawcę w Brevo. Aplikacja
   nie powinna startować z niezweryfikowanym adresem nadawcy.
2. W Brevo włącz **per-contact pixel tracking consent** dla wszystkich
   kanałów oraz ustaw **Track contacts whose consent is unknown = No**.
   Żądanie API zawiera `contactPixelTrackingConsent: false` dla jedynego
   odbiorcy. Brevo opisuje tę wartość jako wyłączenie śledzenia otwarć i
   kliknięć dla wiadomości, lecz wymaga wcześniejszej aktywacji funkcji.
   Przed użyciem linków jednorazowych sprawdź na rzeczywistej testowej
   wiadomości źródło otrzymanego e-maila: URL zaproszenia/resetu musi
   prowadzić wprost do hosta Autervy, bez przekierowania przez domenę
   śledzącą. Brak takiej kontroli blokuje wysyłkę linków bezpieczeństwa.
   Opcja **Anonymous tracking** nie stanowi dowodu, że kliknięcia i
   przepisywanie URL zostały wyłączone.
3. W **Settings > Transactional emails > Retention rules** ustaw
   **Never store previews** przed pierwszą wiadomością z linkiem. Zapisz
   możliwie krótką zgodną z potrzebami retencję logów (Brevo wskazuje
   minimum 1 miesiąc). Zmiana podglądów dotyczy tylko nowych wiadomości;
   starych podglądów nie usuwa automatycznie. Sprawdź stan w panelu,
   ponieważ dokumentacja nie dowodzi aktualnej konfiguracji konta.
   Właściciel potwierdził w panelu Brevo ustawienie **Never store
   previews**, retencję logów **1 miesiąc**, **Per-contact tracking
   consent = Yes** i **Track contacts whose consent is unknown = No**.
   Przed wysyłką ponownie sprawdź stan konta; nie potwierdzono jeszcze
   rzeczywistego działania wyłączenia śledzenia ani braku śledzącego
   przekierowania w odebranym e-mailu.
4. Utwórz klucze API dla testu i produkcji. Trzymaj je wyłącznie w
   sekretach środowisk, z ograniczonym dostępem; nigdy w repozytorium,
   logach, formularzu publicznym ani kopii jawnej konfiguracji. Jeśli
   jeden plan nie pozwala na pełne oddzielenie kluczy/kont, traktuj
   wspólne konto Brevo jako wspólną granicę operacyjną i filtruj
   wiadomości po środowisku ręcznie. Bazy i klucze szyfrowania Autervy
   muszą pozostać osobne.

## Konfiguracja dwóch środowisk

Ustaw na **workerze** każdego środowiska; proces webowy zachowuje własną
konfigurację bazy i `MAIL_PAYLOAD_KEY` właściwy dla danego środowiska.
Wartości poniżej są nazwami zmiennych, nie przykładami sekretów.

| Zmienna | Test | Produkcja |
| --- | --- | --- |
| `MAIL_ENVIRONMENT` | `staging` | `production` |
| `MAIL_PROVIDER` | `brevo` | `brevo` |
| `BREVO_API_KEY` | klucz testowy | osobny klucz produkcyjny |
| `MAIL_FROM` | zweryfikowany adres e-mail, bez nazwy w nawiasach | zweryfikowany adres e-mail, bez nazwy w nawiasach |
| `MAIL_ALLOWED_RECIPIENTS` | jawna lista adresów testera, rozdzielona przecinkami | nie jest stosowana jako filtr |
| `MAIL_PAYLOAD_KEY` | istniejący klucz środowiska testowego | istniejący, inny klucz produkcyjny |

Nie zmieniaj `MAIL_PAYLOAD_KEY` przy zmianie dostawcy: zaszyfrowane
oczekujące zadania stałyby się nieczytelne. `MAIL_FROM` dla Brevo jest
samym adresem (`no-reply@...`), bez formy `Nazwa <adres>`. `sink` wolno
stosować wyłącznie poza produkcją; zwraca pozorny sukces i niczego nie
dostarcza, więc nie służy do odbioru zaproszeń.

## Kontrolowana próba i odbiór

1. Na teście uruchom worker z allowlistą zawierającą wyłącznie własny
   adres testowy. Utwórz testową firmę i wyślij zaproszenie. Sprawdź w
   panelu osobno zapis firmy i stan dostarczenia zaproszenia; `SENT`
   znaczy akceptację Brevo, nie dostarczenie do skrzynki.
2. W odebranej wiadomości sprawdź źródło i finalny URL linku, brak
   śledzącego przekierowania oraz brak podglądu treści w Brevo. Zweryfikuj
   otrzymanie i użycie zaproszenia, bez ujawniania tokenu w logach lub
   raporcie. Wykonaj analogiczną próbę resetu hasła oraz przypomnienia.
3. Przetestuj odmowę spoza allowlisty, błędny klucz, przerwany worker i
   ręczną obsługę `UNCERTAIN`. Nie ponawiaj automatycznie tej samej próby.
   Przed włączeniem produkcji sprawdź licznik ograniczeń planu i alarmy
   poczty. Rzeczywista próba Brevo jest osobnym krokiem po CR/QA i
   uruchomieniu na teście; testy z tego PR używają wyłącznie atrapowego
   serwera i fixture.

## Cofnięcie

Zatrzymaj worker, sprawdź zadania `PENDING`/`RUNNING`/`UNCERTAIN`, a
potem wróć do poprzedniego, **zweryfikowanego** dostawcy i uruchom worker.
Znacznik rozpoczętej próby Brevo zapobiega jej odtworzeniu przez Resend.
Na teście można użyć `sink` wyłącznie do lokalnych prób przepływu; na
produkcji brak zweryfikowanego dostawcy oznacza wstrzymanie wysyłki.
Nie wymuszaj `SENT` ręcznie i nie kasuj niepewnego zadania, aby uzyskać
ponowienie. Przed nowym zaproszeniem cofnij stare w panelu.

## Źródła kontraktu

- [Brevo: pojedynczy e-mail i pola API](https://developers.brevo.com/reference/send-transac-email)
- [Brevo: idempotencja batch, 30 minut i duplikat](https://developers.brevo.com/docs/heterogenous-versions-batch-emails)
- [Brevo: wiadomość tekstowa](https://developers.brevo.com/docs/send-a-transactional-email)
- [Brevo: `contactPixelTrackingConsent` i aktywacja funkcji](https://help.brevo.com/hc/en-us/articles/37114679474706-About-email-tracking-pixels-and-the-CNIL-recommendation-in-Brevo)
- [Brevo: retencja logów i wyłączenie podglądów](https://help.brevo.com/hc/en-us/articles/4415743225746-Configure-a-custom-retention-period-for-your-transactional-logs-and-email-previews)
