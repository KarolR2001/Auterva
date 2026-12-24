import { randomUUID } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { createPrismaClient } from "../../src/lib/prisma";
import { availabilityToday, sqlDate } from "../../src/modules/availability/dates";
import { FIXTURE } from "../../scripts/fixture-ids";
import { ensureControlledSuperadminMfa, resetPlatformApiBudget, verifiedFixtureSession } from "../fixtures/verified-session";

// #494, #496: an element that gets the focus from a script (a heading, a result, a dialog) shows the ring of the project
// tokens, never the blue outline of the browser. CI runs Chromium; locally also in WebKit:
//   E2E_BROWSER=webkit pnpm test:e2e focus-ring --project=trusted-ingress
test.use({ browserName: process.env.E2E_BROWSER === "webkit" ? "webkit" : "chromium", actionTimeout: 15_000 });

const db = createPrismaClient(process.env.DATABASE_URL ?? "");
const [org, car, cat, admin, ...images] = Array.from({ length: 6 }, () => randomUUID());
const tag = org.slice(0, 8);
const host = (area: string) => `ring-${area}-${tag}.example.test`;
const day = (offset: number) => new Date(sqlDate(availabilityToday()).getTime() + offset * 86_400_000).toISOString().slice(0, 10);
const sessions: Awaited<ReturnType<typeof verifiedFixtureSession>>[] = [];
let proxy: Server;
let port = 0;

