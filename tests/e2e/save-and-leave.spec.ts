import { randomUUID } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import { expect, test, type Browser, type Locator, type Page, type Route } from "@playwright/test";
import { createPrismaClient } from "../../src/lib/prisma";
import { availabilityToday, sqlDate } from "../../src/modules/availability/dates";
import { FIXTURE } from "../../scripts/fixture-ids";
import { ensureControlledSuperadminMfa, resetPlatformApiBudget, verifiedFixtureSession } from "../fixtures/verified-session";

// #529: "Zapisz i wyjdź" leaves only after a confirmed save; otherwise the form stays with the entries, its message and the focus.
// CI runs Chromium; for Safari: E2E_BROWSER=webkit pnpm test:e2e save-and-leave --project=trusted-ingress
test.use({ browserName: process.env.E2E_BROWSER === "webkit" ? "webkit" : "chromium", actionTimeout: 15_000 });

const db = createPrismaClient(process.env.DATABASE_URL ?? "");
const [org, admin] = [randomUUID(), randomUUID()];
const tag = org.slice(0, 8);
const host = (area: Area) => `leave-${area}-${tag}.example.test`;
const text = (offset: number) => new Date(sqlDate(availabilityToday()).getTime() + offset * 86_400_000).toISOString().slice(0, 10);
const sessions: Awaited<ReturnType<typeof verifiedFixtureSession>>[] = [];
let proxy: Server;
let port = 0;
type Area = "admin" | "platform";
const fleet = (area: Area) => (area === "admin" ? "/admin" : `/firmy/${org}`);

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
  await db.organization.create({ data: { id: org, slug: `leave-${org}`, name: `Firma Wyjścia ${tag}`, firstAdminRegisteredAt: new Date() } });
  await db.serviceAccess.create({ data: { organizationId: org, paidThrough: sqlDate(text(30)) } });
  await db.hostMapping.createMany({ data: [
    { hostname: host("admin"), organizationId: org, area: "COMPANY_ADMIN", status: "ACTIVE" },
    { hostname: host("platform"), area: "PLATFORM", status: "ACTIVE" },
  ] });
  await db.user.create({ data: { id: admin, name: "Leave admin", email: `leave-${tag}@example.test`, emailVerified: true, twoFactorEnabled: true, role: "ADMIN_FIRMY", organizationId: org } });
  await ensureControlledSuperadminMfa(db, FIXTURE.users[2]);
});
test.beforeEach(() => resetPlatformApiBudget(db, FIXTURE.users[2]));
test.afterAll(async () => {
  for (const session of sessions) await session.dispose();
  await db.$disconnect();
  await new Promise((resolve) => proxy.close(resolve));
});

const addVehicle = async () => (await db.vehicle.create({ data: { organizationId: org, slug: `delta-${randomUUID()}`, name: "Delta Dom", brand: "Stara marka",
  status: "DRAFT", availableFrom: sqlDate(text(0)) } })).id;

/** A page with a session of its own, so that signing out does not end the session of another test. */
async function open(browser: Browser, area: Area, path: string, width = 390): Promise<Page> {
  const { port: proxyPort } = proxy.address() as { port: number };
  const context = await browser.newContext({ viewport: { width, height: 844 }, reducedMotion: "reduce", proxy: { server: `http://127.0.0.1:${proxyPort}` } });
  const session = await verifiedFixtureSession(db, area === "admin" ? admin : FIXTURE.users[2]);
  sessions.push(session);
  const [name, value] = session.cookie.split(/=(.*)/s);
  await context.addCookies([{ name, value, domain: host(area), path: "/" }]);
  const page = await context.newPage();
  await page.goto(`http://${host(area)}:${port}${path}`, { waitUntil: "networkidle" });
  return page;
}

