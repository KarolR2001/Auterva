import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { createPrismaClient } from "../../src/lib/prisma";
import { availabilityToday, sqlDate } from "../../src/modules/availability/dates";
import { formatRangeCompact } from "../../src/components/public/range-text";
import { pickRange } from "./public-calendar-helpers";

// #42: public vehicle detail as a visitor sees it (gallery, availability check, calendar, optional data).
test.use({ launchOptions: { args: ["--host-resolver-rules=MAP *.example.test 127.0.0.1"] } });

function rawGet(port: number, host: string, path: string): Promise<{ status: number; body: string; location: string | undefined }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest({ hostname: "127.0.0.1", port, path, headers: { Host: host } }, (response) => {
      let body = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => { body += chunk; });
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body, location: response.headers.location }));
    });
    request.on("error", reject);
    request.end();
  });
}

test("vehicle detail: gallery by mouse and keyboard, availability result, calendar, optional data, old slug, hidden vehicle", async ({ baseURL, browser, page }) => {
  if (!baseURL) throw new Error("Missing trusted ingress URL");
  const port = Number(new URL(baseURL).port);
  const db = createPrismaClient(process.env.DATABASE_URL ?? "");
  const [org, car, bare, cat, img1, img2, img3] = Array.from({ length: 7 }, () => randomUUID());
  const host = `detail-e2e-${org}.example.test`;
  const today = availabilityToday();
  const day = (offset: number) => new Date(sqlDate(today).getTime() + offset * 86_400_000).toISOString().slice(0, 10);
  const now = new Date();
  const slug = `atlas-${car}`;
  const bareSlug = `prosty-${bare}`;
  const csp: string[] = [];
  page.on("console", (message) => { if (/content security policy/i.test(message.text())) csp.push(message.text()); });
  const largeRequests: string[] = [];
  page.on("request", (request) => { if (/\/large\//.test(request.url())) largeRequests.push(request.url()); });
  try {
    await db.organization.create({ data: { id: org, slug: `detail-e2e-${org}`, name: "Firma Detalu E2E", firstAdminRegisteredAt: now } });
    await db.serviceAccess.create({ data: { organizationId: org, trialGranted: true, trialStartedAt: now, trialEndsAt: new Date(now.getTime() + 336 * 3_600_000) } });
    await db.siteSettings.create({ data: { organizationId: org, publicName: "Firma Detalu E2E", phone: "+48 600 000 222", showPrices: true } });
    await db.hostMapping.create({ data: { hostname: host, organizationId: org, area: "COMPANY_PUBLIC", status: "ACTIVE" } });
    await db.vehicleCategory.create({ data: { id: cat, code: `det-${cat.slice(0, 8)}`, name: "Sedan" } });
    const base = { organizationId: org, status: "PUBLISHED", availableFrom: sqlDate(today) };
    await db.vehicle.createMany({ data: [
      { ...base, id: car, slug, name: "Alfa Atlas", brand: "Alfa", model: "Atlas 2", categoryId: cat, seats: 5, transmission: "Automatyczna", price: "229", priceUnit: "doba",
        description: "Pierwsza linia\n<script>window.__xss = 1</script><b>pogrubienie</b>", shortDescription: "Krótki" },
      { ...base, id: bare, slug: bareSlug, name: "Alfa Prosty", price: "0" },
    ] });
    await db.vehicleFeature.createMany({ data: [
      { organizationId: org, vehicleId: car, code: "Klimatyzacja", value: "" }, { organizationId: org, vehicleId: car, code: "Kuchnia", value: "2 palniki" },
      { organizationId: org, vehicleId: car, code: "Ogrzewanie", value: "postojowe, sterowane w aplikacji na telefonie, z osobnym czujnikiem w części sypialnej" } ] });
    await db.vehicleImage.createMany({ data: [img1, img2, img3].map((id, index) => ({ id, organizationId: org, vehicleId: car, storageKey: `e2e/${id}`,
      mime: "image/avif", width: 1200, height: 800, bytes: 10, status: "READY", position: index, isCover: index === 0, alt: index === 1 ? "Wnętrze z kuchnią" : null,
      variants: { large: `e2e/${id}-l`, thumb: `e2e/${id}-t` } })) });
    await db.availabilityBlock.create({ data: { organizationId: org, vehicleId: car, from: sqlDate(day(5)), to: sqlDate(day(6)), type: "MAINTENANCE",
      reference: "DET-REF-SECRET", internalNote: "DET-NOTE-SECRET" } });
    const origin = `http://${host}:${port}`;

    // Gallery: first image only at full size, thumbnails lazy, keyboard and buttons change the image.
    await page.goto(`${origin}/pojazdy/${slug}/`);
    await expect(page.getByRole("heading", { level: 1, name: "Alfa Atlas" })).toBeVisible();
    await expect(page.getByText("od 229 zł / doba")).toBeVisible();
    // #553: a text that wraps does not squeeze the icon next to it.
    const initial = page.viewportSize()!;
    await page.setViewportSize({ width: 320, height: 844 });
    expect((await page.getByText(/^Ogrzewanie: postojowe/).locator("svg").boundingBox())!.width).toBe(16);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    await page.setViewportSize(initial);
    await expect(page.getByText("Zdjęcie 1 z 3", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: /^(Pokaż|Wybrane:) zdjęcie \d z 3$/ })).toHaveCount(3);
    expect(new Set(largeRequests).size).toBeLessThanOrEqual(1);
    await page.getByRole("button", { name: "Następne zdjęcie" }).click();
    await expect(page.getByRole("img", { name: "Wnętrze z kuchnią" })).toBeVisible();
    await page.getByLabel(/Strzałki w lewo i w prawo/).focus();
    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("img", { name: "Alfa Atlas, zdjęcie 3" })).toBeVisible();
    await page.getByRole("button", { name: "Pokaż zdjęcie 1 z 3" }).click();
    const selected = page.getByRole("button", { name: "Wybrane: zdjęcie 1 z 3" });
    await expect(selected).toHaveAttribute("aria-current", "true");
    // #319: the selected thumbnail is labelled in text; the "see all" button opens the full-screen view.
    await expect(selected.getByText("Wybrane")).toBeVisible();
    // #489: the name of every gallery control contains its visible text (axe keeps this rule off by default).
    const names = await new AxeBuilder({ page }).include('section[aria-roledescription="galeria"]').withRules(["label-content-name-mismatch"]).analyze();
    expect(names.violations.flatMap((violation) => violation.nodes.map((node) => node.html))).toEqual([]);
    expect(names.passes.map((rule) => rule.id)).toEqual(["label-content-name-mismatch"]);
    const opener = page.getByRole("button", { name: "Zobacz wszystkie zdjęcia" });
    await opener.click();
    const lightbox = page.getByRole("dialog", { name: /Galeria: Alfa Atlas/ });
    await expect(lightbox).toBeVisible();
    await lightbox.getByRole("button", { name: "Następne zdjęcie" }).click();
    await expect(lightbox.getByRole("img", { name: "Wnętrze z kuchnią" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(opener).toBeFocused();

    // #319 (PUB-03 desktop): description and equipment sit under the gallery, the calendar is its own card beside them,
    // the short description shows under the parameters.
    await page.setViewportSize({ width: 1440, height: 1024 });
    await expect(page.getByTestId("short-description")).toHaveText("Krótki");
    const box = async (locator: ReturnType<typeof page.locator>) => (await locator.boundingBox())!;
    const gallery = await box(page.getByRole("region", { name: /Zdjęcia/ }));
    const describe = await box(page.getByRole("heading", { name: "Opis pojazdu" }));
    const card = await box(page.locator("#kalendarz"));
    const panel = await box(page.locator("#check-title"));
    expect(describe.y).toBeGreaterThanOrEqual(gallery.y + gallery.height - 1);
    expect(card.x).toBeGreaterThan(gallery.x + gallery.width);
    // #323: the calendar card follows the check panel directly (no gap left by a tall gallery).
    const result = await box(page.locator("#check-title").locator("xpath=ancestor::section[1]"));
    expect(card.y).toBeGreaterThan(panel.y);
    expect(card.y - (result.y + result.height)).toBeLessThanOrEqual(40);
    expect(await page.getByRole("heading", { level: 1 }).evaluate((node) => node.previousElementSibling === null || node.previousElementSibling.tagName !== "P")).toBe(true);
    await expect(page.getByRole("navigation", { name: "Główna nawigacja" }).getByRole("link", { name: "Kontakt", exact: true })).toHaveCount(0);
    await expect(page.getByRole("contentinfo").getByText(/^© \d{4} Firma Detalu E2E$/)).toBeVisible();
    // FR-PUB-021 (FLOW-MVP-04/13): the key parameters in one line under the name, the labelled ones in their own section.
    await expect(page.getByText("Sedan · 5 miejsc · Automatyczna", { exact: true })).toBeVisible();
    const parameters = page.getByRole("region", { name: "Parametry pojazdu" });
    await expect(parameters.locator("dt")).toHaveText(["Marka", "Model", "Miejsca", "Skrzynia", "Kategoria"]);
    await expect(parameters.locator("dd")).toHaveText(["Alfa", "Atlas 2", "5", "Automatyczna", "Sedan"]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    // D-44: no Od/Do fields; at 1024 px the calendar fits its card and nothing scrolls sideways.
    await expect(page.getByLabel("Od", { exact: true })).toHaveCount(0);
    await expect(page.getByLabel("Do", { exact: true })).toHaveCount(0);
    await page.setViewportSize({ width: 1024, height: 900 });
    const card1024 = await box(page.locator("#kalendarz"));
    const table1024 = await box(page.locator("#kalendarz table"));
    expect(table1024.x + table1024.width).toBeLessThanOrEqual(card1024.x + card1024.width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await page.setViewportSize({ width: 1440, height: 1024 });

    // #323: the full-screen dialog is centred in the window.
    await page.getByRole("button", { name: "Zobacz wszystkie zdjęcia" }).click();
    const dialog = await box(page.getByRole("dialog", { name: /Galeria: Alfa Atlas/ }));
    expect(Math.abs(dialog.x + dialog.width / 2 - 720)).toBeLessThanOrEqual(2);
    expect(Math.abs(dialog.y + dialog.height / 2 - 512)).toBeLessThanOrEqual(2);
    await page.keyboard.press("Escape");

    // #323: on a phone the sticky contact bar does not cover a focused field (WCAG 2.4.11).
    await page.setViewportSize({ width: 390, height: 600 });
    const dayStop = page.locator("#kalendarz table button[tabindex='0']");
    await dayStop.focus();
    const focused = await box(dayStop);
    const sticky = await box(page.locator("[class*='stickyAction']"));
    expect(focused.y + focused.height).toBeLessThanOrEqual(sticky.y);
    await page.setViewportSize({ width: 1440, height: 1024 });

    // Untrusted description is text, never markup; optional sections that have data are shown.
    await expect(page.getByText("<b>pogrubienie</b>", { exact: false })).toBeVisible();
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
    await expect(page.getByRole("heading", { name: "Wyposażenie" })).toBeVisible();
    const chip = page.getByRole("listitem").filter({ hasText: "Kuchnia: 2 palniki" });
    await expect(chip).toBeVisible();
    await expect(chip.locator("svg")).toHaveCount(1);

    // Availability: a free range, then a blocked one; the reason of the block never appears.
    await page.setViewportSize({ width: 1440, height: 1024 });
    const start = page.getByText(/^Wybierz w kalendarzu dzień początku i dzień końca terminu/);
    await expect(start).toBeVisible();
    await pickRange(page, day(1), day(2));
    await expect(page.getByText("Pojazd jest dostępny")).toBeVisible();
    await expect(start).toHaveCount(0);
    await expect(page.getByTestId("calendar-range")).toHaveText(`Wybrano ${formatRangeCompact(day(1), day(2))} · 2 dni włącznie`);
    await expect(page.getByRole("link", { name: "Skontaktuj się", exact: true }).last())
      .toHaveAttribute("href", `/kontakt/?vehicle=${slug}&from=${day(1)}&to=${day(2)}`);

    // OVR-04: the contact sheet opens with the vehicle and the term, copies a value (this host has no async clipboard),
    // closes with Escape and returns focus to the link that opened it.
    const contactLink = page.locator("section[aria-labelledby='check-title']").getByRole("link", { name: "Skontaktuj się", exact: true });
    await contactLink.focus();
    await page.keyboard.press("Enter");
    const sheet = page.getByRole("dialog", { name: "Skontaktuj się" });
    await expect(sheet).toBeVisible();
    await expect(sheet.getByText("Alfa Atlas", { exact: true })).toBeVisible();
    await expect(sheet.getByRole("link", { name: /Zadzwoń/ })).toHaveAttribute("href", "tel:+48600000222");
    await sheet.getByRole("button", { name: "Kopiuj: Telefon +48 600 000 222" }).click();
    await expect(sheet.getByText("Skopiowano: Telefon +48 600 000 222")).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Kopiuj treść wiadomości" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(contactLink).toBeFocused();
    expect(new URL(page.url()).pathname).toBe(`/pojazdy/${slug}/`);
    // Without script the same link leads to the contact page with the vehicle and the term.
    const noScript = await browser.newContext({ javaScriptEnabled: false });
    try {
      const plain = await noScript.newPage();
      await plain.goto(`${origin}/pojazdy/${slug}/?from=${day(1)}&to=${day(2)}`);
      await plain.locator("section[aria-labelledby='check-title']").getByRole("link", { name: "Skontaktuj się", exact: true }).click();
      await expect(plain).toHaveURL(`${origin}/kontakt/?vehicle=${slug}&from=${day(1)}&to=${day(2)}`);
      await expect(plain.getByRole("heading", { name: "Twoje zapytanie" })).toBeVisible();
    } finally {
      await noScript.close();
    }
    await pickRange(page, day(4), day(6));
    await expect(page.getByText("Pojazd nie jest dostępny w całym wybranym terminie")).toBeVisible();
    await expect(page.getByRole("link", { name: "Skontaktuj się po alternatywę" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Zmień termin" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Zobacz pojazdy dostępne w tym terminie", exact: true }))
      .toHaveAttribute("href", `/pojazdy/?from=${day(4)}&to=${day(6)}`);
    if (process.env.PUB_SHOTS) {
      for (const [label, width, height] of [["m", 390, 844], ["d", 1440, 1024]] as const) {
        await page.setViewportSize({ width, height });
        await page.screenshot({ path: `${process.env.PUB_SHOTS}/pub-03-detail-${label}.png`, fullPage: true });
      }
    }
    // The blocked days are named as unavailable in text (not only by shape).
    await expect(page.locator("td:has(button[aria-label*='niedostępny'])").first()).toBeVisible();
    // Inside the chosen range an unavailable day keeps its own marker (dashed inverse outline) that an available one lacks.
    const blocked = page.locator("td:has(button[aria-label*='niedostępny, wybrany zakres'])").first();
    const free = page.locator("td:has(button[aria-label*=', dostępny, wybrany zakres'])").first();
    await expect(blocked).toHaveCSS("outline-style", "dashed");
    await expect(blocked).toHaveCSS("text-decoration-line", "line-through");
    // The calendar shows the month of the range's end; when the range starts in the month before (e.g. 30.11–02.12), its
    // available first day is a neighbouring-month cell without a button there, so that day is checked in its own month.
    if (day(4).slice(0, 7) !== day(6).slice(0, 7)) {
      const title = page.locator("#calendar-title");
      const shown = ((await title.textContent()) ?? "").trim();
      await page.getByRole("link", { name: "Poprzedni miesiąc" }).click();
      await expect(title).not.toHaveText(shown);
    }
    await expect(free).toHaveCSS("outline-style", "none");
    await expect(free).toHaveCSS("text-decoration-line", "none");
    const html = (await rawGet(port, host, `/pojazdy/${slug}/?from=${day(4)}&to=${day(6)}`)).body;
    for (const secret of ["DET-REF-SECRET", "DET-NOTE-SECRET", "MAINTENANCE"]) expect(html).not.toContain(secret);
    // A past start is explained, not silently accepted.
    await page.goto(`${origin}/pojazdy/${slug}/?from=2020-01-01&to=2020-01-02`);
    await expect(page.getByRole("alert").filter({ hasText: "przeszłości" })).toBeVisible();

    // Optional data missing: no empty section, no price placeholder.
    await page.goto(`${origin}/pojazdy/${bareSlug}/`);
    await expect(page.getByRole("heading", { level: 1, name: "Alfa Prosty" })).toBeVisible();
    await expect(page.getByText("Cena na zapytanie")).toBeVisible();
    await expect(page.getByText("0 zł")).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Opis pojazdu" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Wyposażenie" })).toHaveCount(0);
    await expect(page.getByRole("region", { name: /Zdjęcia/ })).toHaveCount(0);
    expect(csp).toEqual([]);

    // Old slug: 308 to the new page with the query kept.
    await db.slugRedirect.create({ data: { organizationId: org, vehicleId: car, oldSlug: "stary-atlas" } });
    const moved = await rawGet(port, host, `/pojazdy/stary-atlas/?from=${day(1)}&to=${day(2)}`);
    expect(moved.status).toBe(308);
    expect(moved.location).toBe(`/pojazdy/${slug}/?from=${day(1)}&to=${day(2)}`);

    // Unpublished: the very next request is the neutral 404; so is an unknown slug.
    await db.vehicle.update({ where: { id: car }, data: { status: "UNPUBLISHED" } });
    for (const path of [`/pojazdy/${slug}/`, "/pojazdy/nie-ma/", "/pojazdy/stary-atlas/"]) {
      const gone = await rawGet(port, host, path);
      expect(gone.status, path).toBe(404);
      expect(gone.body, path).not.toContain("Alfa Atlas");
    }

    // Disabled company: the whole site, vehicle page included, is one neutral page.
    await db.organization.update({ where: { id: org }, data: { publicRequiresPaid: true } });
    await db.serviceAccess.update({ where: { organizationId: org }, data: { paidThrough: sqlDate(day(-1)) } });
    const closed = await rawGet(port, host, `/pojazdy/${bareSlug}/`);
    expect(closed.status).toBe(404);
    expect(closed.body).toContain("Ta strona jest obecnie niedostępna");
    expect(closed.body).not.toContain("Alfa Prosty");
  } finally {
    await db.slugRedirect.deleteMany({ where: { organizationId: org } });
    await db.availabilityBlock.deleteMany({ where: { organizationId: org } });
    await db.vehicleImage.deleteMany({ where: { organizationId: org } });
    await db.vehicleFeature.deleteMany({ where: { organizationId: org } });
    await db.vehicle.deleteMany({ where: { organizationId: org } });
    await db.vehicleCategory.deleteMany({ where: { id: cat } });
    await db.hostMapping.deleteMany({ where: { organizationId: org } });
    await db.siteSettings.deleteMany({ where: { organizationId: org } });
    await db.serviceAccess.deleteMany({ where: { organizationId: org } });
    await db.organization.deleteMany({ where: { id: org } });
    await db.$disconnect();
  }
});
