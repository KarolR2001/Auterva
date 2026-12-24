import { randomBytes, randomUUID } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import { expect, test, type Browser, type Locator, type Page, type Route } from "@playwright/test";
import sharp from "sharp";
import { createPrismaClient } from "../../src/lib/prisma";
import { availabilityToday, sqlDate } from "../../src/modules/availability/dates";
import { FIXTURE } from "../../scripts/fixture-ids";
import { ensureControlledSuperadminMfa, resetPlatformApiBudget, verifiedFixtureSession } from "../fixtures/verified-session";

// #494, #496: an element that gets the focus from a script (a heading, a result, a dialog) shows the ring of the project
// tokens, never the blue outline of the browser. #503: and the ring can be seen: whole, and at least 3:1 against what lies
// under it. CI runs Chromium; locally also in WebKit:
//   E2E_BROWSER=webkit pnpm test:e2e focus-ring --project=trusted-ingress
test.use({ browserName: process.env.E2E_BROWSER === "webkit" ? "webkit" : "chromium", actionTimeout: 15_000 });

const db = createPrismaClient(process.env.DATABASE_URL ?? "");
const [org, newOrg, car, cat, admin, ...images] = Array.from({ length: 7 }, () => randomUUID());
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
  // Without an administrator, so its card offers the invitation.
  await db.organization.create({ data: { id: newOrg, slug: `ring-${newOrg}`, name: `Firma Nowa ${tag}` } });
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
  // The last two give the lists of sessions something to end.
  for (const user of [FIXTURE.users[2], admin, admin, FIXTURE.users[2]]) sessions.push(await verifiedFixtureSession(db, user));
});
/** The pages opened here one after another would use up the reads of a minute; the panel then hides behind "Nie udało się sprawdzić dostępu". */
const resetBudgets = () => Promise.all([resetPlatformApiBudget(db, FIXTURE.users[2]), resetPlatformApiBudget(db, admin, org)]);
test.beforeEach(resetBudgets);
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

const luminance = (r: number, g: number, b: number) => [r, g, b].map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
  .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
const pixels = async (page: Page) => {
  const { data, info } = await sharp(await page.screenshot({ scale: "css" })).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  return { width: info.width, height: info.height, at: (x: number, y: number) => [...data.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3)] };
};

/** Compares the screen with and without the outline of the element: along each side the ring is 2 px of at least 3:1.
    A ring that is clipped, or as dark as its background, fails here although its computed style is right.
    #517: nothing is scrolled here, so a ring left outside the screen fails too. */
async function expectVisibleRing(target: Locator, sides = ["top", "right", "bottom", "left"]) {
  await expect(target).toHaveCSS("outline-style", "solid");
  await expect(target).toHaveCSS("outline-width", "2px");
  const page = target.page();
  const box = (await target.boundingBox())!;
  const drawn = await pixels(page);
  await target.evaluate((element) => element.style.setProperty("outline-color", "transparent", "important"));
  const bare = await pixels(page);
  await target.evaluate((element) => element.style.removeProperty("outline-color"));
  const seen = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= drawn.width || y >= drawn.height) return false;
    const [a, b] = [drawn, bare].map((image) => luminance(...image.at(x, y) as [number, number, number]) + 0.05);
    return Math.max(a, b) / Math.min(a, b) >= 3;
  };
  for (const side of sides) {
    const upright = side === "left" || side === "right";
    const [start, length, limit] = upright ? [box.y, box.height, drawn.height] : [box.x, box.width, drawn.width];
    const edge = Math.round({ top: box.y, bottom: box.y + box.height, left: box.x, right: box.x + box.width }[side]!);
    let whole = 0, all = 0;
    // The middle of the side: the corners are round.
    for (let along = Math.ceil(Math.max(0, start + length * 0.3)); along < Math.min(limit, start + length * 0.7); along += 1) {
      let depth = 0;
      for (let across = edge - 5; across < edge + 5; across += 1) if (upright ? seen(across, along) : seen(along, across)) depth += 1;
      all += 1;
      if (depth >= 2) whole += 1;
    }
    expect.soft(whole / all, `${side}: part of the side with the whole ring`).toBeGreaterThan(0.9);
  }
}
/** The focus after a key: the browser then shows it, also when a script gives it. */
async function keyFocus(target: Locator) {
  await target.page().keyboard.press("Tab");
  await target.focus();
  await expect(target).toBeFocused();
}

