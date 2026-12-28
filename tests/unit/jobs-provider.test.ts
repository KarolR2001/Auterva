import { expect, test, vi } from "vitest";
import { createBrevoProvider, createResendProvider } from "../../src/modules/jobs/provider";

const mail = { kind: "MAIL_INVITATION" as const, scope: "COMPANY_ADMIN" as const, organizationId: "fixture-org", recipient: "qa@example.test",
  referenceId: "fixture", url: "https://admin.example.test/admin/zaproszenie/token", subject: "Test", text: "Test body" };

test("provider submits stable idempotency key and handles accepted response", async () => {
  const fetcher = vi.fn(async (input: string, init: RequestInit) => {
    expect(input).toBe("https://api.resend.com/emails");
    expect(init.method).toBe("POST");
    return new Response(JSON.stringify({ id: "email-one" }), { status: 200 });
  });
  const result = await createResendProvider("fixture-key", "Auterva <mail@example.test>", fetcher).send(mail, "job-one");
  expect(result).toEqual({ kind: "accepted", providerId: "email-one" });
  const [url, request] = fetcher.mock.calls[0]!;
  expect(url).toBe("https://api.resend.com/emails");
  expect(new Headers(request.headers).get("Idempotency-Key")).toBe("job-one");
  expect(JSON.parse(String(request.body))).toMatchObject({ to: ["qa@example.test"], subject: "Test", text: "Test body" });
});

test("uncertain response retries same key; invalid payload is terminal", async () => {
  const retry = createResendProvider("fixture-key", "mail@example.test", async () => new Response("{}", { status: 503 }));
  expect(await retry.send(mail, "job-one")).toEqual({ kind: "transient" });
  const invalid = createResendProvider("fixture-key", "mail@example.test", async () => new Response("{}", { status: 400 }));
  expect(await invalid.send(mail, "job-one")).toEqual({ kind: "permanent" });
});

const brevoKey = "a1b2c3d4-e5f6-4a1b-8c2d-3e4f5a6b7c8d";

test("Brevo sends a plain-text security message with JSON idempotency and tracking consent disabled", async () => {
  const fetcher = vi.fn(async (input: string, init: RequestInit) => {
    expect(input).toBe("https://api.brevo.com/v3/smtp/email");
    expect(init.method).toBe("POST");
    return new Response(JSON.stringify({ messageId: "<fixture@brevo.test>" }), { status: 201 });
  });
  const result = await createBrevoProvider("fixture-api-key", "no-reply@mail.example.test", fetcher).send(mail, brevoKey);
  expect(result).toEqual({ kind: "accepted", providerId: "<fixture@brevo.test>" });
  const [url, request] = fetcher.mock.calls[0]!;
  expect(url).toBe("https://api.brevo.com/v3/smtp/email");
  expect(request.method).toBe("POST");
  expect(new Headers(request.headers).get("api-key")).toBe("fixture-api-key");
  expect(new Headers(request.headers).get("Idempotency-Key")).toBeNull();
  expect(JSON.parse(String(request.body))).toEqual({
    sender: { email: "no-reply@mail.example.test" },
    to: [{ email: "qa@example.test", contactPixelTrackingConsent: false }],
    subject: "Test", textContent: "Test body", headers: { idempotencyKey: brevoKey },
  });
});

test("Brevo duplicate and ambiguous response do not count as acceptance", async () => {
  const duplicate = createBrevoProvider("fixture-api-key", "no-reply@mail.example.test", async () =>
    new Response(JSON.stringify({ code: "duplicate_parameter", message: "fixture" }), { status: 400 }));
  expect(await duplicate.send(mail, brevoKey)).toEqual({ kind: "uncertain" });
  const timeout = createBrevoProvider("fixture-api-key", "no-reply@mail.example.test", async () => {
    throw new Error("fixture network timeout");
  });
  expect(await timeout.send(mail, brevoKey)).toEqual({ kind: "uncertain" });
  for (const response of [new Response("{}", { status: 201 }), new Response("{}", { status: 429 }),
    new Response("{}", { status: 503 })]) {
    const provider = createBrevoProvider("fixture-api-key", "no-reply@mail.example.test", async () => response);
    expect(await provider.send(mail, brevoKey)).toEqual({ kind: "uncertain" });
  }
  const rejected = createBrevoProvider("fixture-api-key", "no-reply@mail.example.test", async () =>
    new Response(JSON.stringify({ code: "invalid_parameter" }), { status: 400 }));
  expect(await rejected.send(mail, brevoKey)).toEqual({ kind: "permanent" });
});

test("Brevo rejects an invalid sender or non-UUID provider key before network dispatch", async () => {
  expect(() => createBrevoProvider("fixture-api-key", "Name <mail@example.test>")).toThrow();
  const fetcher = vi.fn(async () => new Response("{}", { status: 201 }));
  const provider = createBrevoProvider("fixture-api-key", "no-reply@mail.example.test", fetcher);
  await expect(provider.send(mail, "not-a-uuid")).rejects.toThrow();
  expect(fetcher).not.toHaveBeenCalled();
});
