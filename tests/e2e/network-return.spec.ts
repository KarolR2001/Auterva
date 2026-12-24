import { randomUUID } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import { expect, test, type Browser, type Page } from "@playwright/test";
import { createPrismaClient } from "../../src/lib/prisma";
import { availabilityToday, sqlDate } from "../../src/modules/availability/dates";
import { FIXTURE } from "../../scripts/fixture-ids";
import { ensureControlledSuperadminMfa, resetPlatformApiBudget, verifiedFixtureSession } from "../fixtures/verified-session";

// #552: the return of the network never reloads a page, so the entries stay (FR-PWA-005).
// @serwist/next adds its script to every page of the production build, but only a secure context runs it: hence *.localhost.
// CI runs Chromium; for Safari: E2E_BROWSER=webkit pnpm test:e2e network-return --project=trusted-ingress
test.use({ browserName: process.env.E2E_BROWSER === "webkit" ? "webkit" : "chromium", actionTimeout: 15_000 });

const db = createPrismaClient(process.env.DATABASE_URL ?? "");
const [org, admin] = [randomUUID(), randomUUID()];
const tag = org.slice(0, 8);
type Area = "admin" | "platform" | "public";
const host = (area: Area) => `net-${area}-${tag}.localhost`;
const sessions: Awaited<ReturnType<typeof verifiedFixtureSession>>[] = [];
let proxy: Server;
let port = 0;

// Not every engine resolves *.localhost itself, so both reach the test hosts through a small forward proxy to the ingress.
test.beforeAll(async ({}, info) => {
  port = Number(new URL(info.project.use.baseURL ?? "").port);
  proxy = createServer((incoming, outgoing) => {
    const url = new URL(incoming.url ?? "/", "http://invalid.localhost");
    if (!url.host.endsWith(`-${tag}.localhost:${port}`)) { outgoing.writeHead(502).end(); return; }
    incoming.pipe(httpRequest({ hostname: "127.0.0.1", port, method: incoming.method, path: url.pathname + url.search, headers: { ...incoming.headers, host: url.host } },
      (reply) => { outgoing.writeHead(reply.statusCode ?? 502, reply.headers); reply.pipe(outgoing); })
      .on("error", () => outgoing.destroy()));
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const today = sqlDate(availabilityToday());
  await db.organization.create({ data: { id: org, slug: `net-${org}`, name: `Firma Sieci ${tag}`, firstAdminRegisteredAt: new Date() } });
  await db.serviceAccess.create({ data: { organizationId: org, paidThrough: new Date(today.getTime() + 30 * 86_400_000) } });
  await db.siteSettings.create({ data: { organizationId: org, publicName: `Firma Sieci ${tag}`, phone: "+48 600 000 552" } });
  await db.hostMapping.createMany({ data: [
    { hostname: host("admin"), organizationId: org, area: "COMPANY_ADMIN", status: "ACTIVE" },
    { hostname: host("public"), organizationId: org, area: "COMPANY_PUBLIC", status: "ACTIVE" },
    { hostname: host("platform"), area: "PLATFORM", status: "ACTIVE" },
  ] });
  await db.user.create({ data: { id: admin, name: "Net admin", email: `net-${tag}@example.test`, emailVerified: true, twoFactorEnabled: true, role: "ADMIN_FIRMY", organizationId: org } });
  await db.vehicle.create({ data: { organizationId: org, slug: `sieciowy-${tag}`, name: "Sieciowy Bus", status: "PUBLISHED", availableFrom: today } });
  await ensureControlledSuperadminMfa(db, FIXTURE.users[2]);
  await resetPlatformApiBudget(db, FIXTURE.users[2]);
});
test.afterAll(async () => {
  for (const session of sessions) await session.dispose();
  await db.vehicle.deleteMany({ where: { organizationId: org } });
  await db.user.deleteMany({ where: { id: admin } });
  await db.hostMapping.deleteMany({ where: { hostname: { in: [host("admin"), host("public"), host("platform")] } } });
  await db.siteSettings.deleteMany({ where: { organizationId: org } });
  await db.serviceAccess.deleteMany({ where: { organizationId: org } });
  await db.organization.deleteMany({ where: { id: org } });
  await db.$disconnect();
  await new Promise((resolve) => proxy.close(resolve));
});

async function open(browser: Browser, area: Area, path: string): Promise<Page> {
  const { port: proxyPort } = proxy.address() as { port: number };
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, proxy: { server: `http://127.0.0.1:${proxyPort}` } });
  if (area !== "public") {
    const session = await verifiedFixtureSession(db, area === "admin" ? admin : FIXTURE.users[2]);
    sessions.push(session);
    const [name, value] = session.cookie.split(/=(.*)/s);
    await context.addCookies([{ name, value, domain: host(area), path: "/" }]);
  }
  const page = await context.newPage();
  await page.goto(`http://${host(area)}:${port}${path}`, { waitUntil: "networkidle" });
  expect(await page.evaluate(() => isSecureContext && "serviceWorker" in navigator && typeof caches !== "undefined"), "the Serwist script runs here").toBe(true);
  return page;
}