/** Gives the focus to every element of the page that can take it and returns those drawn with the outline of the browser or with none. */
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
      const { outlineStyle } = getComputedStyle(element);
      // #503: a control may leave the ring to the card around it, but somewhere it has to be.
      if (outlineStyle === "auto" || (outlineStyle === "none" && getComputedStyle(element.parentElement!).outlineStyle === "none")) found.push(`${element.tagName.toLowerCase()}#${element.id} ${element.className} „${(element.getAttribute("aria-label") ?? element.textContent ?? "").trim().slice(0, 40)}”`);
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

  test(`no element at ${width} px shows the outline of the browser, or none, when it gets the focus`, async ({ browser }) => {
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
        await resetBudgets();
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

// #503: the ring can be seen where it used to be clipped, as dark as its background, or switched off.
type Place = { name: string; widths: number[]; area: "public" | "marketing" | "platform" | "admin"; path: string; sides?: string[]; focus: (page: Page) => Promise<Locator> };
const activeTab = async (page: Page) => {
  const tab = page.getByRole("navigation", { name: "Sekcje ustawień" }).locator("[aria-current='page']");
  await keyFocus(tab);
  return tab;
};
const skipLink = async (page: Page) => {
  const link = page.getByRole("link", { name: "Przejdź do treści" });
  await keyFocus(link);
  return link;
};
const bottomItem = (position: "first" | "last") => async (page: Page) => {
  const item = page.getByRole("navigation", { name: "Nawigacja mobilna" }).locator("a, button")[position]();
  await keyFocus(item);
  return item;
};
const conversation = (page: Page) => page.getByRole("list", { name: "Lista rozmów" }).getByRole("button", { name: `Firma Obrysu ${tag}` });
const bulkTitle = (page: Page) => page.getByRole("heading", { name: "Blokada zbiorcza", level: 2 });
/** The focused box around a message. */
const messageBox = (page: Page, text: string) => page.locator("[tabindex='-1']:not(main)").filter({ hasText: text });

/** Answers the request after a delay; "lost" breaks the connection. */
const answer = (delay: number, reply: "lost" | Parameters<Route["fulfill"]>[0]) => async (route: Route) => {
  if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
  await (reply === "lost" ? route.abort() : route.fulfill(reply));
};
const endSession = (delay: number) => async (page: Page) => {
  await page.route("**/mfa/reauth/", answer(delay, { json: { proof: "a".repeat(64) } }));
  await page.route("**/sessions/end/", answer(delay, { json: { status: true, ended: 1 } }));
  await page.getByRole("button", { name: /Zakończ sesję:/ }).first().press("Enter");
  // #523: the view gives the focus to this field in the next frame. Without the wait the frame could fall between the focus
  // of the button and Enter below, and the key went to the field.
  await expect(page.locator("#end-code")).toBeFocused();
  await page.locator("#end-code").fill("123456");
  await page.getByRole("button", { name: "Zakończ tę sesję" }).press("Enter");
  return messageBox(page, "Zakończono 1 sesję.");
};
const invite = (delay: number, reply: Parameters<typeof answer>[1], message: string) => async (page: Page) => {
  await page.route("**/invitations/", answer(delay, reply));
  await page.getByRole("button", { name: "Wyślij zaproszenie" }).press("Enter");
  return messageBox(page, message);
};

const places: Place[] = [
  { name: "active settings tab, company", widths: [320, 390, 768], area: "admin", path: "/admin/ustawienia/", focus: activeTab },
  { name: "active settings tab, superadmin", widths: [320, 390, 768], area: "platform", path: `/firmy/${org}/ustawienia/`, focus: activeTab },
  { name: "skip link, company", widths: [390, 768, 1440], area: "admin", path: "/admin/", focus: skipLink },
  { name: "skip link, superadmin", widths: [390, 768, 1440], area: "platform", path: "/firmy/", focus: skipLink },
  { name: "first item of the bottom menu, company", widths: [320, 390], area: "admin", path: "/admin/", focus: bottomItem("first") },
  { name: "last item of the bottom menu, company", widths: [320, 390], area: "admin", path: "/admin/", focus: bottomItem("last") },
  { name: "first item of the bottom menu, superadmin", widths: [390], area: "platform", path: "/firmy/", focus: bottomItem("first") },
  { name: "last item of the bottom menu, superadmin", widths: [390], area: "platform", path: "/firmy/", focus: bottomItem("last") },
  { name: "conversation in the inbox", widths: [390, 1440], area: "platform", path: "/wiadomosci/", focus: async (page) => {
    await keyFocus(conversation(page));
    return conversation(page);
  } },
  { name: "title of the conversation", widths: [390, 1440], area: "platform", path: "/wiadomosci/", focus: async (page) => {
    await conversation(page).press("Enter");
    return page.getByRole("heading", { name: `Firma Obrysu ${tag}`, level: 2, exact: true });
  } },
  { name: "next month", widths: [320, 390, 1440], area: "public", path: `/pojazdy/atlas-${car}/`, focus: async (page) => {
    const next = page.getByRole("link", { name: "Następny miesiąc" });
    await keyFocus(next);
    return next;
  } },
  { name: "content of the Auterva page", widths: [390, 1440], area: "marketing", path: "/", sides: ["top"], focus: async (page) => {
    await page.getByRole("link", { name: "Przejdź do treści" }).press("Enter");
    return page.getByRole("main");
  } },
  { name: "title of the vehicle calendar", widths: [390, 1440], area: "admin", path: `/admin/pojazdy/${car}/kalendarz/`, focus: async (page) => {
    const title = page.getByRole("heading", { name: "Kalendarz pojazdu", level: 2 });
    await keyFocus(title);
    return title;
  } },
  { name: "title of the fleet calendar", widths: [390, 1440], area: "admin", path: "/admin/kalendarz/", focus: async (page) => {
    const title = page.getByRole("heading", { name: "Kalendarz floty", level: 2 });
    await keyFocus(title);
    return title;
  } },
  { name: "title of the bulk block", widths: [390, 1440], area: "admin", path: "/admin/kalendarz/", focus: async (page) => {
    await page.getByRole("button", { name: "Blokada zbiorcza" }).press("Enter");
    return bulkTitle(page);
  } },
  { name: "vehicles of the bulk block after its error list", widths: [390, 1440], area: "admin", path: "/admin/kalendarz/", focus: async (page) => {
    await page.getByRole("button", { name: "Blokada zbiorcza" }).press("Enter");
    await expect(page.getByRole("checkbox", { name: /Alfa Atlas/ })).toBeVisible();
    await page.getByRole("button", { name: "Sprawdź konflikty" }).press("Enter");
    await expect(page.locator("#bulk-summary")).toBeFocused();
    await page.getByRole("button", { name: "Pojazdy", exact: true }).press("Enter");
    return page.locator("#bulk-vehicles");
  } },
  { name: "error list of the settings", widths: [390, 1440], area: "platform", path: `/firmy/${org}/ustawienia/?sekcja=kontakt`, focus: async (page) => {
    await page.getByLabel("E-mail kontaktowy").fill("nie-email");
    await page.getByLabel("E-mail kontaktowy").press("Enter");
    return messageBox(page, "Popraw zaznaczone pola");
  } },
  // #517: from the button under the form, so the page has to scroll up.
  { name: "error list of the settings after the button", widths: [390, 1440], area: "platform", path: `/firmy/${org}/ustawienia/?sekcja=kontakt`, focus: async (page) => {
    await page.getByLabel("E-mail kontaktowy").fill("nie-email");
    await page.getByRole("button", { name: "Zapisz zmiany" }).press("Enter");
    return messageBox(page, "Popraw zaznaczone pola");
  } },
  { name: "error list of the settings from the server", widths: [390, 1440], area: "platform", path: `/firmy/${org}/ustawienia/?sekcja=kontakt`, focus: async (page) => {
    await page.route("**/settings/", (route) => (route.request().method() === "PATCH" ? route.fulfill({ status: 400, json: { fieldErrors: { email: "INVALID_EMAIL" } } }) : route.fallback()));
    await page.getByLabel("E-mail kontaktowy").fill("inny@example.test");
    await page.getByRole("button", { name: "Zapisz zmiany" }).press("Enter");
    return messageBox(page, "Popraw zaznaczone pola");
  } },
  { name: "conflict of the settings", widths: [390, 1440], area: "platform", path: `/firmy/${org}/ustawienia/?sekcja=kontakt`, focus: async (page) => {
    await page.route("**/settings/", (route) => (route.request().method() === "PATCH" ? route.fulfill({ status: 409, json: { code: "SETTINGS_VERSION_CONFLICT", currentVersion: 9 } }) : route.fallback()));
    await page.getByLabel("E-mail kontaktowy").fill("inny@example.test");
    await page.getByRole("button", { name: "Zapisz zmiany" }).press("Enter");
    return messageBox(page, "Dane zmienił ktoś inny");
  } },
  { name: "message of the new company form", widths: [390, 1440], area: "platform", path: "/firmy/nowa/", focus: async (page) => {
    await page.route("**/api/platform/companies/", (route) => route.abort());
    await page.getByLabel(/Nazwa firmy/).fill("Firma bez odpowiedzi");
    await page.getByLabel(/^E-mail administratora/).fill("ring-new@example.test");
    await page.getByLabel(/^Okres próbny/).press("Space");
    await page.getByRole("button", { name: "Zapisz firmę" }).first().press("Enter");
    return messageBox(page, "Nie udało się zapisać firmy.");
  } },
  { name: "message of the company card", widths: [390, 1440], area: "platform", path: `/firmy/${org}/`, focus: async (page) => {
    await page.route("**/domains/", (route) => (route.request().method() === "PUT" ? route.fulfill({ status: 429, json: {} }) : route.fallback()));
    await page.getByLabel(/Nazwa domeny/).fill("auta.example.test");
    await page.getByLabel(/Nazwa domeny/).press("Enter");
    const message = page.getByRole("region", { name: "Domena własna" }).locator("[tabindex='-1']");
    await expect(message).toBeFocused();
    return message;
  } },
  { name: "message of the sessions", widths: [390, 1440], area: "admin", path: "/admin/konto/sesje/", focus: endSession(0) },
  { name: "message of the external calendar", widths: [390, 1440], area: "admin", path: "/admin/ustawienia/kalendarz-zewnetrzny/", focus: async (page) => {
    await page.route("**/api/admin/calendar-feeds/", (route) => (route.request().method() === "POST" ? route.fulfill({ status: 409, json: { code: "FEED_LIMIT_REACHED" } }) : route.fallback()));
    await page.getByRole("button", { name: "Utwórz pierwszy adres" }).press("Enter");
    await page.getByLabel(/^Etykieta/).fill("Telefon");
    await page.getByRole("button", { name: "Utwórz adres" }).press("Enter");
    return messageBox(page, "Osiągnięto limit aktywnych adresów.");
  } },
  { name: "title of the changed external calendar", widths: [390, 1440], area: "admin", path: "/admin/ustawienia/kalendarz-zewnetrzny/", focus: async (page) => {
    // Several addresses, so the button lies below the first screen of a phone.
    await db.calendarFeedToken.createMany({ data: ["Telefon", "Biuro", "Laptop", "Tablet"].map((label, age) => ({ organizationId: org, createdByUserId: admin, label,
      tokenHash: randomBytes(32).toString("hex"), expiresAt: sqlDate(day(300)), createdAt: new Date(Date.now() - (3 - age) * 60_000) })) });
    await page.reload({ waitUntil: "networkidle" });
    await page.getByRole("button", { name: /^Obróć adres/ }).last().press("Enter");
    await page.getByRole("dialog").getByRole("button", { name: "Obróć adres" }).press("Enter");
    await expect(page.getByText(/^Adres „.*” został obrócony$/)).toBeVisible();
    await db.calendarFeedToken.deleteMany({ where: { organizationId: org } });
    return page.getByRole("heading", { name: "Adres kalendarza", exact: true });
  } },
  // #517: an answer that takes a moment. The next frame then often came before the message, and Safari left it above the screen.
  ...[30, 300].flatMap((delay): Place[] => [
    { name: `message of the sessions after ${delay} ms, company`, widths: [320, 390, 1440], area: "admin", path: "/admin/konto/sesje/", focus: endSession(delay) },
    { name: `message of the sessions after ${delay} ms, superadmin`, widths: [320, 390, 1440], area: "platform", path: "/konto/sesje/", focus: endSession(delay) },
    { name: `issued invitation after ${delay} ms`, widths: [320, 390, 1440], area: "platform", path: `/firmy/${newOrg}/`,
      focus: invite(delay, { status: 201, json: {} }, "Zaproszenie wydane i zapisane w kolejce.") },
    { name: `refused invitation after ${delay} ms`, widths: [320, 390, 1440], area: "platform", path: `/firmy/${newOrg}/`,
      focus: invite(delay, { status: 429, json: {} }, "Nie wykonano operacji.") },
    { name: `invitation without an answer after ${delay} ms`, widths: [320, 390, 1440], area: "platform", path: `/firmy/${newOrg}/`,
      focus: invite(delay, "lost", "Nie wiemy, czy zaproszenie zostało wydane.") },
    { name: `preview of the bulk block after ${delay} ms`, widths: [390, 1440], area: "admin", path: "/admin/kalendarz/", focus: async (page) => {
      await page.route("**/blocks/bulk/", answer(delay, { json: { dryRun: true, onConflict: "ABORT", wouldSave: [{ vehicleId: car }], rejected: [] } }));
      await page.getByRole("button", { name: "Blokada zbiorcza" }).press("Enter");
      await page.getByRole("checkbox", { name: /Alfa Atlas/ }).press("Space");
      await page.locator("#bulk-from").fill(day(5));
      await page.locator("#bulk-to").fill(day(6));
      await page.getByRole("button", { name: "Sprawdź konflikty" }).press("Enter");
      return messageBox(page, "Podgląd konfliktów");
    } },
    // The fields are off until the render after the answer, so a frame before it lost the focus in every engine.
    { name: `refused domain after ${delay} ms`, widths: [390, 1440], area: "platform", path: `/firmy/${newOrg}/`, focus: async (page) => {
      await page.route("**/domains/", (route) => (route.request().method() === "PUT" ? answer(delay, { status: 400, json: { code: "INVALID_HOSTNAME" } })(route) : route.fallback()));
      await page.getByLabel(/Nazwa domeny/).fill("auta.example.test");
      await page.getByRole("button", { name: "Dodaj domenę" }).press("Enter");
      return page.getByLabel(/Nazwa domeny/);
    } },
    { name: `refused name of the new company after ${delay} ms`, widths: [390, 1440], area: "platform", path: "/firmy/nowa/", focus: async (page) => {
      await page.route("**/api/platform/companies/", answer(delay, { status: 400, json: { fieldErrors: { name: "INVALID_CHARACTERS" } } }));
      await page.getByLabel(/Nazwa firmy/).fill("Firma z błędem");
      await page.getByLabel(/^E-mail administratora/).fill("ring-new@example.test");
      await page.getByLabel(/^Okres próbny/).press("Space");
      await page.getByRole("button", { name: "Zapisz firmę" }).last().press("Enter");
      return page.getByLabel(/Nazwa firmy/);
    } },
  ]),
];
for (const place of places) {
  test(`ring in full view: ${place.name} (#503)`, async ({ browser }) => {
    test.setTimeout(90_000);
    for (const width of place.widths) await test.step(`${width} px`, async () => {
      const page = await open(browser, width, place.area === "platform" ? "superadmin" : place.area === "admin" ? "admin" : undefined);
      await visit(page, place.area, place.path);
      const target = await place.focus(page);
      await expect(target).toBeFocused();
      await expectVisibleRing(target, place.sides);
      await page.context().close();
    });
  });
}

// #533: the answer of the server moves the focus of a user who waited, and leaves it to one who has gone elsewhere.
type Operation = { name: string; area: "platform" | "admin"; path: string; start: (page: Page) => Promise<Locator>; answered?: (page: Page) => Locator };
const wait = 700;
const slowly = (method: string, reply?: Parameters<Route["fulfill"]>[0]) => async (route: Route) => {
  if (route.request().method() !== method) return route.fallback();
  await new Promise((resolve) => setTimeout(resolve, wait));
  await (reply ? route.fulfill(reply) : route.continue());
};
const saveContact = (reply: Parameters<Route["fulfill"]>[0], message: string) => async (page: Page) => {
  await page.route("**/settings/", slowly("PATCH", reply));
  await page.getByLabel("E-mail kontaktowy").fill("inny@example.test");
  await page.getByRole("button", { name: "Zapisz zmiany" }).press("Enter");
  return messageBox(page, message);
};
const changeFeed = (method: string, url: string, open: RegExp, confirm: string) => async (page: Page) => {
  await db.calendarFeedToken.deleteMany({ where: { organizationId: org } });
  await db.calendarFeedToken.create({ data: { organizationId: org, createdByUserId: admin, label: "Telefon", tokenHash: randomBytes(32).toString("hex"), expiresAt: sqlDate(day(300)) } });
  await page.reload({ waitUntil: "networkidle" });
  await page.route(url, slowly(method));
  await page.getByRole("button", { name: open }).press("Enter");
  await page.getByRole("dialog").getByRole("button", { name: confirm }).press("Enter");
  await expect(page.getByRole("dialog")).toHaveCount(0);
};
const feeds = "/admin/ustawienia/kalendarz-zewnetrzny/";
const operations: Operation[] = [
  { name: "ended session", area: "admin", path: "/admin/konto/sesje/", start: endSession(wait) },
  { name: "issued invitation", area: "platform", path: `/firmy/${newOrg}/`, start: invite(wait, { status: 201, json: {} }, "Zaproszenie wydane i zapisane w kolejce.") },
  { name: "refused domain", area: "platform", path: `/firmy/${newOrg}/`, answered: (page) => page.locator("[aria-invalid='true']"), start: async (page) => {
    await page.route("**/domains/", slowly("PUT", { status: 400, json: { code: "INVALID_HOSTNAME" } }));
    await page.getByLabel(/Nazwa domeny/).fill("auta.example.test");
    await page.getByRole("button", { name: "Dodaj domenę" }).press("Enter");
    return page.getByLabel(/Nazwa domeny/);
  } },
  { name: "preview of the bulk block", area: "admin", path: "/admin/kalendarz/", start: async (page) => {
    await page.route("**/blocks/bulk/", slowly("POST", { json: { dryRun: true, onConflict: "ABORT", wouldSave: [{ vehicleId: car }], rejected: [] } }));
    await page.getByRole("button", { name: "Blokada zbiorcza" }).press("Enter");
    await page.getByRole("checkbox", { name: /Alfa Atlas/ }).press("Space");
    await page.locator("#bulk-from").fill(day(5));
    await page.locator("#bulk-to").fill(day(6));
    await page.getByRole("button", { name: "Sprawdź konflikty" }).press("Enter");
    return messageBox(page, "Podgląd konfliktów");
  } },
  // Both start in a window that closes, so the focus comes back to a button that is off by then.
  { name: "changed address of the external calendar", area: "admin", path: feeds, start: async (page) => {
    await changeFeed("POST", "**/calendar-feeds/*/rotate/", /^Obróć adres/, "Obróć adres")(page);
    return page.getByRole("heading", { name: "Adres kalendarza", exact: true });
  } },
  { name: "revoked address of the external calendar", area: "admin", path: feeds, start: async (page) => {
    await changeFeed("DELETE", "**/calendar-feeds/*/", /^Odwołaj adres/, "Odwołaj adres")(page);
    return messageBox(page, "Odwołano adres „Telefon”.");
  } },
  { name: "wrong field of the settings", area: "platform", path: `/firmy/${org}/ustawienia/?sekcja=kontakt`,
    start: saveContact({ status: 400, json: { fieldErrors: { email: "INVALID_EMAIL" } } }, "Popraw zaznaczone pola") },
  { name: "conflict of the settings", area: "platform", path: `/firmy/${org}/ustawienia/?sekcja=kontakt`,
    start: saveContact({ status: 409, json: { code: "SETTINGS_VERSION_CONFLICT", currentVersion: 9 } }, "Dane zmienił ktoś inny") },
  { name: "failed save of the settings", area: "platform", path: `/firmy/${org}/ustawienia/?sekcja=kontakt`,
    start: saveContact({ status: 500, json: {} }, "Nie udało się zapisać") },
  { name: "failed save of a vehicle", area: "admin", path: `/admin/pojazdy/${car}/`, start: async (page) => {
    await page.route(`**/vehicles/${car}/`, slowly("PATCH", { status: 500, json: {} }));
    await page.getByLabel("Marka").fill("Nowa marka");
    await page.getByRole("button", { name: "Zapisz zmiany" }).press("Enter");
    return messageBox(page, "Nie wiemy, czy zmiana została zapisana.");
  } },
  { name: "new company without an answer", area: "platform", path: "/firmy/nowa/", start: async (page) => {
    await page.route("**/api/platform/companies/", slowly("POST", { status: 500, json: {} }));
    await page.getByLabel(/Nazwa firmy/).fill("Firma bez odpowiedzi");
    await page.getByLabel(/^E-mail administratora/).fill("ring-new@example.test");
    await page.getByLabel(/^Okres próbny/).press("Space");
    await page.getByRole("button", { name: "Zapisz firmę" }).first().press("Enter");
    return messageBox(page, "Nie udało się zapisać firmy.");
  } },
];
for (const operation of operations) {
  test(`late answer, ${operation.name}: the focus goes to the result only when the user has waited (#533)`, async ({ browser }) => {
    test.setTimeout(60_000);
    for (const leaves of [false, true]) await test.step(leaves ? "the user has left" : "the user waits", async () => {
      const page = await open(browser, 390, operation.area === "platform" ? "superadmin" : "admin");
      await visit(page, operation.area, operation.path);
      const result = await operation.start(page);
      const answered = operation.answered?.(page) ?? result;
      await expect(answered, "the operation is still running").toHaveCount(0);
      const elsewhere = leaves ? await skipLink(page) : null;
      await expect(answered).toBeVisible();
      if (elsewhere) {
        // The focus would move in the render that shows the result, or right after it.
        await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 100))));
        await expect(elsewhere).toBeFocused();
      } else await expect(result).toBeFocused();
      await page.context().close();
    });
    await db.calendarFeedToken.deleteMany({ where: { organizationId: org } });
  });
}

