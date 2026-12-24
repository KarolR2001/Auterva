import { randomBytes, randomUUID } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import { expect, test, type Browser, type Locator, type Page } from "@playwright/test";
import { createPrismaClient } from "../../src/lib/prisma";
import { availabilityToday, sqlDate } from "../../src/modules/availability/dates";
import { FIXTURE } from "../../scripts/fixture-ids";
import { ensureControlledSuperadminMfa, resetPlatformApiBudget, verifiedFixtureSession } from "../fixtures/verified-session";

// #497: every window built on the shared Dialog gives the focus back to the control that opened it. Safari does not focus
// a pressed button: the focus goes to the nearest focusable ancestor. CI runs Chromium, so there every test runs twice, as
// it is and with presses that move the focus like in Safari. In WebKit nothing is simulated:
//   E2E_BROWSER=webkit pnpm test:e2e dialog-focus-return --project=trusted-ingress
const webkit = process.env.E2E_BROWSER === "webkit";
test.use({ browserName: webkit ? "webkit" : "chromium", actionTimeout: 15_000 });

const db = createPrismaClient(process.env.DATABASE_URL ?? "");
const [org, car, hidden, cat, admin, ...images] = Array.from({ length: 7 }, () => randomUUID());
const tag = org.slice(0, 8);
const host = (area: string) => `dialog-${area}-${tag}.example.test`;
const day = (offset: number) => sqlDate(new Date(sqlDate(availabilityToday()).getTime() + offset * 86_400_000).toISOString().slice(0, 10));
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
  await db.organization.create({ data: { id: org, slug: `dialog-${org}`, name: `Firma Okien ${tag}`, firstAdminRegisteredAt: new Date() } });
  await db.serviceAccess.create({ data: { organizationId: org, paidThrough: day(30) } });
  await db.hostMapping.createMany({ data: [
    { hostname: host("admin"), organizationId: org, area: "COMPANY_ADMIN", status: "ACTIVE" },
    { hostname: host("platform"), area: "PLATFORM", status: "ACTIVE" },
  ] });
  await db.vehicleCategory.create({ data: { id: cat, code: `dlg-${tag}`, name: "Sedan" } });
  const vehicle = { organizationId: org, categoryId: cat, availableFrom: day(0), shortDescription: "Krótki opis.", description: "Opis pojazdu.", seats: 5 };
  await db.vehicle.createMany({ data: [
    { ...vehicle, id: car, slug: `atlas-${car}`, name: "Alfa Atlas", status: "PUBLISHED" },
    { ...vehicle, id: hidden, slug: `beta-${hidden}`, name: "Beta Brisa", status: "UNPUBLISHED" },
  ] });
  await db.vehicleImage.createMany({ data: images.map((id, position) => ({ id, organizationId: org, vehicleId: position ? hidden : car, storageKey: `e2e/${id}`, mime: "image/avif",
    width: 1200, height: 800, bytes: 10, status: "READY" as const, position: 0, isCover: true, variants: { large: `e2e/${id}-l`, thumb: `e2e/${id}-t` } })) });
  await db.availabilityBlock.create({ data: { organizationId: org, vehicleId: car, from: day(0), to: day(1) } });
  await db.user.create({ data: { id: admin, name: "Dialog admin", email: `dialog-${tag}@example.test`, emailVerified: true, twoFactorEnabled: true, role: "ADMIN_FIRMY", organizationId: org } });
  await db.calendarFeedToken.create({ data: { organizationId: org, createdByUserId: admin, label: "Telefon", tokenHash: randomBytes(32).toString("hex"), expiresAt: day(300) } });
  await ensureControlledSuperadminMfa(db, FIXTURE.users[2]);
  sessions.push(await verifiedFixtureSession(db, FIXTURE.users[2]), await verifiedFixtureSession(db, admin));
});
test.beforeEach(() => resetPlatformApiBudget(db, FIXTURE.users[2]));
test.afterAll(async () => {
  for (const session of sessions) await session.dispose();
  await db.$disconnect();
  await new Promise((resolve) => proxy.close(resolve));
});

/** A published vehicle of its own, for the tests that change its status. */
async function addVehicle(): Promise<string> {
  const id = randomUUID();
  await db.vehicle.create({ data: { id, organizationId: org, categoryId: cat, slug: `gama-${id}`, name: "Gama Gala", status: "PUBLISHED",
    availableFrom: day(0), shortDescription: "Krótki opis.", description: "Opis pojazdu.", seats: 5 } });
  await db.vehicleImage.create({ data: { organizationId: org, vehicleId: id, storageKey: `e2e/${id}`, mime: "image/avif",
    width: 1200, height: 800, bytes: 10, status: "READY", position: 0, isCover: true, variants: { large: `e2e/${id}-l`, thumb: `e2e/${id}-t` } } });
  return id;
}

