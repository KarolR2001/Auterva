import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import type { Prisma, PrismaClient } from "../../src/generated/prisma/client";
import { createPrismaClient } from "../../src/lib/prisma";
import { enqueueMail } from "../../src/modules/jobs/outbox";
import { createBrevoProvider, createResendProvider } from "../../src/modules/jobs/provider";
import { processClaimedJob } from "../../src/modules/jobs/processor";
import { claimNextJob, quarantineMailJob, startMailAttempt } from "../../src/modules/jobs/queue";

const db = createPrismaClient(process.env.DATABASE_URL ?? "");
const key = randomBytes(32);
const baseTime = new Date("2026-10-26T10:00:00.000Z");
const organizations: string[] = [];
const requests: string[] = [];
let server: Server;
let providerUrl: string;
let reply: "accepted" | "duplicate" | "disconnect" = "accepted";

beforeAll(async () => {
  server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const parsed = JSON.parse(body) as { headers: { idempotencyKey: string } };
    requests.push(parsed.headers.idempotencyKey);
    if (reply === "disconnect") { request.socket.destroy(); return; }
    if (reply === "duplicate") {
      response.writeHead(400, { "Content-Type": "application/json" })
        .end(JSON.stringify({ code: "duplicate_parameter", message: "fixture" }));
      return;
    }
    response.writeHead(201, { "Content-Type": "application/json" }).end(JSON.stringify({ messageId: "<fixture@brevo.test>" }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture port");
  providerUrl = `http://127.0.0.1:${address.port}/v3/smtp/email`;
});

async function cleanup() {
  await db.job.deleteMany({ where: { organizationId: { in: organizations } } });
  await db.invitation.deleteMany({ where: { organizationId: { in: organizations } } });
  await db.user.deleteMany({ where: { organizationId: { in: organizations } } });
  await db.hostMapping.deleteMany({ where: { organizationId: { in: organizations } } });
  await db.organization.deleteMany({ where: { id: { in: organizations } } });
  organizations.length = 0;
}

afterEach(cleanup);

afterAll(async () => {
  await cleanup();
  await db.$disconnect();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function invitation(at = baseTime) {
  const organizationId = randomUUID();
  organizations.push(organizationId);
  const host = `admin-${organizationId}.example.test`;
  const recipient = `admin-${organizationId}@example.test`;
  const token = randomUUID();
  await db.organization.create({ data: { id: organizationId, slug: `brevo-${organizationId}` } });
  await db.hostMapping.create({ data: { organizationId, hostname: host, area: "COMPANY_ADMIN", status: "ACTIVE" } });
  await db.user.create({ data: { id: randomUUID(), organizationId, name: "Fixture admin", email: recipient,
    role: "ADMIN_FIRMY", emailVerified: false } });
  const row = await db.invitation.create({ data: { organizationId, recipientEmail: recipient, issuedHost: host,
    tokenHash: createHash("sha256").update(token).digest("hex"), issueKey: randomUUID(),
    issuedAt: at, expiresAt: new Date(at.getTime() + 7 * 24 * 60 * 60_000) } });
  const job = await db.$transaction((tx) => enqueueMail(tx, { kind: "MAIL_INVITATION", organizationId,
    recipient, referenceId: row.id, token, runAt: at }, key));
  return { job, row, recipient };
}

function brevo() {
  return createBrevoProvider("fixture-api-key", "no-reply@mail.example.test", (_url, init) => fetch(providerUrl, init));
}

function context(at: Date, recipient: string, provider = brevo(), deliveryPolicy: "single-attempt" | undefined = "single-attempt") {
  return { key, now: at, mode: "development" as const, allowedRecipients: new Set([recipient]),
    provider, deliveryPolicy };
}

test("Brevo 201 stores SENT only after receiving a message ID", async () => {
  reply = "accepted";
  const { job, row, recipient } = await invitation();
  const claim = await claimNextJob(db, baseTime, 30_000, true);
  expect(claim?.id).toBe(job.id);
  await processClaimedJob(db, claim!, context(baseTime, recipient));
  expect(await db.job.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
    status: "SENT", providerId: "<fixture@brevo.test>", attempts: 1,
  });
  expect(await db.invitation.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ deliveryStatus: "SENT" });
  expect(requests.filter((id) => id === job.id)).toHaveLength(1);
});

test.each(["duplicate", "disconnect"] as const)("Brevo %s leaves a terminal UNCERTAIN outcome", async (mode) => {
  reply = mode;
  const at = new Date(baseTime.getTime() + 60_000);
  const { job, row, recipient } = await invitation(at);
  const claim = await claimNextJob(db, at, 30_000, true);
  expect(claim?.id).toBe(job.id);
  await processClaimedJob(db, claim!, context(at, recipient));
  expect(await db.job.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
    status: "UNCERTAIN", errorCode: "MAIL_OUTCOME_UNKNOWN", attempts: 1,
  });
  expect(await db.invitation.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ deliveryStatus: "UNCERTAIN" });
  expect(await claimNextJob(db, new Date(at.getTime() + 60_000), 30_000, true)).toBeNull();
  expect(requests.filter((id) => id === job.id)).toHaveLength(1);
});