test("a mouse press leaves the titles it gives the focus to without a ring (#503)", async ({ browser }) => {
  const inbox = await open(browser, 1440, "superadmin");
  await visit(inbox, "platform", "/wiadomosci/");
  await conversation(inbox).click();
  const title = inbox.getByRole("heading", { name: `Firma Obrysu ${tag}`, level: 2, exact: true });
  await expect(title).toBeFocused();
  await expect(title).toHaveCSS("outline-style", "none");
  await inbox.context().close();
  const calendar = await open(browser, 1440, "admin");
  await visit(calendar, "admin", "/admin/kalendarz/");
  await calendar.getByRole("button", { name: "Blokada zbiorcza" }).click();
  await expect(bulkTitle(calendar)).toBeFocused();
  await expect(bulkTitle(calendar)).toHaveCSS("outline-style", "none");
  await calendar.context().close();
});

test("period of a new company: one ring on the card, and a date field in the panel shows the ring, not a blue icon (#503)", async ({ browser }) => {
  for (const width of [390, 1440]) {
    const page = await open(browser, width, "superadmin");
    await visit(page, "platform", "/firmy/nowa/");
    const paid = page.getByLabel(/^Opłacony okres/);
    await paid.press("Space");
    await expect(paid).toHaveCSS("outline-style", "none");
    await expectVisibleRing(page.locator("label").filter({ has: paid }));
    // The period, then the parts of the date, then (Chromium) the calendar icon.
    const field = page.getByLabel("Opłacono do dnia włącznie");
    await page.keyboard.press("Tab");
    await expect(field).toBeFocused();
    await expectVisibleRing(field);
    if (test.info().project.use.browserName === "webkit" || process.env.E2E_BROWSER === "webkit") { await page.context().close(); continue; }
    // While the icon has the focus, the field is the active element but does not match :focus.
    const onIcon = () => field.evaluate((element) => document.activeElement === element && !element.matches(":focus"));
    for (let part = 0; part < 4 && !(await onIcon()); part += 1) await page.keyboard.press("Tab");
    expect(await onIcon(), "the calendar icon has the focus").toBe(true);
    // Only the end of the field with the icon: the text may have coloured edges (subpixel smoothing on Linux).
    const { x, y, width: wide, height } = (await field.boundingBox())!;
    const { data } = await sharp(await page.screenshot({ clip: { x: x + wide - 48, y, width: 48, height } })).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    let coloured = 0;
    for (let at = 0; at < data.length; at += 3) if (Math.max(data[at], data[at + 1], data[at + 2]) - Math.min(data[at], data[at + 1], data[at + 2]) > 24) coloured += 1;
    expect(coloured, "pixels outside the grey palette").toBe(0);
    await page.context().close();
  }
});

