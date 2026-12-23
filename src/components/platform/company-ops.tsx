"use client";

import { Archive, CircleAlert, CircleCheck, CircleSlash, Clock, Trash2 } from "lucide-react";
import { useEffect, useRef, useState, type RefObject } from "react";

import { useUnsavedChanges } from "../panel/unsaved-changes-guard";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { FormField } from "../ui/form-field";
import { TextInput } from "../ui/text-input";
import {
  formatInstant,
  formatInstantDate,
  formatLocalDate,
  periodLabel,
  platformRequest,
  purgeState,
  shorteningEffect,
  visibilityReason,
  type ApiResult,
  type CompanyCardData,
} from "./platform-api";
import { newIdempotencyKey } from "@/modules/organizations/new-company-form";
import styles from "./platform.module.css";

export type Notice = { tone: "error" | "success" | "warning"; text: string; requestId?: string | null };

export function NoticeView({ notice }: { notice: Notice | null }) {
  if (!notice) return null;
  const Icon = notice.tone === "success" ? CircleCheck : CircleAlert;
  return (
    <div
      className={`${styles.notice} ${styles[`notice_${notice.tone}`]}`}
      role={notice.tone === "success" ? "status" : "alert"}
    >
      <Icon size={20} aria-hidden="true" />
      <div>
        <p>{notice.text}</p>
        {notice.requestId && <p className={styles.mono}>Identyfikator zgłoszenia: {notice.requestId}</p>}
      </div>
    </div>
  );
}

/** Failure message for a platform mutation. Status 0 and 5xx never prove the write did not happen. */
export function failureNotice(result: ApiResult<unknown>, specific: Record<string, string> = {}): Notice {
  const { status, code } = result;
  if (code && specific[code]) return { tone: "error", text: specific[code] };
  if (status === 429)
    return {
      tone: "warning",
      text: `Limit zapisów. Spróbuj ponownie za ${result.retryAfter ?? 60} s.`,
    };
  if (status === 401 || status === 403)
    return { tone: "error", text: "Brak uprawnień lub sesja wygasła. Zaloguj się ponownie." };
  if (status === 404) return { tone: "error", text: "Nie znaleziono firmy. Wróć do listy firm." };
  if (status === 0 || status >= 500)
    return {
      tone: "warning",
      text: "Nie wiemy, czy zmiana została zapisana. Sprawdź aktualny stan przed ponowną próbą.",
      requestId: result.requestId,
    };
  return { tone: "error", text: "Nie udało się zapisać zmiany. Sprawdź dane i spróbuj ponownie." };
}

export const isUncertain = (result: ApiResult<unknown>) => result.status === 0 || result.status >= 500;

function accountLabel(company: CompanyCardData) {
  const account = company.account!;
  if (account.disabledAt) return "Wyłączone";
  if (company.registration.status === "PENDING") return "Oczekuje na rejestrację";
  return account.mfaEnabled ? "Aktywne, MFA włączone" : "Aktywne, MFA nieskonfigurowane";
}

function StatusRow({ label, ok, value, detail }: { label: string; ok: boolean; value: string; detail?: string }) {
  const Icon = ok ? CircleCheck : CircleSlash;
  return (
    <div className={styles.statusRow}>
      <dt>{label}</dt>
      <dd className={ok ? styles.ok : styles.off}>
        <span className={styles.statusLine}>
          <Icon size={16} aria-hidden="true" />
          <span>
            {value}
            {detail && <span className={styles.detail}>{detail}</span>}
          </span>
        </span>
      </dd>
    </div>
  );
}

/** Context, independent status rows and the superadmin entries into the company. */
/** Panel host and the public address the visitors see (an active own domain, otherwise the provider alias). */
export function companyHosts(company: CompanyCardData) {
  const panel = company.hosts.find((host) => host.area === "COMPANY_ADMIN");
  const alias = company.hosts.find((host) => host.area === "COMPANY_PUBLIC" && host.kind === "PROVIDER");
  const customActive = company.hosts.find(
    (host) => host.area === "COMPANY_PUBLIC" && host.kind === "CUSTOM" && host.status === "ACTIVE",
  );
  return { panel: panel?.hostname ?? "brak", site: customActive?.hostname ?? alias?.hostname ?? "brak" };
}