const question = (page: Page) => page.getByRole("alertdialog", { name: "Niezapisane zmiany" });
async function saveAndLeave(page: Page, opener: Locator) {
  await opener.click();
  await question(page).getByRole("button", { name: "Zapisz i wyjdź" }).click();
}
/** Still on the page, without the question, with the message on the screen and the focus where the form puts it. */
async function expectStayed(page: Page, url: string, message: Locator, focused: Locator, label: string) {
  await expect(message, label).toBeVisible();
  await expect(question(page), label).toHaveCount(0);
  await expect(focused, label).toBeFocused();
  await expect(message, label).toBeInViewport();
  expect(page.url(), label).toBe(url);
}
const failWith = (status: number, code = "INTERNAL") => (route: Route) => (status ? route.fulfill({ status, json: { code } }) : route.abort());
/** Breaks the writes only; the reads still reach the server. */
const onWrite = (answer: (route: Route) => Promise<void>) => (route: Route) => (["PATCH", "POST"].includes(route.request().method()) ? answer(route) : route.continue());

for (const area of ["admin", "platform"] as const) {
  test(`vehicle form, ${area} panel: a failed save stays on the form, a confirmed one leaves`, async ({ browser }) => {
    test.setTimeout(90_000);
    const id = await addVehicle();
    const path = `${fleet(area)}/pojazdy/${id}/`;
    const page = await open(browser, area, path);
    const url = page.url();
    const back = page.getByRole("link", { name: "Wróć do listy pojazdów" });
    const brand = page.getByLabel("Marka");
    const messages = page.locator("#vf-messages");
    const stored = async () => (await db.vehicle.findUniqueOrThrow({ where: { id } })).brand;

    await brand.fill("Nowa marka");
    await page.getByLabel("Nazwa w adresie").fill("zła nazwa!");
    await saveAndLeave(page, back);
    await expectStayed(page, url, page.locator("#vf-slug-error"), page.getByLabel("Nazwa w adresie"), "validation");
    await expect(brand).toHaveValue("Nowa marka");

    for (const [label, status, message] of [["error 500", 500, "Nie wiemy, czy zmiana została zapisana."], ["conflict", 409, "Pojazd został zmieniony przez kogoś innego."],
      ["connection lost", 0, "Nie wiemy, czy zmiana została zapisana."]] as const) {
      await page.reload({ waitUntil: "networkidle" });
      // The conflict is the real answer of the server.
      if (status === 409) await db.vehicle.update({ where: { id }, data: { version: { increment: 1 } } });
      else await page.route(`**/vehicles/${id}/`, onWrite(failWith(status)));
      await brand.fill("Nowa marka");
      await saveAndLeave(page, back);
      await expectStayed(page, url, page.getByText(message, { exact: true }), messages, label);
      await expect(brand, label).toHaveValue("Nowa marka");
      expect(await stored(), label).toBe("Stara marka");
      await page.unrouteAll({ behavior: "wait" });
    }

    // The next try, after the lost connection, is confirmed.
    await saveAndLeave(page, back);
    await expect(page).toHaveURL(new RegExp(`${fleet(area)}/pojazdy/?$`));
    expect(await stored()).toBe("Nowa marka");
    await page.context().close();
  });

  test(`vehicle calendar, ${area} panel: a failed save of a block stays in its window, a confirmed one leaves`, async ({ browser }) => {
    test.setTimeout(90_000);
    const id = await addVehicle();
    const block = await db.availabilityBlock.create({ data: { organizationId: org, vehicleId: id, from: sqlDate(text(2)), to: sqlDate(text(3)) } });
    await db.availabilityBlock.create({ data: { organizationId: org, vehicleId: id, from: sqlDate(text(6)), to: sqlDate(text(7)), type: "MAINTENANCE" } });
    const page = await open(browser, area, `${fleet(area)}/pojazdy/${id}/kalendarz/`);
    const url = page.url();
    const editor = page.getByRole("dialog", { name: "Edytuj blokadę" });
    const copy = editor.getByRole("link", { name: "Kopiuj na inne auta" }).filter({ visible: true });
    const reference = editor.locator("#bc-reference");
    const messages = editor.locator("#bc-messages");
    const edit = async () => {
      await page.reload({ waitUntil: "networkidle" });
      await page.getByRole("button", { name: /^Edytuj blokadę: Zablokowane/ }).first().click();
      await reference.fill("NR-529");
    };
    const stored = async () => { const row = await db.availabilityBlock.findUniqueOrThrow({ where: { id: block.id } }); return [row.reference, row.to.toISOString().slice(0, 10)]; };

    await edit();
    await editor.locator("#bc-to").fill(text(1));
    await saveAndLeave(page, copy);
    await expectStayed(page, url, editor.getByText(/^Do poprawy:/), editor.locator("[aria-invalid='true']").first(), "validation");

    // The other block is really there: the answer comes from the server.
    await edit();
    await editor.locator("#bc-to").fill(text(6));
    await saveAndLeave(page, copy);
    await expectStayed(page, url, editor.getByText("Termin nakłada się na istniejącą blokadę."), messages, "overlap");
    await expect(editor.locator("#bc-to")).toHaveValue(text(6));

    for (const [label, status, message] of [["error 500", 500, "Nie wiemy, czy zmiana została zapisana."], ["connection lost", 0, "Nie wiemy, czy zmiana została zapisana."],
      ["version conflict", 409, "Blokada została zmieniona przez kogoś innego."]] as const) {
      await edit();
      if (status === 409) await db.availabilityBlock.update({ where: { id: block.id }, data: { version: { increment: 1 } } });
      else await page.route(`**/blocks/${block.id}/`, onWrite(failWith(status)));
      await saveAndLeave(page, copy);
      await expectStayed(page, url, editor.getByText(message, { exact: true }), messages, label);
      await expect(reference, label).toHaveValue("NR-529");
      expect(await stored(), label).toEqual([null, text(3)]);
      await page.unrouteAll({ behavior: "wait" });
    }

    await edit();
    await saveAndLeave(page, copy);
    await expect(page).toHaveURL(new RegExp(`${fleet(area)}/kalendarz/\\?kopiuj=${block.id}`));
    expect(await stored()).toEqual(["NR-529", text(3)]);
    await page.context().close();
  });
}

