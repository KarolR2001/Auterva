import { createPrismaClient } from "../../../src/lib/prisma";
import { parseMailPayloadKey } from "../../../src/modules/jobs/config";
import { decryptMailPayload } from "../../../src/modules/jobs/outbox";

// Tylko próba zestawu na danych testowych: odczytuje link z kolejki, zanim worker „wyśle” go do atrapy poczty.
const recipient = process.argv[2];
if (!recipient?.endsWith("@example.test") || process.env.MAIL_PROVIDER !== "sink") throw new Error("Smoke fixture only");
const db = createPrismaClient(process.env.DATABASE_URL ?? "");
try {
  const jobs = await db.job.findMany({ where: { kind: "MAIL_INVITATION", status: "PENDING" }, orderBy: { createdAt: "desc" } });
  const key = parseMailPayloadKey(process.env.MAIL_PAYLOAD_KEY);
  const mail = jobs.map((job) => decryptMailPayload(job.payload, key)).find((payload) => payload.recipient === recipient);
  if (!mail) throw new Error("No pending invitation");
  process.stdout.write(`${mail.url}\n`);
} finally { await db.$disconnect(); }