export function CompanyStatus({ company }: { company: CompanyCardData }) {
  const archived = !!company.archivedAt;
  return (
    <>
      <section aria-labelledby="status-title" className={styles.panelCard}>
        <h2 id="status-title" className={styles.sectionTitle}>
          Status firmy
        </h2>
        <p className={styles.opsHint}>Okres, widoczność, dostęp i archiwizacja pozostają niezależne.</p>
        <dl className={styles.statusList}>
          <StatusRow
            label="Okres usługi"
            ok={company.period.paidValid || company.period.trialValid}
            value={periodLabel(company)}
          />
          <StatusRow
            label="Strona publiczna"
            ok={company.publication.visible}
            value={company.publication.visible ? "Widoczna" : "Wyłączona"}
            detail={visibilityReason(company)}
          />
          <StatusRow
            label="Rejestracja"
            ok={company.registration.status === "REGISTERED"}
            value={
              company.registration.firstAdminRegisteredAt
                ? `Zakończona ${formatInstant(company.registration.firstAdminRegisteredAt)}`
                : "Oczekuje na rejestrację administratora"
            }
          />
          <StatusRow
            label="Konto administratora"
            ok={!!company.account && !company.account.disabledAt && !archived}
            value={archived ? "Logowanie zablokowane (archiwum)" : company.account ? accountLabel(company) : "Brak konta"}
            detail={company.account?.email}
          />
          <StatusRow
            label="Archiwizacja"
            ok={!archived}
            value={archived ? `Zarchiwizowana ${formatInstant(company.archivedAt!)}` : "Niezarchiwizowana"}
          />
        </dl>
      </section>
    </>
  );
}

/**
 * D-58: planned (or finished) permanent deletion of an archived company's data. Built from the existing notice and
 * badge styles, not from a PLT-03 mock state (owner decision 22.11.2026). Text plus icon and border carry the meaning.
 */
export function PurgePanel({ company }: { company: CompanyCardData }) {
  const state = purgeState(company);
  if (state === "none") return null;
  const purge = company.purge;
  return (
    <section aria-labelledby="purge-title" className={styles.panelCard} data-purge-state={state}>
      <h2 id="purge-title" className={styles.sectionTitle}>
        Trwałe usunięcie danych
      </h2>
      {state === "done" && (
        <>
          <p className={styles.badgePurged}>
            <Trash2 size={16} aria-hidden="true" /> Usunięta
          </p>
          <p className={styles.opsHint}>
            Dane firmy zostały trwale usunięte{purge.completedAt ? ` ${formatInstantDate(purge.completedAt)}` : ""}. Pozostał wyłącznie zanonimizowany ślad
            techniczny bez nazwy, adresów i konta. Operacji na tej firmie nie można wykonać ani cofnąć.
          </p>
        </>
      )}
      {state === "running" && (
        <div className={`${styles.notice} ${styles.notice_error}`} role="status">
          <Trash2 size={20} aria-hidden="true" />
          <div>
            <p><strong>Trwa trwałe usunięcie danych</strong>{purge.startedAt ? ` (start ${formatInstantDate(purge.startedAt)})` : ""}</p>
            <p>To jest nieodwracalne. Przywrócenie firmy nie jest już możliwe, a firma nie przyjmuje zapisów.</p>
          </div>
        </div>
      )}
      {(state === "scheduled" || state === "overdue") && purge.scheduledAt && (
        <>
          <div className={`${styles.notice} ${styles.notice_warning}`} role="status">
            {state === "scheduled" ? <Clock size={20} aria-hidden="true" /> : <CircleAlert size={20} aria-hidden="true" />}
            <div>
              <p><strong>{state === "scheduled" ? "Zaplanowane usunięcie danych" : "Termin usunięcia danych minął"}</strong></p>
              <p>
                {state === "scheduled"
                  ? `Najwcześniej ${formatInstantDate(purge.scheduledAt)} (12 miesięcy po archiwizacji). Usunięcie wykona najbliższe dzienne zadanie.`
                  : `Planowany termin: ${formatInstantDate(purge.scheduledAt)}. Usunięcie rozpocznie najbliższe dzienne zadanie.`}
              </p>
              <p>
                Obejmuje konto administratora, flotę, zdjęcia, blokady, czat i ustawienia firmy. Do startu usuwania możesz
                przywrócić firmę, co anuluje usunięcie. Po starcie jest to nieodwracalne, a kopie zapasowe wygasają po 30 dniach.
              </p>
            </div>
          </div>
        </>
      )}
    </section>
  );
}