/** The server stores the first creation, but its answer never reaches the form. */
async function loseFirstCreation(page: Page) {
  let lost = false;
  await page.route("**/vehicles/", async (route) => {
    if (route.request().method() !== "POST" || lost) return route.continue();
    lost = true;
    const sent = route.request();
    const target = new URL(sent.url());
    // Straight to the ingress: route.fetch would ask the forward proxy for a tunnel, which it does not offer.
    // WebKit does not show the cookie of an intercepted request, so it comes from the context.
    const cookie = (await page.context().cookies(sent.url())).map(({ name, value }) => `${name}=${value}`).join("; ");
    const headers = { ...(await sent.allHeaders()), host: target.host, origin: target.origin, cookie };
    const status = await new Promise<number | undefined>((resolve, reject) => {
      httpRequest({ hostname: "127.0.0.1", port, method: "POST", path: target.pathname, headers }, (reply) => { reply.resume().on("end", () => resolve(reply.statusCode)); })
        .on("error", reject).end(sent.postData() ?? "");
    });
    expect(status).toBe(201);
    await route.abort("failed");
  });
}

// #537: without a name nothing in the list identifies the draft, so the server recognises the repeated creation.
for (const area of ["admin", "platform"] as const) for (const leaving of [false, true]) {
  test(`new vehicle without a name, ${area} panel, ${leaving ? "Zapisz i wyjdź" : "Zapisz szkic"}: a lost answer and another save give one draft`, async ({ browser }) => {
    test.setTimeout(90_000);
    const page = await open(browser, area, `${fleet(area)}/pojazdy/nowy/`);
    const url = page.url();
    const brand = page.getByLabel("Marka");
    const unknown = page.getByText("Nie wiemy, czy zmiana została zapisana.", { exact: true });
    const save = () => leaving ? saveAndLeave(page, page.getByRole("link", { name: "Wróć do listy pojazdów" })) : page.getByRole("button", { name: "Zapisz szkic" }).click();
    const drafts = async (value: string) => (await db.vehicle.findMany({ where: { organizationId: org, brand: value }, select: { id: true } })).map((row) => row.id);
    const expectSaved = async (id: string) => {
      await expect(page).toHaveURL(leaving ? new RegExp(`${fleet(area)}/pojazdy/?$`) : new RegExp(`${fleet(area)}/pojazdy/${id}/`));
    };

    const first = `Ta sama ${randomUUID()}`;
    await loseFirstCreation(page);
    await brand.fill(first);
    await save();
    await expect(unknown).toBeVisible();
    expect(page.url()).toBe(url);
    const [id] = await drafts(first);
    // The check of the list shows the draft without a name; the user may open it or save again.
    await page.getByRole("button", { name: "Sprawdź listę pojazdów" }).click();
    await expect.soft(page.locator(`#vf-messages a[href="${fleet(area)}/pojazdy/${id}/"]`)).toHaveText("Pojazd bez nazwy");
    await save();
    await expect(page).not.toHaveURL(url);
    expect(await drafts(first)).toEqual([id]);
    await expectSaved(id);

    // Entries changed after the lost answer reach the same draft. A new form is a new draft, also without a name.
    const [second, changed] = [`Przed zmianą ${randomUUID()}`, `Po zmianie ${randomUUID()}`];
    await page.unrouteAll({ behavior: "wait" });
    await page.goto(url, { waitUntil: "networkidle" });
    await loseFirstCreation(page);
    await brand.fill(second);
    await save();
    await expect(unknown).toBeVisible();
    const [other] = await drafts(second);
    expect(other).not.toBe(id);
    await brand.fill(changed);
    await save();
    await expectSaved(other);
    expect(await drafts(second)).toEqual([]);
    expect(await drafts(changed)).toEqual([other]);
    await page.context().close();
  });
}