/** The tags of the elements with a ring: the field itself and everything around it. */
const rings = (input: Locator) => input.evaluate((element) => {
  const drawn: string[] = [];
  for (let at: Element | null = element; at; at = at.parentElement) if (getComputedStyle(at).outlineStyle !== "none") drawn.push(at.tagName);
  return drawn;
});

// #520: the ring belongs to the row, so the checkbox in it has none of its own.
test("rows of the bulk block show one ring, and only for the keyboard; checkboxes without such a row keep theirs (#520)", async ({ browser }) => {
  for (const width of [390, 1440]) {
    const page = await open(browser, width, "admin");
    await visit(page, "admin", "/admin/kalendarz/");
    await page.getByRole("button", { name: "Blokada zbiorcza" }).press("Enter");
    const vehicle = page.getByRole("checkbox", { name: /Alfa Atlas/ });
    const option = page.getByRole("radio", { name: /Wszystko albo nic/ });
    for (const [input, row] of [[vehicle, "LI"], [option, "LABEL"]] as const) {
      await keyFocus(input);
      expect.soft(await rings(input), `${row} at ${width} px, keyboard`).toEqual([row]);
      await expectVisibleRing(page.locator(row.toLowerCase()).filter({ has: input }).last());
    }
    await page.getByRole("heading", { name: "Blokada zbiorcza", level: 2 }).click();
    for (const input of [vehicle, option]) {
      await input.click();
      // Safari gives no focus to a pressed checkbox.
      if (process.env.E2E_BROWSER !== "webkit") await expect(input).toBeFocused();
      expect.soft(await rings(input), `${width} px, press`).toEqual([]);
    }
    await visit(page, "admin", `/admin/pojazdy/${car}/`);
    if (width < 1024) await page.locator("#section-publication-toggle").press("Enter");
    const featured = page.getByRole("checkbox", { name: "Wyróżnij na stronie głównej firmy" });
    await keyFocus(featured);
    await expectVisibleRing(featured);
    await visit(page, "admin", `/admin/pojazdy/${car}/kalendarz/`);
    await page.getByRole("button", { name: "Dodaj okres niedostępności" }).filter({ visible: true }).first().press("Enter");
    // The confirmation shows for a period that has already begun.
    for (const id of ["#bc-from", "#bc-to"]) await page.locator(id).fill(day(-1));
    const past = page.locator("#bc-ack");
    await keyFocus(past);
    await expectVisibleRing(past);
    await page.context().close();
  }
});