export type OpsSection = "period" | "archive";

/** One operation at a time across both sections; the card owns the state. */
export type SectionOps = {
  /** This section's work is running, including the read that follows an operation. */
  running: boolean;
  /** Work is running in either section. */
  busy: boolean;
  /** No operation may start: work is running, or the versions on the card are outdated. */
  blocked: boolean;
  /** The read after an operation failed, in this section or in the other one. */
  stale: "here" | "elsewhere" | null;
  /** Runs the work with both sections blocked; ignored while other work is running. */
  exclusive: (work: () => Promise<void>) => Promise<void>;
  /** Reads the company; a failure marks the card as stale and returns null. */
  reload: () => Promise<CompanyCardData | null>;
};

type SectionProps = { company: CompanyCardData; base: string; ops: SectionOps };

/** A button that was disabled or removed during the read has lost the focus: move it to the section heading. */
function keepFocus(heading: RefObject<HTMLElement | null>) {
  const active = document.activeElement;
  if (!active || active === document.body || active.matches(":disabled")) heading.current?.focus();
}

/** After a failed read operations stay blocked (they would send an outdated version); reading again unblocks them. */
function StaleNotice({ ops, heading }: { ops: SectionOps; heading: RefObject<HTMLElement | null> }) {
  if (!ops.stale) return null;
  return (
    <div className={`${styles.notice} ${styles.notice_warning}`} role={ops.stale === "here" ? "alert" : undefined}>
      <CircleAlert size={20} aria-hidden="true" />
      <div>
        <p>
          Nie udało się odświeżyć danych firmy. Pokazany stan może być nieaktualny, dlatego kolejne operacje są
          zablokowane do ponownego odczytu.
        </p>
        <Button
          variant="secondary"
          loading={ops.running}
          loadingLabel="Odświeżanie"
          disabled={ops.busy}
          onClick={() =>
            void ops.exclusive(async () => {
              await ops.reload();
              keepFocus(heading);
            })
          }
        >
          Odśwież dane firmy
        </Button>
      </div>
    </div>
  );
}