test("new vehicle after a lost answer: the found draft has visible links and the focus, and a change made by someone else is named (#544)", async ({ browser }) => {
  test.setTimeout(60_000);
  const page = await open(browser, "admin", "/admin/pojazdy/nowy/");
  const brand = page.getByLabel("Marka");
  const [first, changed] = [`Przed zmianą ${randomUUID()}`, `Po zmianie ${randomUUID()}`];
  const messages = page.locator("#vf-messages");
  await loseFirstCreation(page);
  await brand.fill(first);
  await page.getByRole("button", { name: "Zapisz szkic" }).click();
  await page.getByRole("button", { name: "Sprawdź listę pojazdów" }).press("Enter");
  await expect(messages.getByText("Znaleziono szkic, który mógł powstać przed chwilą.")).toBeInViewport();
  await expect(messages).toBeFocused();
  for (const name of ["Pojazd bez nazwy", "Zobacz całą listę pojazdów"]) await expect(messages.getByRole("link", { name }).first()).toHaveCSS("text-decoration-line", "underline");

  const { id } = await db.vehicle.findFirstOrThrow({ where: { organizationId: org, brand: first } });
  await db.vehicle.update({ where: { id }, data: { model: "Cudzy model", version: { increment: 1 } } });
  await brand.fill(changed);
  await page.getByRole("button", { name: "Zapisz szkic" }).press("Enter");
  await expect(messages.getByText("Ten szkic zmieniła inna osoba, dlatego Twoich wpisów nie zapisano; zostają w formularzu.")).toBeInViewport();
  await expect(messages).toBeFocused();
  await expect(messages.getByRole("link", { name: "Pojazd bez nazwy" })).toHaveAttribute("href", `/admin/pojazdy/${id}/`);
  await expect(brand).toHaveValue(changed);
  expect((await db.vehicle.findUniqueOrThrow({ where: { id } })).brand).toBe(first);
  await page.context().close();
});