async function open(browser: Browser, width: number, area: "admin" | "platform", path: string, safari: boolean): Promise<Page> {
  const { port: proxyPort } = proxy.address() as { port: number };
  const context = await browser.newContext({ viewport: { width, height: width < 768 ? 844 : 1024 }, hasTouch: width < 768, reducedMotion: "reduce", proxy: { server: `http://127.0.0.1:${proxyPort}` } });
  const [name, value] = sessions[area === "admin" ? 1 : 0].cookie.split(/=(.*)/s);
  await context.addCookies([{ name, value, domain: host(area), path: "/" }]);
  const page = await context.newPage();
  if (safari) await page.addInitScript(() => window.addEventListener("mousedown", (event) => {
    const control = (event.target as Element).closest("button, a");
    if (!control) return;
    event.preventDefault();
    const ancestor = control.parentElement?.closest<HTMLElement>("[tabindex]");
    if (ancestor) ancestor.focus({ preventScroll: true });
    else (document.activeElement as HTMLElement | null)?.blur();
  }, true));
  await page.goto(`http://${host(area)}:${port}${path}`, { waitUntil: "networkidle" });
  return page;
}

type View = {
  dialog: string | RegExp;
  close: string;
  opener: (page: Page) => Locator;
  /** Pressed after the opener, when the window opens from its menu. */
  item?: (page: Page) => Locator;
  /** Runs once, before the window is opened. */
  before?: (page: Page) => Promise<void>;
  only?: 390;
  /** On a phone the window covers the whole screen, so there is no backdrop to press. */
  tall?: true;
};
const button = (name: string | RegExp) => (page: Page) => page.getByRole("button", { name, exact: true }).filter({ visible: true }).first();
/** On a phone the sections of the vehicle form are collapsed. */
const showPhotos = async (page: Page) => {
  const toggle = page.locator("#section-photos-toggle");
  if (await toggle.getAttribute("aria-expanded") === "false") await toggle.press("Enter");
};
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** The whole element is on the screen, with nothing fixed or sticky over it. Never scrolls to it. */
async function expectUncovered(target: Locator, label: string) {
  await expect.soft(target, label).toBeInViewport({ ratio: 1 });
  await expect.soft.poll(() => target.evaluate((element) => {
    const { left, right, top, bottom } = element.getBoundingClientRect();
    // In the middle: the corners of a field are round.
    return [top + 2, (top + bottom) / 2, bottom - 2].every((y) => element.contains(document.elementFromPoint((left + right) / 2, y)));
  }), label).toBe(true);
}
const vehicle = `/admin/pojazdy/${car}/`;
const screens: { area: "admin" | "platform"; path: string; views: View[] }[] = [
  { area: "admin", path: "/admin/pojazdy/", views: [
    { dialog: "Filtry listy pojazdów", close: "Pokaż wyniki", opener: button(/^Filtry/), only: 390 },
    { dialog: "Sortowanie listy pojazdów", close: "Pokaż wyniki", opener: button(/^Sortuj/), only: 390 },
    { dialog: /^Ukryć/, close: "Anuluj", opener: button("Więcej akcji dla „Alfa Atlas”"), item: button("Ukryj Alfa Atlas") },
    { dialog: /^Archiwizować/, close: "Anuluj", opener: button("Więcej akcji dla „Alfa Atlas”"), item: button("Archiwizuj Alfa Atlas") },
  ] },
  { area: "admin", path: vehicle, views: [
    { dialog: "Nie można usunąć jedynego zdjęcia", close: "Rozumiem", opener: button(/^Usuń, /), before: showPhotos },
    { dialog: /^Ukryć/, close: "Anuluj", opener: button("Ukryj") },
    { dialog: /^Archiwizować/, close: "Anuluj", opener: button("Archiwizuj") },
    { dialog: "Zmienić adres opublikowanego pojazdu?", close: "Anuluj", opener: button("Zapisz zmiany"), before: (page) => page.getByLabel("Nazwa w adresie").fill(`inny-${tag}`) },
  ] },
  { area: "admin", path: `/admin/pojazdy/${hidden}/`, views: [
    { dialog: "Usunąć zdjęcie?", close: "Anuluj", opener: button(/^Usuń, /), before: showPhotos },
    { dialog: /^Opublikować/, close: "Anuluj", opener: button("Opublikuj ponownie") },
  ] },
  { area: "admin", path: `${vehicle}kalendarz/`, views: [
    { dialog: "Dodaj okres niedostępności", close: "Zamknij", opener: button("Dodaj okres niedostępności"), tall: true },
    { dialog: "Edytuj blokadę", close: "Zamknij", opener: button(/^Edytuj blokadę/), tall: true },
    { dialog: "Edytuj blokadę", close: "Zamknij", opener: (page) => page.locator("td[aria-current='date']").getByRole("button"), tall: true },
    { dialog: "Usunąć blokadę?", close: "Anuluj", opener: button(/^Usuń blokadę/) },
  ] },
  { area: "admin", path: "/admin/kalendarz/", views: [{ dialog: "Szybka blokada", close: "Anuluj", opener: button("Szybka blokada") }] },
  { area: "admin", path: "/admin/ustawienia/kalendarz-zewnetrzny/", views: [
    { dialog: /^Obrócić adres/, close: "Anuluj", opener: button("Obróć adres Telefon") },
    { dialog: /^Odwołać adres/, close: "Anuluj", opener: button("Odwołaj adres Telefon") },
  ] },
  { area: "platform", path: `/firmy/${org}/`, views: [{ dialog: /^Zarchiwizować/, close: "Anuluj", opener: button("Archiwizuj firmę") }] },
];