function PeriodSection({ company, base, ops }: SectionProps) {
  const { reload } = ops;
  const heading = useRef<HTMLHeadingElement>(null);
  const server = company.period.paidThrough ?? "";
  const [draft, setDraft] = useState(server);
  const [touched, setTouched] = useState(false);
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [fieldError, setFieldError] = useState("");
  const eventKey = useRef<string>(newIdempotencyKey());
  const attempt = useRef<{ version: number; next: string | null; key: string } | null>(null);
  const dirty = draft !== server;
  const next = draft === "" ? null : draft;
  const effect = dirty ? shorteningEffect(company, next) : null;

  // Without local edits the field follows the server; edits survive reloads and errors.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (!touched) setDraft(server);
  }, [server, touched]);

  // The shell guard covers controlled navigation and tab close; a running save blocks leaving until its answer is known.
  useUnsavedChanges({ dirty, saving, contextLabel: "Okres usługi" });

  function edit(value: string) {
    setDraft(value);
    setTouched(true);
    setConfirming(false);
    setFieldError("");
    setNotice(null);
    setUncertain(false);
    eventKey.current = newIdempotencyKey();
  }

  async function save() {
    if (ops.blocked) return;
    if (next !== null && !/^\d{4}-\d{2}-\d{2}$/.test(next)) {
      setFieldError("Wpisz poprawną datę.");
      return;
    }
    if (effect && !confirming) {
      setConfirming(true);
      return;
    }
    await ops.exclusive(async () => {
      setSaving(true);
      await send();
      setSaving(false);
      keepFocus(heading);
    });
  }

  async function send() {
    setNotice(null);
    // edit() renews the key, so an unchanged key means that the field still holds the date being saved.
    const key = eventKey.current;
    const result = await platformRequest<{ paidThrough: string | null; periodVersion: number }>(
      `${base}/period/`,
      {
        method: "PATCH",
        body: { paidThrough: next, expectedVersion: company.period.periodVersion ?? 0, eventKey: key },
      },
    );
    if (result.ok) {
      const fresh = await reload();
      if (eventKey.current === key) {
        setTouched(false);
        setConfirming(false);
        eventKey.current = newIdempotencyKey();
      }
      setConflict(false);
      setUncertain(false);
      // Without a fresh read the card still shows the previous date, so the message names the saved one.
      const saved = next ? `do ${formatLocalDate(next)} włącznie` : "opłata usunięta";
      setNotice({ tone: "success", text: fresh ? "Okres usługi został zapisany." : `Okres usługi został zapisany: ${saved}.` });
      return;
    }
    setConfirming(false);
    if (result.code === "PERIOD_VERSION_CONFLICT") {
      setConflict(true);
      return;
    }
    if (result.code === "INVALID_PAID_THROUGH") setFieldError("Ta data jest niedozwolona.");
    if (isUncertain(result)) {
      // The write may have been committed: read the state first, then say what is true.
      attempt.current = { version: company.period.periodVersion ?? 0, next, key };
      await resolveUncertain(result.requestId);
      return;
    }
    setUncertain(false);
    setNotice(
      failureNotice(result, {
        INVALID_PAID_THROUGH: "Data opłaty jest niepoprawna lub poza dozwolonym zakresem.",
        PERIOD_ARCHIVED: "Firma jest zarchiwizowana. Najpierw ją przywróć.",
        EVENT_KEY_CONFLICT: "To zdarzenie zostało już zapisane z inną wartością. Zmień datę i spróbuj ponownie.",
      }),
    );
  }

  /** After a lost or 5xx answer: read the current period and report saved / not saved / changed elsewhere. */
  async function resolveUncertain(requestId?: string | null) {
    const sent = attempt.current;
    const fresh = sent ? await reload() : null;
    if (!sent || !fresh) {
      setUncertain(true);
      setNotice({
        tone: "warning",
        text: "Nie wiemy, czy zmiana została zapisana, a odczyt stanu się nie udał. Spróbuj sprawdzić stan jeszcze raz.",
        requestId,
      });
      return;
    }
    setUncertain(false);
    const version = fresh.period.periodVersion ?? 0;
    if ((fresh.period.paidThrough ?? null) === sent.next && version > sent.version) {
      // A date typed in the meantime has renewed the key: it stays in the field, as after an ordinary save.
      if (eventKey.current === sent.key) {
        setTouched(false);
        eventKey.current = newIdempotencyKey();
      }
      setConflict(false);
      setNotice({ tone: "success", text: "Zmiana została zapisana. Pokazujemy aktualny stan." });
    } else if (version !== sent.version) {
      setConflict(true);
      setNotice({
        tone: "warning",
        text: `Okres został zmieniony w innej sesji. Aktualnie zapisano: ${fresh.period.paidThrough ? `do ${formatLocalDate(fresh.period.paidThrough)} włącznie` : "brak opłaty"}. Twoja data pozostaje w polu.`,
      });
    } else {
      setNotice({
        tone: "warning",
        text: "Nie znaleziono zapisu tej zmiany w aktualnym stanie. Twoja data pozostaje w polu; zapisz ją ponownie, jeśli nadal jej chcesz.",
      });
    }
  }

  async function checkState() {
    await ops.exclusive(async () => {
      await resolveUncertain();
      keepFocus(heading);
    });
  }

  return (
    <section aria-labelledby="period-title" className={styles.panelCard}>
      <h2 id="period-title" ref={heading} tabIndex={-1} className={styles.sectionTitle}>
        Okres usługi
      </h2>
      <p className={styles.opsHint}>
        Ustaw okres widoczności publicznej strony firmy. Wpis nie potwierdza płatności; billing jest poza aplikacją.
      </p>
      <dl className={styles.statusList}>
        <div className={styles.statusRow}>
          <dt>Opłata</dt>
          <dd>
            {company.period.paidThrough
              ? `Do ${formatLocalDate(company.period.paidThrough)} włącznie${company.period.paidValid ? "" : " (wygasła)"}`
              : "Brak wpisanej opłaty"}
          </dd>
        </div>
        <div className={styles.statusRow}>
          <dt>Okres próbny</dt>
          <dd>
            {company.period.trialEndsAt
              ? `${company.period.trialValid ? "Trwa" : "Zakończony"}, do ${formatInstant(company.period.trialEndsAt)}`
              : company.period.trialGranted
                ? "Przyznany, start po rejestracji administratora"
                : "Nie przyznano"}
          </dd>
        </div>
      </dl>
      <form
        className={styles.opsForm}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <FormField
          id="paid-through"
          label="Opłacono do dnia włącznie"
          hint={
            purgeState(company) === "running"
              ? "Trwa trwałe usunięcie danych firmy. Okresu usługi nie można już zmienić."
              : company.archivedAt
              ? "Firma jest zarchiwizowana. Najpierw ją przywróć, potem zmień okres."
              : "Data końcowa jest wliczona (czas polski). Puste pole usuwa opłatę."
          }
          error={fieldError}
        >
          <TextInput
            type="date"
            value={draft}
            disabled={!!company.archivedAt}
            onChange={(event) => edit(event.target.value)}
          />
        </FormField>
        {dirty && !conflict && (
          <p className={styles.unsaved} role="status">
            <Clock size={16} aria-hidden="true" /> Niezapisana zmiana:{" "}
            {next ? `okres do ${formatLocalDate(next)} włącznie` : "usunięcie opłaty"}.
          </p>
        )}
        {effect && (
          <div className={`${styles.notice} ${styles.notice_warning}`} role="status">
            <CircleAlert size={20} aria-hidden="true" />
            <p>{effect}</p>
          </div>
        )}
        {conflict && (
          <div className={`${styles.notice} ${styles.notice_warning}`} role="alert">
            <CircleAlert size={20} aria-hidden="true" />
            <div>
              <p>
                Okres został w międzyczasie zmieniony przez inną sesję. Twoja data pozostaje w polu i nie została
                zapisana.
              </p>
              <Button
                variant="secondary"
                disabled={ops.busy}
                onClick={() => void ops.exclusive(async () => {
                  const fresh = await reload();
                  if (fresh) {
                    setConflict(false);
                    setConfirming(false);
                    eventKey.current = newIdempotencyKey();
                    setNotice({
                      tone: "warning",
                      text: `Aktualnie zapisano: ${fresh.period.paidThrough ? `do ${formatLocalDate(fresh.period.paidThrough)} włącznie` : "brak opłaty"}. Zapisz swoją datę ponownie, jeśli nadal ją chcesz.`,
                    });
                  } else setNotice({ tone: "warning", text: "Nie udało się wczytać aktualnego stanu. Spróbuj ponownie." });
                  keepFocus(heading);
                })}
              >
                Wczytaj aktualny stan
              </Button>
            </div>
          </div>
        )}
        <NoticeView notice={notice} />
        {!uncertain && !conflict && <StaleNotice ops={ops} heading={heading} />}
        <div className={styles.actionsRow}>
          <Button type="submit" loading={saving} loadingLabel="Zapisywanie" disabled={!dirty || conflict || ops.blocked}>
            {confirming ? "Potwierdź skrócenie" : "Zapisz zmiany"}
          </Button>
          {dirty && (
            <Button
              variant="secondary"
              onClick={() => {
                setDraft(server);
                setTouched(false);
                setConfirming(false);
                setConflict(false);
                setFieldError("");
                setNotice(null);
                setUncertain(false);
              }}
            >
              Anuluj
            </Button>
          )}
          {uncertain && (
            <Button variant="secondary" disabled={ops.busy} onClick={() => void checkState()}>
              Sprawdź stan
            </Button>
          )}
        </div>
      </form>
    </section>
  );
}

