import { pathToFileURL } from "node:url";
import { config as loadEnv } from "dotenv";
import type { PrismaClient } from "../src/generated/prisma/client";
import { normalizeHostname } from "../src/modules/tenancy/host-registry";
import { providerHostname, readProviderHostConfig, validProviderHostConfig,
  type ProviderHostConfig } from "../src/modules/tenancy/provider-hostnames";

// Operator step for D-26 (#152): activates PENDING PROVIDER hosts of existing companies whose hostname is
// the configured provider hostname for its area. Preview by default; writes only with --apply. Idempotent.
export type HostActivation = { hostname: string; area: string; organizationId: string };
export type HostActivationReport = { applied: boolean; toActivate: HostActivation[]; skipped: HostActivation[] };

export async function activateProviderHosts(db: PrismaClient,
  input: ProviderHostConfig & { apply: boolean },
): Promise<HostActivationReport> {
  if (!validProviderHostConfig(input)) {
    throw new Error("Provider host domains and prefixes must describe distinct hostname ranges");
  }
  const expected = (area: string, slug: string) => area === "COMPANY_ADMIN"
    ? providerHostname(slug, input.adminBaseDomain, input.adminHostPrefix)
    : providerHostname(slug, input.publicBaseDomain, input.publicHostPrefix);
  return db.$transaction(async (tx) => {
    const rows = await tx.hostMapping.findMany({ where: { status: "PENDING", kind: "PROVIDER",
      area: { in: ["COMPANY_ADMIN", "COMPANY_PUBLIC"] }, organizationId: { not: null },
      customDomain: null }, select: { id: true, hostname: true, area: true, organizationId: true,
      organization: { select: { slug: true } } }, orderBy: { hostname: "asc" } });
    const toActivate: (HostActivation & { id: string })[] = [];
    const skipped: HostActivation[] = [];
    for (const row of rows) {
      const entry = { id: row.id, hostname: row.hostname, area: row.area, organizationId: row.organizationId! };
      if (row.organization && normalizeHostname(row.hostname) === expected(row.area, row.organization.slug)
        && row.hostname === normalizeHostname(row.hostname)) toActivate.push(entry);
      else skipped.push({ hostname: row.hostname, area: row.area, organizationId: row.organizationId! });
    }
    if (input.apply && toActivate.length) {
      await tx.hostMapping.updateMany({ where: { id: { in: toActivate.map((h) => h.id) }, status: "PENDING" },
        data: { status: "ACTIVE", checkedAt: new Date() } });
    }
    return { applied: input.apply, skipped,
      toActivate: toActivate.map(({ hostname, area, organizationId }) => ({ hostname, area, organizationId })) };
  });
}

async function main() {
  loadEnv({ path: ".env.local", quiet: true });
  loadEnv({ path: ".env", quiet: true });
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== "--apply")) throw new Error("Only --apply is accepted");
  const { prisma } = await import("../src/lib/prisma");
  try {
    const report = await activateProviderHosts(prisma, { ...readProviderHostConfig(), apply: args.includes("--apply") });
    const line = (h: HostActivation) => `  ${h.hostname} (${h.area}, company ${h.organizationId})`;
    process.stdout.write(`${report.applied ? "Activated" : "Would activate (preview; use --apply)"}: ${report.toActivate.length}\n`
      + `${report.toActivate.map(line).join("\n")}${report.toActivate.length ? "\n" : ""}`
      + `Skipped (hostname does not match the provider configuration): ${report.skipped.length}\n`
      + `${report.skipped.map(line).join("\n")}${report.skipped.length ? "\n" : ""}`);
  } finally { await prisma.$disconnect(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    process.stderr.write(`Host activation failed: ${error instanceof Error ? error.message : "unknown error"}\n`);
    process.exitCode = 1;
  });
}
