import { randomUUID } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { createPrismaClient } from "../../src/lib/prisma";
import { availabilityToday, sqlDate } from "../../src/modules/availability/dates";

// #488: focus after closing the gallery and the contact sheet, and after submitting a wrong date from another panel.
// #493: the filter panels of the catalogue, never two open at once.
// #492: the first press of the submit button straight from a date field, without leaving the field before.
// CI runs Chromium only, so the test takes away what Safari does not do on its own: a pressed button or link gets no
// focus, and the browser does not move focus to an invalid field. The page has to do both itself in every engine.
// Locally in WebKit, with nothing taken away (E2E_NATIVE=1):
//   E2E_BROWSER=webkit E2E_NATIVE=1 pnpm test:e2e public-focus-return --project=trusted-ingress
test.use({ browserName: process.env.E2E_BROWSER === "webkit" ? "webkit" : "chromium" });
const native = process.env.E2E_NATIVE === "1";

const db = createPrismaClient(process.env.DATABASE_URL ?? "");
const [org, car, cat, ...images] = Array.from({ length: 5 }, () => randomUUID());
const host = `focus-e2e-${org}.example.test`;
const slug = `atlas-${car}`;
let proxy: Server;
let origin = "";

// WebKit has no host-resolver option, so both engines reach the test host through a small forward proxy to the ingress.
test.beforeAll(async ({}, info) => {
  const port = Number(new URL(info.project.use.baseURL ?? "").port);
  origin = `http://${host}:${port}`;
  proxy = createServer((incoming, outgoing) => {
    const url = new URL(incoming.url ?? "/", origin);
    if (url.host !== `${host}:${port}`) { outgoing.writeHead(502).end(); return; }
    incoming.pipe(httpRequest({ hostname: "127.0.0.1", port, method: incoming.method, path: url.pathname + url.search, headers: { ...incoming.headers, host: url.host } },
      (reply) => { outgoing.writeHead(reply.statusCode ?? 502, reply.headers); reply.pipe(outgoing); })
      .on("error", () => outgoing.destroy()));
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const now = new Date();
  const from = sqlDate(availabilityToday());
  await db.organization.create({ data: { id: org, slug: `focus-e2e-${org}`, name: "Firma Fokusu E2E", firstAdminRegisteredAt: now } });
  await db.serviceAccess.create({ data: { organizationId: org, trialGranted: true, trialStartedAt: now, trialEndsAt: new Date(now.getTime() + 336 * 3_600_000) } });
  await db.siteSettings.create({ data: { organizationId: org, publicName: "Firma Fokusu E2E", phone: "+48 600 000 222" } });
  await db.hostMapping.create({ data: { hostname: host, organizationId: org, area: "COMPANY_PUBLIC", status: "ACTIVE" } });
  await db.vehicleCategory.create({ data: { id: cat, code: `foc-${cat.slice(0, 8)}`, name: "Sedan" } });
  await db.vehicle.create({ data: { id: car, organizationId: org, slug, name: "Alfa Atlas", categoryId: cat, status: "PUBLISHED", availableFrom: from } });
  await db.vehicleImage.createMany({ data: images.map((id, position) => ({ id, organizationId: org, vehicleId: car, storageKey: `e2e/${id}`, mime: "image/avif",
    width: 1200, height: 800, bytes: 10, status: "READY" as const, position, isCover: position === 0, variants: { large: `e2e/${id}-l`, thumb: `e2e/${id}-t` } })) });
});
test.afterAll(async () => {
  await db.vehicleImage.deleteMany({ where: { organizationId: org } });
  await db.vehicle.deleteMany({ where: { organizationId: org } });
  await db.vehicleCategory.deleteMany({ where: { id: cat } });
  await db.hostMapping.deleteMany({ where: { organizationId: org } });
  await db.siteSettings.deleteMany({ where: { organizationId: org } });
  await db.serviceAccess.deleteMany({ where: { organizationId: org } });
  await db.organization.deleteMany({ where: { id: org } });
  await db.$disconnect();
  await new Promise((resolve) => proxy.close(resolve));
});

async function open(browser: Browser, width: number, path: string, untouched = native): Promise<Page> {
  const { port } = proxy.address() as { port: number };
  const context = await browser.newContext({ viewport: { width, height: width < 768 ? 844 : 1024 }, hasTouch: width < 768, proxy: { server: `http://127.0.0.1:${port}` } });
  const page = await context.newPage();
  if (!untouched) await page.addInitScript(() => {
    window.addEventListener("mousedown", (event) => { if ((event.target as Element).closest("button, a")) event.preventDefault(); }, true);
    window.addEventListener("invalid", (event) => event.preventDefault(), true);
  });
  await page.goto(`${origin}${path}`, { waitUntil: "networkidle" });
  return page;
}

for (const width of [390, 1440]) {
  const press = (target: Locator) => (width < 768 ? target.tap() : target.click());
  const views = [
    { name: "gallery", dialog: "Galeria: Alfa Atlas", close: "Zamknij galerię", opener: (page: Page) => page.getByRole("button", { name: width < 768 ? "Powiększ" : "Zobacz wszystkie zdjęcia" }) },
    { name: "contact sheet (check panel)", dialog: "Skontaktuj się", close: "Zamknij", opener: (page: Page) => page.locator("section[aria-labelledby='check-title']").getByRole("link", { name: "Skontaktuj się" }) },
    { name: "contact sheet (page action)", dialog: "Skontaktuj się", close: "Zamknij", opener: (page: Page) => page.locator("[class*='stickyAction']").getByRole("link", { name: "Skontaktuj się" }) },
  ];
  for (const view of views) {
    test(`${view.name} at ${width} px returns focus to its opener after a press, without scrolling`, async ({ browser }) => {
      const page = await open(browser, width, `/pojazdy/${slug}/`);
      const opener = view.opener(page);
      const dialog = page.getByRole("dialog", { name: view.dialog });
      for (const how of ["button", "Escape", "keyboard only"]) {
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await opener.scrollIntoViewIfNeeded();
        if (how === "keyboard only") await opener.press("Enter");
        else await press(opener);
        await expect(dialog).toBeVisible();
        const scroll = await page.evaluate(() => window.scrollY);
        if (how === "button") await press(dialog.getByRole("button", { name: view.close, exact: true }));
        else await page.keyboard.press("Escape");
        await expect(dialog).toHaveCount(0);
        await expect(opener).toBeFocused();
        expect(await page.evaluate(() => window.scrollY)).toBe(scroll);
      }
      await page.context().close();
    });
  }

  test(`catalogue at ${width} px: the first submit with one date focuses the field in the panel that was closed`, async ({ browser }) => {
    const page = await open(browser, width, "/pojazdy/");
    const field = page.getByRole("textbox", { name: width < 768 ? "Termin od — do" : "Do", exact: true });
    await press(page.locator("summary").filter({ hasText: /^Wybierz termin$/ }));
    await page.getByRole("textbox", { name: width < 768 ? "Termin od — do" : "Od", exact: true }).fill("01.01.2090");
    await press(page.locator("summary").filter({ hasText: /^Filtry/ }));
    await expect(field).toBeHidden();
    await press(page.getByRole("button", { name: "Zastosuj" }));
    await expect(field).toBeVisible();
    await expect(field).toBeFocused();
    await expect(page.locator("#filter-range-error")).toBeVisible();
    await page.context().close();
  });

  test(`catalogue at ${width} px: opening a filter panel closes the other one at the same moment`, async ({ browser }) => {
    const page = await open(browser, width, "/pojazdy/");
    const openPanels = page.locator("#catalog-filters details[open]");
    // Every change of a panel is recorded before the browser can paint it, so two open panels cannot slip by unseen (#493).
    await page.evaluate(() => {
      const record: string[][] = [];
      Object.assign(window, { panelRecord: record });
      new MutationObserver(() => record.push([...document.querySelectorAll("#catalog-filters details[open] > summary")].map((summary) => summary.textContent ?? "")))
        .observe(document.getElementById("catalog-filters")!, { subtree: true, attributeFilter: ["open"] });
    });
    const dates = page.locator("summary").filter({ hasText: /^Wybierz termin$/ });
    const filters = page.locator("summary").filter({ hasText: /^Filtry/ });
    await press(dates);
    await page.getByRole("textbox", { name: width < 768 ? "Termin od — do" : "Od", exact: true }).fill("01.01.2090");
    await press(filters);
    await expect(openPanels).toContainText(["Filtry"]);
    // A rejected field opens its own panel.
    await press(page.getByRole("button", { name: "Zastosuj" }));
    await expect(openPanels).toContainText(["Wybierz termin"]);
    await press(filters);
    await expect(openPanels).toContainText(["Filtry"]);
    // So does the in-page link „Zmień termin”.
    await page.evaluate(() => { window.location.hash = "#catalog-filters"; });
    await expect(openPanels).toContainText(["Wybierz termin"]);
    expect(await page.evaluate(() => (window as unknown as { panelRecord: string[][] }).panelRecord))
      .toEqual([["Wybierz termin"], ["Filtry"], ["Wybierz termin"], ["Filtry"], ["Wybierz termin"]]);
    await page.context().close();
  });

  // In the catalogue one date is missing, so „Do” is wrong from 768 px; on the home page „Od” has no year.
  for (const { view, path, submit, date, wrong } of [
    { view: "catalogue", path: "/pojazdy/", submit: "Zastosuj", date: "01.01.2090", wrong: "Do" },
    { view: "home", path: "/", submit: "Sprawdź", date: "01.01", wrong: "Od" },
  ]) {
    test(`${view} at ${width} px: the first press of „${submit}” straight from the date field checks the form`, async ({ browser }) => {
      // Nothing taken away here: the press itself has to take the focus from the field, as it does in every browser.
      const page = await open(browser, width, path, true);
      const field = page.getByRole("textbox", { name: width < 768 ? "Termin od — do" : wrong, exact: true });
      const typed = page.getByRole("textbox", { name: width < 768 ? "Termin od — do" : "Od", exact: true });
      const button = page.getByRole("button", { name: submit, exact: true });
      const error = page.locator("#filter-range-error");
      if (view === "catalogue") await press(page.locator("summary").filter({ hasText: /^Wybierz termin$/ }));
      await typed.click();
      await page.keyboard.type(date);
      await expect(typed).toBeFocused();
      await expect(error).toHaveCount(0);
      // What each step of the press lands on: a button that moved away in between gets no `mouseup` and no `click`.
      await button.evaluate((element) => {
        const steps: string[] = [];
        Object.assign(window, { pressSteps: steps });
        for (const type of ["mousedown", "mouseup", "click"]) window.addEventListener(type, (event) => steps.push(`${type} ${event.target === element ? "on" : "off"} the button`), true);
        window.addEventListener("invalid", () => { if (!steps.includes("invalid")) steps.push("invalid"); }, true);
      });
      // Near the top edge, where a button that moves down during the press is missed at every width.
      const position = { x: 40, y: 6 };
      await (width < 768 ? button.tap({ position }) : button.click({ position }));
      await expect(error).toBeVisible();
      expect(await page.evaluate(() => (window as unknown as { pressSteps: string[] }).pressSteps))
        .toEqual(["mousedown on the button", "mouseup on the button", "click on the button", "invalid"]);
      await expect(field).toBeFocused();
      await page.context().close();
    });
  }

  test(`catalogue at ${width} px: leaving a wrong date by a press elsewhere or by Tab still shows the message`, async ({ browser }) => {
    const page = await open(browser, width, "/pojazdy/", true);
    const typed = page.getByRole("textbox", { name: width < 768 ? "Termin od — do" : "Od", exact: true });
    for (const leave of ["press", "Tab"]) {
      await page.reload({ waitUntil: "networkidle" });
      await press(page.locator("summary").filter({ hasText: /^Wybierz termin$/ }));
      await typed.fill("01.01.2090");
      await expect(page.locator("#filter-range-error")).toHaveCount(0);
      if (leave === "press") await press(page.getByText("Terminem jest zakres od 1 do 365 dni."));
      else await page.keyboard.press("Tab");
      await expect(page.locator("#filter-range-error")).toBeVisible();
    }
    await page.context().close();
  });

  // The browser may never report the release (a native menu can take it), so the next key has to end the press.
  for (const { where, target } of [
    { where: "in the field", target: (page: Page) => page.getByRole("textbox", { name: width < 768 ? "Termin od — do" : "Od", exact: true }) },
    { where: "elsewhere", target: (page: Page) => page.getByText("Terminem jest zakres od 1 do 365 dni.") },
  ]) {
    test(`catalogue at ${width} px: Tab after a press ${where} without a release still shows the message`, async ({ browser }) => {
      const page = await open(browser, width, "/pojazdy/", true);
      const error = page.locator("#filter-range-error");
      await press(page.locator("summary").filter({ hasText: /^Wybierz termin$/ }));
      await page.getByRole("textbox", { name: width < 768 ? "Termin od — do" : "Od", exact: true }).fill("01.01.2090");
      await target(page).hover();
      await page.mouse.down();
      await expect(error).toHaveCount(0);
      await page.keyboard.press("Tab");
      await expect(error).toBeVisible();
      await page.context().close();
    });
  }
}