// WebKit has no host-resolver option, so both engines reach the test hosts through a small forward proxy to the ingress.
test.beforeAll(async ({}, info) => {
  port = Number(new URL(info.project.use.baseURL ?? "").port);
  proxy = createServer((incoming, outgoing) => {
    const url = new URL(incoming.url ?? "/", "http://invalid.example.test");
    if (!url.host.endsWith(`-${tag}.example.test:${port}`)) { outgoing.writeHead(502).end(); return; }
    incoming.pipe(httpRequest({ hostname: "127.0.0.1", port, method: incoming.method, path: url.pathname + url.search, headers: { ...incoming.headers, host: url.host } },
      (reply) => { outgoing.writeHead(reply.statusCode ?? 502, reply.headers); reply.pipe(outgoing); })
      .on("error", () => outgoing.destroy()));
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  await db.organization.create({ data: { id: org, slug: `ring-${org}`, name: `Firma Obrysu ${tag}`, firstAdminRegisteredAt: new Date() } });
  await db.serviceAccess.create({ data: { organizationId: org, paidThrough: sqlDate(day(30)) } });
  await db.siteSettings.create({ data: { organizationId: org, publicName: "Firma Obrysu", phone: "+48 600 000 222", whatsapp: "+48 600 000 333", email: "ring@example.test",
    contactChannel: "WHATSAPP", addressLine: "ul. Testowa 1", postalCode: "00-001", city: "Warszawa", privacyText: "Polityka.", termsText: "Regulamin." } });
  await db.hostMapping.createMany({ data: [
    { hostname: host("public"), organizationId: org, area: "COMPANY_PUBLIC", status: "ACTIVE" },
    { hostname: host("admin"), organizationId: org, area: "COMPANY_ADMIN", status: "ACTIVE" },
    { hostname: host("platform"), area: "PLATFORM", status: "ACTIVE" },
    { hostname: host("marketing"), area: "MARKETING", status: "ACTIVE" },
  ] });
  await db.vehicleCategory.create({ data: { id: cat, code: `ring-${tag}`, name: "Sedan" } });
  await db.vehicle.create({ data: { id: car, organizationId: org, slug: `atlas-${car}`, name: "Alfa Atlas", categoryId: cat, status: "PUBLISHED", availableFrom: sqlDate(day(0)) } });
  await db.vehicleImage.createMany({ data: images.map((id, position) => ({ id, organizationId: org, vehicleId: car, storageKey: `e2e/${id}`, mime: "image/avif",
    width: 1200, height: 800, bytes: 10, status: "READY" as const, position, isCover: position === 0, variants: { large: `e2e/${id}-l`, thumb: `e2e/${id}-t` } })) });
  await db.user.create({ data: { id: admin, name: "Ring admin", email: `ring-${tag}@example.test`, emailVerified: true, twoFactorEnabled: true, role: "ADMIN_FIRMY", organizationId: org } });
  const conversation = await db.conversation.create({ data: { organizationId: org, lastSeq: 1, activityAt: new Date() } });
  await db.chatMessage.create({ data: { organizationId: org, conversationId: conversation.id, senderId: admin, seq: 1, clientMessageId: randomUUID(), body: "Pytanie", createdAt: new Date() } });
  await ensureControlledSuperadminMfa(db, FIXTURE.users[2]);
  sessions.push(await verifiedFixtureSession(db, FIXTURE.users[2]), await verifiedFixtureSession(db, admin));
});
test.beforeEach(() => resetPlatformApiBudget(db, FIXTURE.users[2]));
test.afterAll(async () => {
  for (const session of sessions) await session.dispose();
  await db.chatMessage.deleteMany({ where: { organizationId: org } });
  await db.conversation.deleteMany({ where: { organizationId: org } });
  await db.$disconnect();
  await new Promise((resolve) => proxy.close(resolve));
});

async function open(browser: Browser, width: number, session?: "superadmin" | "admin"): Promise<Page> {
  const { port: proxyPort } = proxy.address() as { port: number };
  const context = await browser.newContext({ viewport: { width, height: width < 768 ? 844 : 1024 }, reducedMotion: "reduce", proxy: { server: `http://127.0.0.1:${proxyPort}` } });
  if (session) {
    const [name, value] = sessions[session === "admin" ? 1 : 0].cookie.split(/=(.*)/s);
    await context.addCookies([{ name, value, domain: host(session === "admin" ? "admin" : "platform"), path: "/" }]);
  }
  return context.newPage();
}
const visit = (page: Page, area: string, path: string) => page.goto(`http://${host(area)}:${port}${path}`, { waitUntil: "networkidle" });

/** The computed outline is the token ring: 2 px, solid, #151515. */
async function expectTokenRing(target: Locator, offset = "2px") {
  await expect(target).toBeFocused();
  await expect(target).toHaveCSS("outline-style", "solid");
  await expect(target).toHaveCSS("outline-width", "2px");
  await expect(target).toHaveCSS("outline-color", "rgb(21, 21, 21)");
  await expect(target).toHaveCSS("outline-offset", offset);
}

/** Gives the focus to every element of the page that can take it and returns those drawn with the outline of the browser. */
async function browserOutlines(page: Page) {
  await page.evaluate(() => document.querySelectorAll("details").forEach((details) => { details.open = true; }));
  await page.keyboard.press("Tab"); // The last input is the keyboard, so the browser shows the focus it gets from a script.
  return page.evaluate(() => {
    const found: string[] = [];
    let taken = 0;
    for (const element of document.querySelectorAll<HTMLElement>("a[href], button, input, select, textarea, summary, dialog, [tabindex]")) {
      element.focus({ preventScroll: true });
      if (document.activeElement !== element) continue;
      taken += 1;
      if (getComputedStyle(element).outlineStyle === "auto") found.push(`${element.tagName.toLowerCase()}#${element.id} ${element.className} „${(element.getAttribute("aria-label") ?? element.textContent ?? "").trim().slice(0, 40)}”`);
    }
    return { found, taken };
  });
}

for (const width of [390, 1440]) {
  test(`gallery at ${width} px: the full-screen window and the contact sheet show the token ring after the arrow keys (#494)`, async ({ browser }) => {
    const page = await open(browser, width);
    await visit(page, "public", `/pojazdy/atlas-${car}/`);
    await page.getByRole("button", { name: width < 768 ? "Powiększ" : "Zobacz wszystkie zdjęcia" }).click();
    const dialog = page.getByRole("dialog", { name: "Galeria: Alfa Atlas" });
    await dialog.getByRole("button", { name: "Następne zdjęcie" }).click();
    await expect(dialog.getByText("Zdjęcie 2 z 2")).toBeVisible();
    // Safari gives the focus of a pressed button to the window. A press on the counter does the same in every engine.
    await dialog.getByText("Zdjęcie 2 z 2").click();
    await page.keyboard.press("ArrowRight");
    await expect(dialog.getByText("Zdjęcie 1 z 2")).toBeVisible();
    // Drawn inside the light window: outside it would disappear on the dark backdrop.
    await expectTokenRing(dialog, "-2px");
    await page.keyboard.press("Escape");
    await page.locator("[class*='stickyAction']").getByRole("link", { name: "Skontaktuj się" }).click();
    const sheet = page.getByRole("dialog", { name: "Skontaktuj się" });
    await sheet.getByRole("heading", { name: "Skontaktuj się" }).click();
    await page.keyboard.press("ArrowRight");
    await expectTokenRing(sheet, "-2px");
    await page.context().close();
  });

  test(`company card at ${width} px: section headings show the token ring after a save with the keyboard (#496)`, async ({ browser }) => {
    await db.organization.update({ where: { id: org }, data: { publicRequiresPaid: true, publicUnlockRequired: true } });
    const page = await open(browser, width, "superadmin");
    await visit(page, "platform", `/firmy/${org}/`);
    await page.getByLabel("Opłacono do dnia włącznie").fill(day(width < 768 ? 60 : 61));
    await page.getByRole("region", { name: "Okres usługi" }).getByRole("button", { name: "Zapisz zmiany" }).press("Enter");
    await expect(page.getByText("Okres usługi został zapisany.")).toBeVisible();
    await expectTokenRing(page.getByRole("heading", { name: "Okres usługi", exact: true }));
    await page.getByRole("button", { name: "Odblokuj stronę publiczną" }).press("Enter");
    await page.getByRole("dialog").getByRole("button", { name: "Odblokuj stronę" }).press("Enter");
    await expect(page.getByText("Strona publiczna została odblokowana.")).toBeVisible();
    await expectTokenRing(page.getByRole("heading", { name: "Archiwum i publikacja" }));
    await page.context().close();
  });

  test(`no element at ${width} px shows the outline of the browser when it gets the focus`, async ({ browser }) => {
    test.setTimeout(300_000);
    const vehicle = `/pojazdy/atlas-${car}/`;
    const screens: ["public" | "marketing" | "platform" | "admin", string[]][] = [
      ["public", ["/", "/pojazdy/", vehicle, `/kontakt/?vehicle=atlas-${car}`, "/polityka-prywatnosci/", "/pojazdy/nie-ma/"]],
      ["marketing", ["/"]],
      ["platform", ["/firmy/", "/firmy/nowa/", `/firmy/${org}/`, `/firmy/${org}/pojazdy/`, `/firmy/${org}/pojazdy/${car}/`, `/firmy/${org}/ustawienia/`, `/firmy/${org}/logi/`,
        `/firmy/${org}/podglad/`, "/wiadomosci/", "/konto/", "/konto/sesje/"]],
      ["admin", ["/admin/", "/admin/pojazdy/", "/admin/pojazdy/nowy/", `/admin/pojazdy/${car}/`, `/admin/pojazdy/${car}/kalendarz/`, "/admin/kalendarz/", "/admin/logi/", "/admin/czat/",
        "/admin/ustawienia/", "/admin/ustawienia/kalendarz-zewnetrzny/", "/admin/konto/", "/admin/konto/sesje/", "/admin/usluga/"]],
    ];
    for (const [area, paths] of screens) {
      const page = await open(browser, width, area === "platform" ? "superadmin" : area === "admin" ? "admin" : undefined);
      for (const path of paths) {
        await resetPlatformApiBudget(db, FIXTURE.users[2]);
        await visit(page, area, path);
        const { found, taken } = await browserOutlines(page);
        expect.soft(taken, `${area} ${path}: elements that took the focus`).toBeGreaterThan(0);
        expect.soft(found, `${area} ${path}`).toEqual([]);
      }
      await page.context().close();
    }
    // Signed out: the headings of the login and reset pages get the focus after a step.
    const page = await open(browser, width);
    for (const [area, path] of [["platform", "/login/"], ["admin", "/admin/login/"], ["admin", "/admin/reset-hasla/"], ["admin", "/admin/zaproszenie/nieznany-token/"]]) {
      await visit(page, area, path);
      expect.soft((await browserOutlines(page)).found, `${area} ${path}`).toEqual([]);
    }
    await page.context().close();
  });
}