for (const [width, safari] of (webkit ? [false] : [false, true]).flatMap((mode) => [[390, mode], [1440, mode]] as [number, boolean][])) {
  const size = `${width} px${safari ? ", presses as in Safari" : ""}`;
  const press = (target: Locator) => (width < 768 ? target.tap() : target.click());
  for (const screen of screens) {
    const views = screen.views.filter((view) => !view.only || view.only === width);
    test(`${screen.area} ${screen.path.replaceAll(car, "published").replaceAll(hidden, "hidden").replaceAll(org, "company")} at ${size}: windows return the focus to their opener`, async ({ browser }) => {
      test.setTimeout(120_000);
      const page = await open(browser, width, screen.area, screen.path, safari);
      for (const view of views) {
        await view.before?.(page);
        const opener = view.opener(page);
        const dialog = page.getByRole("dialog", { name: view.dialog });
        for (const how of ["Escape", "button", "backdrop", "keyboard only"]) {
          if (how === "backdrop" && view.tall && width < 768) continue;
          const label = `${view.dialog}, ${how}`;
          for (const step of view.item ? [opener, view.item(page)] : [opener]) {
            if (how === "keyboard only") await step.press("Enter");
            else await press(step);
          }
          await expect(dialog, label).toBeVisible();
          await expect.poll(() => dialog.evaluate((element) => element.contains(document.activeElement)), label).toBe(true);
          if (how === "button") await press(dialog.getByRole("button", { name: view.close, exact: true }));
          else if (how === "backdrop") {
            const backdrop = page.locator("[class*='dialogOverlay']");
            if (width < 768) await backdrop.tap({ position: { x: 4, y: 4 } });
            else await backdrop.click({ position: { x: 4, y: 4 } });
          } else await page.keyboard.press("Escape");
          await expect(dialog, label).toHaveCount(0);
          await expect.soft(opener, label).toBeFocused();
          // The browser decides about the ring: always after a key; after a press never in Safari, in Chromium it depends on the
          // element that had the focus before.
          if (how === "Escape" || how === "keyboard only") await expect.soft(opener, label).toHaveCSS("outline-style", "solid");
          else if (webkit && how === "button") await expect.soft(opener, label).toHaveCSS("outline-style", "none");
        }
      }
      await page.context().close();
    });
  }

  test(`company card at ${size}: the focus goes to the section heading when the opener is disabled or gone`, async ({ browser }) => {
    await db.organization.update({ where: { id: org }, data: { publicRequiresPaid: true, publicUnlockRequired: true } });
    const page = await open(browser, width, "platform", `/firmy/${org}/`, safari);
    const heading = page.getByRole("heading", { name: "Archiwum i publikacja" });
    const unlock = page.getByRole("button", { name: "Odblokuj stronę publiczną" });
    // The read after the operation fails, so the operations of the card stay disabled (#487).
    await page.route((url) => url.pathname === `/api/platform/companies/${org}/`, (route) => route.abort());
    // #530: the steps are numbered, the effects have bullets.
    await expect.soft(page.getByRole("list").filter({ hasText: "Administrator loguje się od nowa" }).last()).toHaveCSS("list-style-type", "decimal");
    await press(unlock);
    await expect.soft(page.getByRole("dialog").getByRole("list")).toHaveCSS("list-style-type", "disc");
    await press(page.getByRole("dialog").getByRole("button", { name: "Odblokuj stronę" }));
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(unlock).toBeDisabled();
    await expect(heading).toBeFocused();
    await page.unrouteAll();
    // The unlocked company has no such button any more.
    await db.organization.update({ where: { id: org }, data: { publicUnlockRequired: true } });
    await page.reload({ waitUntil: "networkidle" });
    await press(unlock);
    await press(page.getByRole("dialog").getByRole("button", { name: "Odblokuj stronę" }));
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(unlock).toHaveCount(0);
    await expect(heading).toBeFocused();
    await page.context().close();
  });

  // #510: this window does not use the shared Dialog, but remembers its opener in the same way.
  test(`unsaved changes at ${size}: staying on the page returns the focus to the opener`, async ({ browser }) => {
    const page = await open(browser, width, "admin", vehicle, safari);
    await page.getByLabel("Nazwa w adresie").fill(`inny-${tag}`);
    const dialog = page.getByRole("alertdialog", { name: "Niezapisane zmiany" });
    const link = (name: string) => page.getByRole("link", { name, exact: true }).filter({ visible: true }).first();
    const menu = button("Menu użytkownika")(page);
    // The last one is opened from a menu that closes, so the button of the menu gets the focus.
    for (const [name, opener, item] of [
      ["content link", link("Wróć do listy pojazdów")], ["navigation", link("Pojazdy")], ["sign-out", menu, button("Wyloguj")(page)],
    ] as [string, Locator, Locator?][]) {
      for (const how of ["Escape", "button", "keyboard only"]) {
        const label = `${name}, ${how}`;
        for (const step of item ? [opener, item] : [opener]) {
          if (how === "keyboard only") await step.press("Enter");
          else await press(step);
        }
        await expect(dialog.getByRole("button", { name: "Zostań" }), label).toBeFocused();
        if (how === "button") await press(dialog.getByRole("button", { name: "Zostań" }));
        else await page.keyboard.press("Escape");
        await expect(dialog, label).toHaveCount(0);
        await expect.soft(opener, label).toBeFocused();
      }
    }
    await page.context().close();
  });

  // #516: a confirmed operation removes or disables its opener.
  for (const how of ["press", "keyboard only"]) {
    test(`vehicle form at ${size}, ${how}: a confirmed operation moves the focus to the name of the vehicle`, async ({ browser }) => {
      const id = await addVehicle();
      const page = await open(browser, width, "admin", `/admin/pojazdy/${id}/`, safari);
      const heading = page.getByRole("heading", { name: "Gama Gala", exact: true });
      const activate = (target: Locator) => (how === "press" ? press(target) : target.press("Enter"));
      await page.getByLabel("Nazwa w adresie").fill(`gala-${id}`);
      for (const [opener, confirm, result] of [
        ["Zapisz zmiany", "Zmień adres i zapisz", "Zapisano zmiany."],
        ["Ukryj", "Ukryj", "Pojazd został ukryty."],
        ["Opublikuj ponownie", "Opublikuj", "Pojazd został opublikowany."],
        ["Archiwizuj", "Archiwizuj", "Pojazd został zarchiwizowany."],
      ]) {
        await activate(button(opener)(page));
        await activate(page.getByRole("dialog").getByRole("button", { name: confirm, exact: true }));
        await expect(page.getByText(result, { exact: true }), confirm).toBeVisible();
        await expect(page.getByRole("dialog"), confirm).toHaveCount(0);
        await expect.soft(heading, confirm).toBeFocused();
        await expect.soft(heading, confirm).toBeInViewport({ ratio: 1 });
        // Nothing fixed or sticky lies over the heading.
        expect.soft(await heading.evaluate((element) => {
          const { left, top, height } = element.getBoundingClientRect();
          return element.contains(document.elementFromPoint(left + 4, top + height / 2));
        }), confirm).toBe(true);
      }
      await page.context().close();
    });
  }

  // #530: the button stays at the bottom of the screen, the confirmation is at the top of a long form.
  test(`vehicle form at ${size}: a save from the end of the form shows its confirmation`, async ({ browser }) => {
    const id = await addVehicle();
    const page = await open(browser, width, "admin", `/admin/pojazdy/${id}/`, safari);
    // On a phone the sections are collapsed; with all of them open the form is at its longest.
    const collapsed = page.locator("[id^='section-'][aria-expanded='false']");
    for (let left = await collapsed.count(); left > 0; left -= 1) {
      await collapsed.first().press("Enter");
      await expect(collapsed).toHaveCount(left - 1);
    }
    const position = page.getByLabel("Pozycja na liście");
    for (const how of ["press", "keyboard only"]) {
      await position.fill(how === "press" ? "7" : "8");
      await position.scrollIntoViewIfNeeded();
      const save = button("Zapisz zmiany")(page);
      await expect(page.getByText("Zapisano zmiany.", { exact: true }), how).not.toBeInViewport();
      if (how === "press") await press(save);
      else await save.press("Enter");
      await expectUncovered(page.getByText("Zapisano zmiany.", { exact: true }), how);
      await expect.soft(page.locator("#vf-messages"), how).toBeFocused();
    }
    await page.context().close();
  });

  // #525: a failed operation shows what happened: its message at the top of the form, or the wrong field, above the fixed bar.
  for (const area of ["admin", "platform"] as const) {
    test(`vehicle form in the ${area} panel at ${size}: a failed operation shows its message or the wrong field`, async ({ browser }) => {
      test.setTimeout(120_000);
      const id = await addVehicle();
      const page = await open(browser, width, area, area === "admin" ? `/admin/pojazdy/${id}/` : `/firmy/${org}/pojazdy/${id}/`, safari);
      const operate = async (opener: string, confirm: string) => {
        await press(button(opener)(page));
        await press(page.getByRole("dialog").getByRole("button", { name: confirm, exact: true }));
        await expect(page.getByRole("dialog"), confirm).toHaveCount(0);
      };
      const messages = page.locator("#vf-messages");
      for (const [name, status, message] of [["connection lost", 0, "Nie wiemy, czy zmiana została zapisana."], ["error 500", 500, "Nie wiemy, czy zmiana została zapisana."],
        ["conflict", 409, "Pojazd został zmieniony przez kogoś innego."]] as const) {
        for (const [action, opener] of [["unpublish", "Ukryj"], ["archive", "Archiwizuj"]]) {
          const label = `${name}, ${action}`;
          await page.reload({ waitUntil: "networkidle" });
          await page.route(`**/${action}/`, async (route) => {
            await delay(250);
            await (status ? route.fulfill({ status, json: { code: status === 409 ? "FLEET_VERSION_CONFLICT" : "INTERNAL" } }) : route.abort());
          });
          await operate(opener, opener);
          await expectUncovered(page.getByText(message, { exact: true }), label);
          await expect.soft(messages, label).toBeFocused();
          await page.unrouteAll({ behavior: "wait" });
        }
      }

      // The address belongs to another vehicle: the real answer of the server, at once and late.
      await page.reload({ waitUntil: "networkidle" });
      const slug = page.getByLabel("Nazwa w adresie");
      for (const wait of [0, 250]) {
        const label = `address in use, ${wait} ms`;
        await page.route(`**/vehicles/${id}/`, async (route) => { await delay(wait); await route.continue(); });
        await slug.fill(`beta-${hidden}`);
        await operate("Zapisz zmiany", "Zmień adres i zapisz");
        await expectUncovered(page.locator("#vf-slug-error"), label);
        await expect.soft(slug, label).toBeFocused();
        await expectUncovered(slug, label);
        await page.unrouteAll({ behavior: "wait" });
      }

      // The form checks the requirements itself, so the refusal of the server is made up here.
      await db.vehicle.update({ where: { id }, data: { status: "UNPUBLISHED" } });
      for (const [field, target] of [["description", "#vf-description"], ["images", "#vf-images"]]) {
        await page.reload({ waitUntil: "networkidle" });
        await page.route("**/publish/", async (route) => {
          await delay(250);
          await route.fulfill({ status: 422, json: { code: "PUBLISHING_REQUIREMENTS_NOT_MET", fieldErrors: { [field]: "Uzupełnij to pole." } } });
        });
        await operate("Opublikuj ponownie", "Opublikuj");
        await expectUncovered(field === "images" ? page.locator(target) : page.locator(`${target}-error`), field);
        await expect.soft(page.locator(target), field).toBeFocused();
        await page.unrouteAll({ behavior: "wait" });
      }
      await page.context().close();
    });
  }
}
