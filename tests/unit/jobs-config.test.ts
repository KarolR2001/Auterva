import { expect, test } from "vitest";
import { getWorkerMailContext } from "../../src/modules/jobs/config";

const key = "1".repeat(64);
test("non-production worker fails closed without explicit controlled recipients", () => {
  expect(() => getWorkerMailContext({ MAIL_PAYLOAD_KEY: key, MAIL_ENVIRONMENT: "development", MAIL_PROVIDER: "sink" })).toThrow();
  expect(() => getWorkerMailContext({ MAIL_PAYLOAD_KEY: key, MAIL_ENVIRONMENT: "development", MAIL_PROVIDER: "sink",
    MAIL_ALLOWED_RECIPIENTS: "qa@example.test" })).not.toThrow();
});

test("production cannot use local sink or missing provider credentials", () => {
  expect(() => getWorkerMailContext({ MAIL_PAYLOAD_KEY: key, MAIL_ENVIRONMENT: "production", MAIL_PROVIDER: "sink" })).toThrow();
  expect(() => getWorkerMailContext({ MAIL_PAYLOAD_KEY: key, MAIL_ENVIRONMENT: "production", MAIL_PROVIDER: "resend" })).toThrow();
  expect(() => getWorkerMailContext({ MAIL_PAYLOAD_KEY: key, MAIL_ENVIRONMENT: "production", MAIL_PROVIDER: "brevo" })).toThrow();
});

test("Brevo selection retains non-production recipient allowlist and uses one-attempt safety", () => {
  const credentials = { BREVO_API_KEY: "fixture-key", MAIL_FROM: "no-reply@mail.example.test" };
  expect(() => getWorkerMailContext({ MAIL_PAYLOAD_KEY: key, MAIL_ENVIRONMENT: "staging", MAIL_PROVIDER: "brevo",
    ...credentials })).toThrow();
  const context = getWorkerMailContext({ MAIL_PAYLOAD_KEY: key, MAIL_ENVIRONMENT: "staging", MAIL_PROVIDER: "brevo",
    MAIL_ALLOWED_RECIPIENTS: "QA@example.test", ...credentials });
  expect(context.allowedRecipients.has("qa@example.test")).toBe(true);
  expect(context.deliveryPolicy).toBe("single-attempt");
  const resend = getWorkerMailContext({ MAIL_PAYLOAD_KEY: key, MAIL_ENVIRONMENT: "production", MAIL_PROVIDER: "resend",
    RESEND_API_KEY: "fixture-key", MAIL_FROM: "no-reply@mail.example.test" });
  expect(resend.deliveryPolicy).toBeUndefined();
});
