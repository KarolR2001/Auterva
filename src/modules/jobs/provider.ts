import type { MailPayload } from "./outbox";
import type { MailProvider } from "./processor";

type Fetcher = (input: string, init: RequestInit) => Promise<Response>;

export function createResendProvider(apiKey: string, from: string, fetcher: Fetcher = fetch): MailProvider {
  if (!apiKey || !from || /[\r\n]/.test(from)) throw new Error("Invalid mail provider configuration");
  return { async send(mail: MailPayload, idempotencyKey: string) {
    const response = await fetcher("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json",
        "Idempotency-Key": idempotencyKey },
      body: JSON.stringify({ from, to: [mail.recipient], subject: mail.subject, text: mail.text }),
      signal: AbortSignal.timeout(10_000),
      cache: "no-store",
    });
    if (response.ok) {
      const body = await response.json().catch(() => null) as { id?: unknown } | null;
      return typeof body?.id === "string" && body.id.length > 0
        ? { kind: "accepted" as const, providerId: body.id } : { kind: "transient" as const };
    }
    // 409 can also mean a concurrent request with the same provider key. Retry only inside its 24h window.
    return response.status === 409 || response.status === 429 || response.status >= 500
      ? { kind: "transient" as const } : { kind: "permanent" as const };
  } };
}

/** Brevo's 30-minute deduplication returns an error, not the original message ID. */
export function createBrevoProvider(apiKey: string, senderEmail: string, fetcher: Fetcher = fetch): MailProvider {
  if (!apiKey || /[\r\n]/.test(apiKey) ||
      !/^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/.test(senderEmail))
    throw new Error("Invalid Brevo provider configuration");
  return { async send(mail: MailPayload, idempotencyKey: string) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(idempotencyKey))
      throw new Error("Invalid Brevo idempotency key");
    let response: Response;
    try {
      response = await fetcher("https://api.brevo.com/v3/smtp/email", {
        method: "POST",
        headers: { "api-key": apiKey, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ sender: { email: senderEmail },
          to: [{ email: mail.recipient, contactPixelTrackingConsent: false }],
          subject: mail.subject, textContent: mail.text,
          headers: { idempotencyKey } }),
        signal: AbortSignal.timeout(10_000), cache: "no-store",
      });
    } catch { return { kind: "uncertain" }; }
    if (response.status === 201) {
      const body = await response.json().catch(() => null) as { messageId?: unknown } | null;
      return typeof body?.messageId === "string" && body.messageId.length > 0
        ? { kind: "accepted", providerId: body.messageId } : { kind: "uncertain" };
    }
    if (response.status === 400) {
      const body = await response.json().catch(() => null) as { code?: unknown } | null;
      return body?.code === "duplicate_parameter" ? { kind: "uncertain" } : { kind: "permanent" };
    }
    return response.status >= 500 || response.status === 408 || response.status === 409 || response.status === 429 || response.ok
      ? { kind: "uncertain" } : { kind: "permanent" };
  } };
}

export function createLocalSinkProvider(): MailProvider {
  return { async send(_mail, idempotencyKey) { return { kind: "accepted", providerId: `sink:${idempotencyKey}` }; } };
}