test("vehicle photos on a phone: a failed save opens the collapsed section with its message", async ({ browser }) => {
  const id = await addVehicle();
  const image = await db.vehicleImage.create({ data: { organizationId: org, vehicleId: id, storageKey: `e2e/${id}`, mime: "image/avif", width: 1200, height: 800,
    bytes: 10, status: "READY", position: 0, isCover: true, variants: { large: `e2e/${id}-l`, thumb: `e2e/${id}-t` } } });
  const page = await open(browser, "admin", `/admin/pojazdy/${id}/`);
  const url = page.url();
  const toggle = page.locator("#section-photos-toggle");
  await toggle.click();
  const alt = page.getByLabel(/^Opis alternatywny/);
  await alt.fill("Nowy opis");
  await toggle.click();
  await expect(alt).toBeHidden();
  await page.route(`**/${image.id}/`, onWrite(failWith(500)));
  await saveAndLeave(page, page.getByRole("link", { name: "Wróć do listy pojazdów" }));
  const message = page.getByText(/^Wynik operacji jest nieznany/);
  await expectStayed(page, url, message, page.locator("#section-photos [aria-live='polite']").filter({ has: message }), "photo description, error 500");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(alt).toHaveValue("Nowy opis");
  await page.context().close();
});

test("vehicle form: signing out follows a confirmed save only, also for a new vehicle", async ({ browser }) => {
  const id = await addVehicle();
  const page = await open(browser, "admin", `/admin/pojazdy/${id}/`);
  const url = page.url();
  let signOuts = 0;
  page.on("request", (request) => { if (request.url().includes("/sign-out")) signOuts += 1; });
  const signOut = async () => {
    await page.getByRole("button", { name: "Menu użytkownika" }).filter({ visible: true }).click();
    await saveAndLeave(page, page.getByRole("button", { name: "Wyloguj", exact: true }));
  };
  await page.getByLabel("Marka").fill("Nowa marka");
  await page.route(`**/vehicles/${id}/`, onWrite(failWith(500)));
  await signOut();
  await expectStayed(page, url, page.getByText("Nie wiemy, czy zmiana została zapisana."), page.locator("#vf-messages"), "error 500");
  expect(signOuts).toBe(0);
  await page.unrouteAll({ behavior: "wait" });
  await signOut();
  await expect.poll(() => signOuts).toBe(1);
  await expect(page.getByLabel("Marka")).toHaveCount(0);
  expect((await db.vehicle.findUniqueOrThrow({ where: { id } })).brand).toBe("Nowa marka");
  await page.context().close();

  // A new vehicle normally opens its own page after the save; the chosen place wins.
  const second = await open(browser, "admin", "/admin/pojazdy/nowy/");
  await second.getByLabel("Nazwa pojazdu").fill(`Epsilon ${tag}`);
  await saveAndLeave(second, second.getByRole("link", { name: "Wróć do listy pojazdów" }));
  await expect(second).toHaveURL(/\/admin\/pojazdy\/?$/);
  await second.waitForLoadState("networkidle");
  await expect(second).toHaveURL(/\/admin\/pojazdy\/?$/);
  expect(await db.vehicle.count({ where: { organizationId: org, name: `Epsilon ${tag}` } })).toBe(1);
  await second.context().close();
});

// #530: a save alone gives the focus to its confirmation; under an open question it must not.
test("vehicle form: when the sign-out after a confirmed save fails, the focus stays in the question", async ({ browser }) => {
  const id = await addVehicle();
  const page = await open(browser, "admin", `/admin/pojazdy/${id}/`);
  await page.getByLabel("Marka").fill("Nowa marka");
  await page.route("**/sign-out**", failWith(500));
  await page.evaluate(() => document.getElementById("vf-messages")!.addEventListener("focus", () => { document.documentElement.dataset.escaped = "true"; }));
  await page.getByRole("button", { name: "Menu użytkownika" }).filter({ visible: true }).click();
  await saveAndLeave(page, page.getByRole("button", { name: "Wyloguj", exact: true }));
  await expect(question(page).getByRole("alert")).toBeVisible();
  await expect(page.getByText("Zapisano zmiany.", { exact: true })).toBeAttached();
  expect(await question(page).evaluate((element) => element.contains(document.activeElement))).toBe(true);
  await expect(page.locator("html")).not.toHaveAttribute("data-escaped");
  await page.context().close();
});