test.each([29 * 60_000 + 59_000, 30 * 60_000 + 1_000])(
  "Brevo restart after %i ms never replays an unconfirmed accepted request", async (elapsed) => {
    reply = "accepted";
    const at = new Date(baseTime.getTime() + 120_000);
    const { job, row, recipient } = await invitation(at);
    const first = await claimNextJob(db, at, 1_000, true);
    expect(first?.id).toBe(job.id);
    expect(await startMailAttempt(db, first!, at, "single-attempt")).toBe(true);
    expect(await brevo().send({ kind: "MAIL_INVITATION", scope: "COMPANY_ADMIN", organizationId: job.organizationId,
      recipient, referenceId: row.id, url: "https://example.test/fixture", subject: "fixture", text: "fixture" }, job.id))
      .toEqual({ kind: "accepted", providerId: "<fixture@brevo.test>" });
    const resumedAt = new Date(at.getTime() + elapsed);
    const recovered = await claimNextJob(db, resumedAt, 30_000, true);
    if (recovered) await processClaimedJob(db, recovered, context(resumedAt, recipient));
    expect(await db.job.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
      status: "UNCERTAIN", errorCode: "MAIL_OUTCOME_UNKNOWN",
    });
    expect(await db.invitation.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ deliveryStatus: "UNCERTAIN" });
    expect(requests.filter((id) => id === job.id)).toHaveLength(1);
  });

test("switching a crashed Brevo job to Resend cannot replay its one-time link", async () => {
  reply = "accepted";
  const at = new Date(baseTime.getTime() + 180_000);
  const { job, recipient } = await invitation(at);
  const first = await claimNextJob(db, at, 1_000, true);
  expect(first?.id).toBe(job.id);
  expect(await startMailAttempt(db, first!, at, "single-attempt")).toBe(true);
  const recoveredAt = new Date(at.getTime() + 2_000);
  const second = await claimNextJob(db, recoveredAt, 30_000, true);
  if (second) await processClaimedJob(db, second, { ...context(recoveredAt, recipient,
    createResendProvider("fixture-key", "mail@example.test", async () => {
      throw new Error("Resend must not receive a Brevo job");
    })), deliveryPolicy: undefined });
  expect(await db.job.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({ status: "UNCERTAIN" });
});

test("failed invitation reconciliation rolls back the Brevo UNCERTAIN status with the job", async () => {
  const at = new Date(baseTime.getTime() + 240_000);
  const { job, row } = await invitation(at);
  const claim = await claimNextJob(db, at, 30_000, true);
  expect(claim?.id).toBe(job.id);
  expect(await startMailAttempt(db, claim!, at, "single-attempt")).toBe(true);
  const failure = () => { throw new Error("fixture reconciliation interrupted"); };
  const interrupted = {
    job: db.job,
    $executeRaw: failure,
    $transaction: (run: (tx: Prisma.TransactionClient) => Promise<boolean>) => db.$transaction((tx) =>
      run({ job: tx.job, $executeRaw: failure } as unknown as Prisma.TransactionClient)),
  } as unknown as PrismaClient;
  await expect(quarantineMailJob(interrupted, claim!, at)).rejects.toThrow("fixture reconciliation interrupted");
  expect(await db.job.findUniqueOrThrow({ where: { id: job.id } })).toMatchObject({
    status: "RUNNING", errorCode: "MAIL_BREVO_ATTEMPT",
  });
  await quarantineMailJob(db, claim!, at);
  expect(await db.invitation.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ deliveryStatus: "UNCERTAIN" });
});