type ArchiveKind = "archive" | "restore" | "unlock";

const DIALOG_COPY: Record<ArchiveKind, { title: (name: string) => string; description: string; effects: string[]; action: string }> = {
  archive: {
    title: (name) => `Zarchiwizować firmę ${name}?`,
    description: "Archiwizacja odbiera dostęp, ale niczego nie usuwa.",
    effects: [
      "Administrator zostanie wylogowany, a jego sesje i niedokończone logowania MFA unieważnione.",
      "Administrator nie zaloguje się, dopóki nie przywrócisz firmy.",
      "Strona publiczna i adresy firmy zostaną wyłączone.",
      "Flota, zdjęcia, blokady, czat, ustawienia i okres usługi zostają zachowane; czat jest tylko do odczytu.",
      "Jako superadmin nadal edytujesz dane firmy.",
      "Dane firmy zostaną trwale usunięte 12 miesięcy po archiwizacji. Przywrócenie przed startem usuwania anuluje usunięcie; po starcie nie da się go cofnąć.",
    ],
    action: "Archiwizuj",
  },
  restore: {
    title: (name) => `Przywrócić firmę ${name}?`,
    description: "Przywrócenie oddaje wyłącznie logowanie administratora. Nie publikuje strony.",
    effects: [
      "Administrator zaloguje się od nowa z MFA; poprzednie sesje nie wracają.",
      "Strona publiczna pozostaje wyłączona do osobnego odblokowania i ważnej opłaty. Sam okres próbny nie wystarcza.",
      "Okres usługi, okres próbny i dane firmy nie zmieniają się.",
      "Jeśli usunięcie danych było zaplanowane, przywrócenie je anuluje. Po starcie usuwania przywrócenie nie jest możliwe.",
    ],
    action: "Przywróć",
  },
  unlock: {
    title: (name) => `Odblokować stronę publiczną firmy ${name}?`,
    description: "Odblokowanie jest osobnym krokiem po przywróceniu i wymaga ważnej opłaty.",
    effects: [
      "Strona stanie się widoczna publicznie, jeśli okres usługi, rejestracja i adres publiczny na to pozwalają.",
      "Okres usługi i konto administratora nie zmieniają się.",
    ],
    action: "Odblokuj stronę",
  },
};