/** Offline, `during`, online again: the document has to be the same one, and nobody is asked about leaving it. */
async function loseAndRegainNetwork(page: Page, during: () => Promise<void> = async () => undefined) {
  const leaving: string[] = [];
  page.on("dialog", (dialog) => { leaving.push(dialog.type()); void dialog.accept(); });
  page.on("request", (request) => { if (request.isNavigationRequest()) leaving.push(request.url()); });
  await page.evaluate(() => { (window as Window & { sameDocument?: boolean }).sameDocument = true; });
  await page.context().setOffline(true);
  await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
  await during();
  await page.context().setOffline(false);
  // Nothing marks a reload that does not happen; the old one started right after the event.
  await page.waitForTimeout(1_500);
  expect(leaving).toEqual([]);
  expect(await page.evaluate(() => [navigator.onLine, (window as Window & { sameDocument?: boolean }).sameDocument])).toEqual([true, true]);
}

test("vehicle form in the company panel keeps the entry, also behind the lost-access screen", async ({ browser }) => {
  const page = await open(browser, "admin", "/admin/pojazdy/nowy/");
  const name = page.getByLabel("Nazwa pojazdu");
  const lost = page.getByRole("heading", { name: "Nie udało się sprawdzić dostępu" });
  await name.fill("Niezapisany bus");
  await loseAndRegainNetwork(page, async () => {
    await expect(page.getByRole("status", { name: "Brak połączenia" })).toBeVisible();
    // The session check of a returning tab fails offline and covers the form; the network brings the form back by itself.
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(lost).toBeVisible();
  });
  await expect(lost).toHaveCount(0);
  await expect(page.getByRole("status", { name: "Brak połączenia" })).toHaveCount(0);
  await expect(name).toHaveValue("Niezapisany bus");
  await page.context().close();
});

test("domain field on the company card in the platform panel keeps the entry", async ({ browser }) => {
  const page = await open(browser, "platform", `/firmy/${org}/`);
  const domain = page.getByLabel(/^Nazwa domeny/);
  await domain.fill("wypozyczalnia.example.test");
  await loseAndRegainNetwork(page);
  await expect(domain).toHaveValue("wypozyczalnia.example.test");
  await page.context().close();
});

test("contact sheet of the public offer stays open with the message", async ({ browser }) => {
  const page = await open(browser, "public", `/pojazdy/sieciowy-${tag}/`);
  await page.getByRole("main").getByRole("link", { name: "Skontaktuj się" }).first().click();
  const sheet = page.getByRole("dialog", { name: "Skontaktuj się" });
  const message = sheet.getByLabel("Wiadomość do wypożyczalni");
  await message.fill("Moja własna wiadomość");
  await loseAndRegainNetwork(page);
  await expect(sheet).toBeVisible();
  await expect(message).toHaveValue("Moja własna wiadomość");
  await page.context().close();
});