test("rows of the external calendar show one ring, whole, and only for the keyboard (#530)", async ({ browser }) => {
  // More vehicles than the list shows at once.
  const more = Array.from({ length: 12 }, (_, at) => ({ id: randomUUID(), at }));
  await db.vehicle.createMany({ data: more.map(({ id, at }) => ({ id, organizationId: org, slug: `row-${id}`, name: `Wiersz ${String(at).padStart(2, "0")}`, categoryId: cat, status: "PUBLISHED" as const, availableFrom: sqlDate(day(0)) })) });
  try {
    for (const width of [390, 1440]) {
      const page = await open(browser, width, "admin");
      await visit(page, "admin", "/admin/ustawienia/kalendarz-zewnetrzny/");
      await page.getByRole("button", { name: "Utwórz pierwszy adres" }).press("Enter");
      const option = page.getByRole("radio", { name: /Wybrane pojazdy/ });
      const fleet = page.getByRole("radio", { name: /Cała flota/ });
      await keyFocus(fleet);
      expect.soft(await rings(fleet), `option at ${width} px, Tab`).toEqual(["LABEL"]);
      // Safari does not match :focus-visible on an option reached with an arrow key.
      for (const [key, target] of [["ArrowDown", option], ["ArrowUp", fleet], ["ArrowDown", option]] as const) {
        await page.keyboard.press(key);
        await expect(target).toBeFocused();
        await expect(target).toBeChecked();
        await expect.soft.poll(() => rings(target), `option at ${width} px, ${key}`).toEqual(["LABEL"]);
        await expectVisibleRing(page.locator("label").filter({ has: target }));
      }
      const vehicles = page.getByRole("checkbox", { name: /Wiersz/ });
      await expect(vehicles).toHaveCount(more.length);
      for (const at of [0, more.length - 1]) {
        await keyFocus(vehicles.nth(at));
        expect.soft(await rings(vehicles.nth(at)), `vehicle ${at} at ${width} px, keyboard`).toEqual(["LI"]);
        // Only the page moves, never the list: Safari may leave the last pixels of the row below the window.
        await vehicles.nth(at).evaluate((element) => element.closest("ul")!.scrollIntoView({ block: "center" }));
        await expectVisibleRing(vehicles.nth(at).locator("xpath=ancestor::li"));
      }
      await page.getByText("Pojazdy opublikowane", { exact: true }).click();
      for (const input of [option, vehicles.first()]) {
        await input.click();
        // Safari gives no focus to a pressed checkbox.
        if (process.env.E2E_BROWSER !== "webkit") await expect(input).toBeFocused();
        expect.soft(await rings(input), `${width} px, press`).toEqual([]);
      }
      await page.context().close();
    }
  } finally {
    await db.vehicle.deleteMany({ where: { id: { in: more.map(({ id }) => id) } } });
  }
});