const SUCCESS_TEXT: Record<ArchiveKind, string> = {
  archive: "Firma została zarchiwizowana. Dane są zachowane, a dostęp administratora i strona publiczna zostały wyłączone.",
  restore: "Firma została przywrócona. Poniżej widać rzeczywisty stan strony publicznej i dalsze kroki.",
  unlock: "Strona publiczna została odblokowana. Poniżej widać rzeczywisty stan publikacji.",
};

/** True when the read state shows the operation has taken effect. */
function applied(kind: ArchiveKind, company: CompanyCardData) {
  if (kind === "archive") return !!company.archivedAt;
  if (kind === "restore") return !company.archivedAt;
  return !company.publication.unlockRequired;
}

function ArchiveSection({ company, base, ops }: SectionProps) {
  const { reload } = ops;
  const busy = ops.running;
  const heading = useRef<HTMLHeadingElement>(null);
  const [dialog, setDialog] = useState<ArchiveKind | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [uncertainKind, setUncertainKind] = useState<ArchiveKind | null>(null);
  // One key per operation kind: after an uncertain archive the next "restore" must not reuse the archive key.
  const keys = useRef<Record<ArchiveKind, string>>({
    archive: newIdempotencyKey(),
    restore: newIdempotencyKey(),
    unlock: newIdempotencyKey(),
  });
  const sent = useRef<{ kind: ArchiveKind; version: number } | null>(null);
  const archived = !!company.archivedAt;
  const needsUnlock = !archived && company.publication.unlockRequired;
  // After the purge starts there is no way back: no restore (the API answers COMPANY_PURGED), no unlock.
  const irreversible = purgeState(company) === "running" || purgeState(company) === "done";

  /** After a lost or 5xx answer: read the company and report applied / not applied / changed elsewhere. */
  async function resolveUncertain(requestId?: string | null) {
    const attempt = sent.current;
    const fresh = attempt ? await reload() : null;
    if (!attempt || !fresh) {
      setUncertainKind(attempt?.kind ?? null);
      setNotice({
        tone: "warning",
        text: "Nie wiemy, czy operacja została zapisana, a odczyt stanu się nie udał. Sprawdź stan jeszcze raz.",
        requestId,
      });
      return;
    }
    setUncertainKind(null);
    if (applied(attempt.kind, fresh) && fresh.organizationVersion > attempt.version) {
      keys.current[attempt.kind] = newIdempotencyKey();
      setNotice({ tone: "success", text: `Operacja została zapisana. ${SUCCESS_TEXT[attempt.kind]}` });
    } else if (fresh.organizationVersion !== attempt.version) {
      keys.current[attempt.kind] = newIdempotencyKey();
      setNotice({
        tone: "warning",
        text: "Firma została zmieniona w innej sesji, a ta operacja nie została zapisana. Sprawdź aktualny stan i zdecyduj ponownie.",
      });
    } else {
      setNotice({
        tone: "warning",
        text: "Nie znaleziono zapisu tej operacji w aktualnym stanie. Możesz ją ponowić; użyjemy tego samego klucza, więc nie wykona się dwa razy.",
      });
    }
  }

  // The dialog stays open until the card shows the state after the operation: the next one cannot start earlier,
  // and focus returns to a button that is enabled again.
  async function run(kind: ArchiveKind) {
    await ops.exclusive(async () => {
      await send(kind);
      setDialog(null);
    });
  }

  async function send(kind: ArchiveKind) {
    setNotice(null);
    setUncertainKind(null);
    const path = kind === "unlock" ? "public-unlock" : kind;
    const version = company.organizationVersion;
    const result = await platformRequest(`${base}/${path}/`, {
      method: "POST",
      body: { expectedOrganizationVersion: version, eventKey: keys.current[kind] },
    });
    if (result.ok) {
      keys.current[kind] = newIdempotencyKey();
      // SUCCESS_TEXT points at the state below, which is true only after a successful read.
      setNotice({ tone: "success", text: (await reload()) ? SUCCESS_TEXT[kind] : "Operacja została zapisana." });
      return;
    }
    if (isUncertain(result)) {
      sent.current = { kind, version };
      await resolveUncertain(result.requestId);
      return;
    }
    keys.current[kind] = newIdempotencyKey();
    const next = (await reload()) ? " Odświeżyliśmy kartę; sprawdź stan i spróbuj ponownie." : "";
    setNotice(
      failureNotice(result, {
        PERIOD_VERSION_CONFLICT: `Okres usługi został zmieniony w innej sesji.${next}`,
        COMPANY_VERSION_CONFLICT: `Firma została zmieniona w innej sesji.${next}`,
        COMPANY_ALREADY_ARCHIVED: "Firma jest już zarchiwizowana.",
        COMPANY_NOT_ARCHIVED: "Firma nie jest zarchiwizowana.",
        COMPANY_PURGED: "Dane firmy zostały trwale usunięte 12 miesięcy po archiwizacji. Przywrócenie nie jest możliwe.",
        PERIOD_PAYMENT_REQUIRED: "Odblokowanie wymaga ważnej opłaty. Sam okres próbny nie wystarcza.",
        PERIOD_ARCHIVED: "Firma jest zarchiwizowana.",
        PUBLIC_RESTORE_NOT_LOCKED: "Strona nie wymaga już odblokowania.",
        EVENT_KEY_CONFLICT: "Ta operacja została już zapisana. Odśwież kartę firmy.",
      }),
    );
  }

  const copy = dialog ? DIALOG_COPY[dialog] : null;
  return (
    <section aria-labelledby="archive-title" className={styles.panelCard}>
      <h2 id="archive-title" ref={heading} tabIndex={-1} className={styles.sectionTitle}>
        Archiwum i publikacja
      </h2>
      <NoticeView notice={notice} />
      {uncertainKind && (
        <div className={styles.actionsRow}>
          <Button
            variant="secondary"
            disabled={ops.busy}
            onClick={() =>
              void ops.exclusive(async () => {
                await resolveUncertain();
                keepFocus(heading);
              })
            }
          >
            Sprawdź stan
          </Button>
        </div>
      )}
      {!uncertainKind && <StaleNotice ops={ops} heading={heading} />}

      <h3 className={styles.subTitle}>Dostęp do firmy</h3>
      <p className={styles.opsHint}>
        {irreversible
          ? "Firma jest zarchiwizowana: administrator nie może się zalogować, a strona publiczna jest wyłączona. Trwa trwałe usunięcie danych, więc firma nie przyjmuje zapisów."
          : archived
          ? "Firma jest zarchiwizowana: dane są zachowane, administrator nie może się zalogować, a strona publiczna jest wyłączona. Jako superadmin nadal edytujesz dane firmy."
          : "Archiwizacja zachowa dane, zablokuje logowanie administratora i wyłączy stronę publiczną. Nie usuwa firmy."}
      </p>
      {irreversible ? (
        <p className={styles.opsHint}>Przywrócenie firmy nie jest możliwe: trwałe usunięcie danych już się rozpoczęło.</p>
      ) : (
        <div className={styles.actionsRow}>
          <Button
            variant={archived ? "secondary" : "destructive"}
            icon={<Archive size={20} aria-hidden="true" />}
            disabled={ops.blocked}
            onClick={() => setDialog(archived ? "restore" : "archive")}
          >
            {archived ? "Przywróć firmę" : "Archiwizuj firmę"}
          </Button>
        </div>
      )}

      <h3 className={styles.subTitle}>Strona publiczna</h3>
      <dl className={styles.statusList}>
        <StatusRow
          label="Stan publiczny"
          ok={company.publication.visible}
          value={company.publication.visible ? "Widoczna" : "Wyłączona"}
          detail={visibilityReason(company)}
        />
      </dl>
      {needsUnlock && (
        <>
          <p className={styles.opsHint}>Przywrócenie nie publikuje strony. Dalsze kroki:</p>
          <ol className={styles.stepList}>
            <li>Administrator loguje się od nowa z MFA (poprzednie sesje nie wracają).</li>
            <li>
              {company.period.paidValid
                ? "Ważna opłata jest wpisana."
                : "Wpisz ważną opłatę w okresie usługi. Sam okres próbny nie wystarcza."}
            </li>
            <li>Odblokuj stronę publiczną przyciskiem poniżej.</li>
          </ol>
          <div className={styles.actionsRow}>
            <Button variant="secondary" onClick={() => setDialog("unlock")} disabled={!company.period.paidValid || ops.blocked}>
              Odblokuj stronę publiczną
            </Button>
          </div>
          {!company.period.paidValid && (
            <p className={styles.opsHint}>Odblokowanie jest wyłączone do wpisania ważnej opłaty.</p>
          )}
        </>
      )}
      {archived && !irreversible && <p className={styles.opsHint}>Odblokowanie strony jest osobnym krokiem po przywróceniu firmy.</p>}

      <Dialog
        open={dialog !== null}
        onOpenChange={(open) => !open && !busy && setDialog(null)}
        type={dialog === "archive" ? "destructive" : "confirm"}
        title={copy ? copy.title(company.name ?? "") : ""}
        description={copy?.description}
        primaryAction={{
          label: busy ? "Zapisywanie…" : (copy?.action ?? ""),
          onClick: () => dialog && void run(dialog),
          // Until the card is drawn with the new version, a click here would send the old one again.
          pending: busy,
        }}
        secondaryAction={{ label: "Anuluj", onClick: () => !busy && setDialog(null) }}
        fallbackFocus={heading}
      >
        {copy && (
          <ul className={styles.effectList}>
            {copy.effects.map((effect) => (
              <li key={effect}>{effect}</li>
            ))}
          </ul>
        )}
      </Dialog>
    </section>
  );
}

export { PeriodSection, ArchiveSection };