test("company settings and the new company form: a failed save shows its message after the question closes", async ({ browser }) => {
  const page = await open(browser, "platform", `/firmy/${org}/ustawienia/?sekcja=kontakt`);
  let url = page.url();
  const menu = (target: Page) => target.getByRole("link", { name: "Firmy", exact: true }).filter({ visible: true }).first();
  await page.getByLabel("E-mail kontaktowy").fill("nie-email");
  await saveAndLeave(page, menu(page));
  const summary = page.getByRole("alert").filter({ hasText: "Popraw zaznaczone pola" });
  await expectStayed(page, url, summary, summary, "settings, validation");
  await page.getByLabel("E-mail kontaktowy").fill("biuro@example.test");
  await page.route("**/settings/", onWrite(failWith(500)));
  await saveAndLeave(page, menu(page));
  const failed = page.getByText("Nie udało się zapisać", { exact: true });
  await expectStayed(page, url, failed, page.locator("[role='alert'][tabindex='-1']").filter({ has: failed }), "settings, error 500");
  await expect(page.getByLabel("E-mail kontaktowy")).toHaveValue("biuro@example.test");
  await page.context().close();

  const second = await open(browser, "platform", "/firmy/nowa/");
  url = second.url();
  const name = second.getByLabel("Nazwa firmy");
  await name.fill(`Firma Nowa ${tag}`);
  await saveAndLeave(second, menu(second));
  // As after "Zapisz firmę": the first wrong field, with its message.
  const wrong = second.getByLabel("E-mail administratora");
  await expectStayed(second, url, second.locator(`[id="${await wrong.getAttribute("id")}-error"]`), wrong, "new company, validation");
  await expect(name).toHaveValue(`Firma Nowa ${tag}`);
  await second.context().close();
});

/** Every corner of the element lies on the screen, with nothing drawn over it. */
const wholeInView = (target: Locator) => target.evaluate((element) => {
  const { left, right, top, bottom } = element.getBoundingClientRect();
  return [[left + 4, top + 4], [right - 4, top + 4], [left + 4, bottom - 4], [right - 4, bottom - 4]].every(([x, y]) => element.contains(document.elementFromPoint(x, y)));
});
// #538: on a phone the bottom navigation covered the message below the buttons, so a failed save looked like no answer at all.
test("company settings on a phone: a failed save shows its whole message above the navigation and gives it the focus", async ({ browser }) => {
  test.setTimeout(90_000);
  for (const [section, name] of [["dane", "Nazwa firmy"], ["kontakt", "E-mail kontaktowy"]] as const) {
    const page = await open(browser, "platform", `/firmy/${org}/ustawienia/?sekcja=${section}`);
    const field = page.getByLabel(name);
    for (const [status, title] of [[500, "Nie udało się zapisać"], [0, "Nie udało się zapisać"], [429, "Za dużo prób"], [403, "Brak uprawnień do zapisu"]] as const) {
      const label = `${section}, ${status || "connection lost"}`;
      const value = section === "kontakt" ? `biuro${status}@example.test` : `Firma ${status}`;
      await page.route("**/settings/", onWrite(failWith(status)));
      await field.fill(value);
      const save = page.getByRole("button", { name: "Zapisz zmiany" });
      await (status === 500 ? save.press("Enter") : save.click());
      const message = page.locator("[role='alert'][tabindex='-1']").filter({ hasText: title });
      await expect(message, label).toBeFocused();
      expect(await wholeInView(message), label).toBe(true);
      await expect(field, label).toHaveValue(value);
      await page.unrouteAll({ behavior: "wait" });
    }
    await page.context().close();
  }
});
