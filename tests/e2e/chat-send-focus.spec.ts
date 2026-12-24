import { randomUUID } from "node:crypto";
import { expect, test, type BrowserContext, type Locator, type Page, type WebSocketRoute } from "@playwright/test";
import { createPrismaClient } from "../../src/lib/prisma";
import { FIXTURE } from "../../scripts/fixture-ids";
import { ensureControlledSuperadminMfa, resetPlatformApiBudget, verifiedFixtureSession } from "../fixtures/verified-session";

test.use({ launchOptions: { args: ["--host-resolver-rules=MAP *.example.test 127.0.0.1"] } });
test.use({ hasTouch: true });

// The form's limit of 120 characters: the lines above the history take the most room then.
const LONG_NAME = "Wypożyczalnia Samochodów Dostawczych i Osobowych Kowalski, Nowak i Wspólnicy Spółka z ograniczoną odpowiedzialnością Poł";
const at = (seq: number) => new Date(Date.UTC(2026, 10, 9, 8, 0, seq)).toISOString();

type Chat = { history: Locator; composer: Locator; send: Locator; push: (message: { id: string; clientMessageId: string | null; body: string; own: boolean }) => void };

/** Opens the company chat or the same conversation in the superadmin inbox, with 40 messages of the other side. */
async function withChat({ page, context, baseURL }: { page: Page; context: BrowserContext; baseURL: string | undefined }, superadmin: boolean, name: string, run: (chat: Chat) => Promise<void>) {
  if (!baseURL) throw new Error("Missing trusted ingress URL");
  const db = createPrismaClient(process.env.DATABASE_URL ?? "");
  const tag = randomUUID().slice(0, 8);
  const org = randomUUID();
  const user = randomUUID();
  const host = `chat-send-${tag}.example.test`;
  const platformHost = `chat-send-platform-${tag}.example.test`;
  let session: Awaited<ReturnType<typeof verifiedFixtureSession>> | null = null;
  const sockets: WebSocketRoute[] = [];
  try {
    await db.organization.create({ data: { id: org, slug: `chat-send-${tag}`, name, firstAdminRegisteredAt: new Date() } });
    await db.user.create({ data: { id: user, name: "Czat wysyłka", email: `chat-send-${tag}@example.test`, role: "ADMIN_FIRMY",
      organizationId: org, emailVerified: true, twoFactorEnabled: true } });
    await db.hostMapping.create({ data: { hostname: host, area: "COMPANY_ADMIN", organizationId: org, status: "ACTIVE" } });
    await db.hostMapping.create({ data: { hostname: platformHost, area: "PLATFORM", status: "ACTIVE" } });
    const conversation = await db.conversation.create({ data: { organizationId: org, lastSeq: 40, activityAt: at(40) } });
    await db.chatMessage.createMany({ data: Array.from({ length: 40 }, (_, index) => ({ organizationId: org, conversationId: conversation.id,
      senderId: superadmin ? user : FIXTURE.users[2], clientMessageId: randomUUID(), seq: index + 1, body: `wiadomość ${index + 1}`, createdAt: at(index + 1) })) });
    if (superadmin) {
      await ensureControlledSuperadminMfa(db, FIXTURE.users[2]);
      await resetPlatformApiBudget(db, FIXTURE.users[2]);
    }
    session = await verifiedFixtureSession(db, superadmin ? FIXTURE.users[2] : user);
    await page.routeWebSocket(/\/ws\?/, (route) => { sockets.push(route); });
    const origin = `http://${superadmin ? platformHost : host}:${new URL(baseURL).port}`;
    const [cookie, ...rest] = session.cookie.split("=");
    await context.addCookies([{ name: cookie, value: rest.join("="), url: origin }]);
    await page.goto(superadmin ? `${origin}/wiadomosci/?firma=${org}` : `${origin}/admin/czat/`);
    const history = page.getByRole("log", { name: "Historia rozmowy" });
    await expect(history.getByText("wiadomość 40", { exact: true })).toBeVisible();
    await expect.poll(() => sockets.length).toBe(1);
    sockets[0].send(JSON.stringify({ type: "ready", protocol: 1, role: superadmin ? "SUPERADMIN_AUTERVA" : "ADMIN_FIRMY",
      conversationId: conversation.id, cursor: null, backlog: "none", state: { ownMessageId: null, ownSeq: 0, peerMessageId: null, peerSeq: 0, unread: 0 } }));
    await expect(page.getByText("Łączenie…")).toHaveCount(0);
    await run({
      history, composer: page.getByRole("textbox", { name: /^Napisz wiadomość do / }), send: page.getByRole("button", { name: "Wyślij", exact: true }),
      push: (message) => sockets[0].send(JSON.stringify({ type: "message", conversationId: conversation.id, cursor: null,
        message: { ...message, senderRole: message.own === superadmin ? "SUPERADMIN_AUTERVA" : "ADMIN_FIRMY", createdAt: at(50) } })),
    });
  } finally {
    await db.hostMapping.deleteMany({ where: { hostname: platformHost } });
    await session?.dispose();
    await db.conversationReadCursor.deleteMany({ where: { organizationId: org } });
    await db.chatMessage.deleteMany({ where: { organizationId: org } });
    await db.conversation.deleteMany({ where: { organizationId: org } });
    await db.user.deleteMany({ where: { id: user } });
    await db.hostMapping.deleteMany({ where: { organizationId: org } });
    await db.organization.deleteMany({ where: { id: org } });
    await db.$disconnect();
  }
}

const frames = (page: Page) => page.evaluate(() => new Promise<void>((resolve) => {
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
}));
const toEnd = (history: Locator) => history.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);
const readOlder = async (page: Page, history: Locator) => {
  await frames(page); // a field that has just grown puts the history back in place first
  await history.evaluate((element) => { element.scrollTop = 200; });
  await frames(page);
  expect(await toEnd(history), "czyta starsze").toBeGreaterThan(1000);
};

// #519: the WebSocket frame may bring the own message before the HTTP answer that used to mark the reader as "at the newest".
for (const superadmin of [false, true]) {
  test(`${superadmin ? "skrzynka superadmina" : "czat firmy"}: własna wiadomość jest widoczna po wysłaniu ze starszych, cudza nie przewija`, async ({ page, context, baseURL }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await withChat({ page, context, baseURL }, superadmin, "Wysyłka Rent", async ({ history, composer, send, push }) => {
      for (const first of ["WebSocket", "HTTP"] as const) {
        await test.step(`najpierw ${first}`, async () => {
          const body = `moja, najpierw ${first}`;
          const bubble = history.locator("[data-message-id]").filter({ hasText: body });
          let answered = false;
          await page.route(/\/messages\/$/, async (route) => {
            const sent = route.request().postDataJSON() as { clientMessageId: string; body: string };
            const message = { id: randomUUID(), clientMessageId: sent.clientMessageId, body: sent.body, own: true };
            if (first === "WebSocket") {
              push(message);
              await expect(bubble).toHaveCount(1);
              await frames(page);
            }
            await route.fulfill({ status: 201, json: { message: { ...message, senderRole: superadmin ? "SUPERADMIN_AUTERVA" : "ADMIN_FIRMY", createdAt: at(50) }, deduplicated: false } });
            answered = true;
          });
          await composer.fill(body);
          await readOlder(page, history);
          await send.click();
          await expect.poll(() => answered).toBe(true);
          await expect(page.getByText("Wiadomość wysłana.")).toHaveCount(1);
          await frames(page);
          await expect.soft(bubble).toHaveCount(1);
          await expect.soft(bubble).toBeInViewport({ ratio: 1 });
          expect.soft(await toEnd(history), "odległość od końca").toBeLessThanOrEqual(1);
          await page.unroute(/\/messages\/$/);
        });
      }

      await test.step("cudza wiadomość", async () => {
        await readOlder(page, history);
        const before = await history.evaluate((element) => element.scrollTop);
        push({ id: randomUUID(), clientMessageId: null, body: "cudza", own: false });
        await expect(page.getByRole("button", { name: "Nowe wiadomości (1)", exact: true })).toBeVisible();
        await frames(page);
        expect(await history.evaluate((element) => element.scrollTop)).toBe(before);
      });
    });
  });
}

/** Room under the field above the bottom navigation (or the edge of the screen) and room over it; negative = covered. */
const room = async (page: Page, composer: Locator) => {
  await frames(page);
  return composer.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const nav = document.querySelector('nav[aria-label="Nawigacja mobilna"]');
    const floor = nav && nav.getClientRects().length > 0 ? nav.getBoundingClientRect().top : window.innerHeight;
    return { under: Math.round(floor - box.bottom), over: Math.round(box.top), floor, focused: document.activeElement === element, page: Math.round(window.scrollY) };
  });
};

/** The focus ring: 2 px outline, 2 px away from the field. */
const RING = 4;
// #515: on a low screen the focused field stayed partly under the edge of the screen or the bottom navigation until typing.
for (const superadmin of [false, true]) {
  for (const { width, height, name } of [{ width: 844, height: 390, name: "Fokus Rent" }, { width: 844, height: 390, name: LONG_NAME }, { width: 720, height: 450, name: LONG_NAME }]) {
    test(`${superadmin ? "skrzynka superadmina" : "czat firmy"} ${width}x${height}, nazwa ${name.length} znaków: pole z fokusem widać w całości`, async ({ page, context, baseURL }) => {
      await page.setViewportSize({ width, height });
      await withChat({ page, context, baseURL }, superadmin, name, async ({ history, composer }) => {
        const visible = async (what: string) => {
          const seen = await room(page, composer);
          expect.soft(seen.focused, `${what}: fokus`).toBe(true);
          expect.soft(seen.under, `${what}: od dołu`).toBeGreaterThanOrEqual(RING);
          expect.soft(seen.over, `${what}: od góry`).toBeGreaterThanOrEqual(RING);
        };
        /** Only the upper 12 px of the field are in view; the click or tap goes there. */
        const sliver = async () => {
          await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); window.scrollTo(0, 0); });
          const { over, floor } = await room(page, composer);
          await page.evaluate((by) => window.scrollBy(0, by), over + 12 - floor);
          const seen = await room(page, composer);
          const placed = await composer.boundingBox();
          if (!placed) throw new Error("Missing field");
          return { x: placed.x + 30, y: placed.y + 6, seen };
        };

        for (const text of ["", "szkic wiadomości"]) {
          await composer.fill(text);
          const mouse = await sliver();
          await page.mouse.move(mouse.x, mouse.y);
          await page.mouse.down();
          await page.mouse.move(mouse.x + 1, mouse.y);
          expect.soft((await room(page, composer)).page, "strona stoi do puszczenia przycisku").toBe(mouse.seen.page);
          await page.mouse.up();
          await visible(`kliknięcie, „${text}”`);
          expect.soft(await composer.evaluate((element: HTMLTextAreaElement) => element.selectionEnd - element.selectionStart), "bez zaznaczenia").toBe(0);

          const touch = await sliver();
          await page.touchscreen.tap(touch.x, touch.y);
          await visible(`dotknięcie, „${text}”`);
        }

        await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); window.scrollTo(0, 0); });
        await history.evaluate((element) => element.focus({ preventScroll: true }));
        for (let step = 0; step < 4 && !(await room(page, composer)).focused; step += 1) await page.keyboard.press("Tab");
        await visible("Tab");
      });
    });
  }

  test(`${superadmin ? "skrzynka superadmina" : "czat firmy"}: na zwykłym ekranie strona nie skacze przy wejściu w pole`, async ({ page, context, baseURL }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await withChat({ page, context, baseURL }, superadmin, "Fokus Rent", async ({ history, composer }) => {
      for (const size of [{ width: 390, height: 844 }, { width: 1440, height: 900 }]) {
        await page.setViewportSize(size);
        const start = await room(page, composer);
        await composer.click();
        expect.soft(await room(page, composer), `kliknięcie ${size.width}`).toEqual({ ...start, focused: true });
        await history.focus();
        for (let step = 0; step < 4 && !(await room(page, composer)).focused; step += 1) await page.keyboard.press("Tab");
        expect.soft(await room(page, composer), `Tab ${size.width}`).toEqual({ ...start, focused: true });
        await composer.blur();
      }
    });
  });
}

// #526, remarks from the QA of #522.
for (const superadmin of [false, true]) {
  const who = superadmin ? "skrzynka superadmina" : "czat firmy";
  /** Scrolls the page so that only the given part of the field shows above the edge of the screen or the navigation. */
  const uncover = async (page: Page, composer: Locator, part: number, exactly = true) => {
    await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); window.scrollTo(0, 0); });
    const { over, floor } = await room(page, composer);
    await page.evaluate((by) => window.scrollBy(0, by), over + part - floor);
    const box = await composer.boundingBox();
    if (!box) throw new Error("Missing field");
    if (exactly) expect(Math.round((await room(page, composer)).floor - box.y), "odsłonięta część pola").toBe(part);
    return box;
  };
  const whole = async (page: Page, composer: Locator, what: string) => {
    const seen = await room(page, composer);
    expect.soft(seen.focused, `${what}: fokus`).toBe(true);
    expect.soft(seen.under, `${what}: od dołu`).toBeGreaterThanOrEqual(RING);
    expect.soft(seen.over, `${what}: od góry`).toBeGreaterThanOrEqual(RING);
  };

  test(`${who}: dwuklik, prawy przycisk i puszczenie poza częściowo zasłoniętym polem`, async ({ page, context, baseURL }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    await withChat({ page, context, baseURL }, superadmin, LONG_NAME, async ({ composer }) => {
      await composer.fill("szkic wiadomości do firmy");
      const selected = () => composer.evaluate((element: HTMLTextAreaElement) => element.value.slice(element.selectionStart, element.selectionEnd).trim());
      for (const part of [30, 35, 40, 50]) {
        // Near the start and the end of the word: the caret of the first click stands before or behind it.
        for (const x of [22, 48]) {
          const box = await uncover(page, composer, part);
          await page.mouse.dblclick(box.x + x, box.y + 27);
          await frames(page);
          expect.soft(await selected(), `dwuklik, widać ${part} px, x ${x}`).toBe("szkic");
          await whole(page, composer, `dwuklik, widać ${part} px`);
        }
      }

      const right = await uncover(page, composer, 35);
      await page.mouse.click(right.x + 30, right.y + 27, { button: "right" });
      await whole(page, composer, "prawy przycisk");
      await page.keyboard.press("Escape");

      // A press on selected text drags it: the browser then sends dragend and no mouseup. Linux starts the drag at once,
      // macOS only after a short hold.
      await page.evaluate(() => window.addEventListener("dragstart", () => { document.documentElement.dataset.dragged = "true"; }));
      for (const drag of [false, true]) {
        const what = drag ? "przeciągnięcie zaznaczonego tekstu poza pole" : "puszczenie poza polem";
        await composer.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(0, 0));
        const press = await uncover(page, composer, 35);
        const { page: before } = await room(page, composer);
        // WebKit drags only from a focused field: the text is selected there and the page scrolled afterwards.
        if (drag) await composer.evaluate((element: HTMLTextAreaElement, top) => { element.focus(); element.setSelectionRange(0, 5); window.scrollTo(0, top); }, before);
        await page.mouse.move(press.x + 30, press.y + 27);
        await page.mouse.down();
        if (drag) await page.waitForTimeout(400);
        await page.mouse.move(press.x + 30, press.y - 60, { steps: 3 });
        expect.soft((await room(page, composer)).page, `${what}: strona stoi do puszczenia przycisku`).toBe(before);
        await page.mouse.up();
        await whole(page, composer, what);
        expect.soft(await page.evaluate(() => document.documentElement.dataset.dragged === "true"), `${what}: czy przeglądarka przeciągała tekst`).toBe(drag);
      }

      // With the whole text selected before: the clicked word counts, not the start of the old selection.
      await composer.evaluate((element: HTMLTextAreaElement) => element.select());
      const last = await uncover(page, composer, 40);
      const width = await composer.evaluate((element: HTMLTextAreaElement) => {
        const context = document.createElement("canvas").getContext("2d");
        if (!context) throw new Error("Missing canvas");
        context.font = getComputedStyle(element).font;
        return context.measureText(element.value).width;
      });
      await page.mouse.dblclick(last.x + 16 + width - 12, last.y + 27);
      await frames(page);
      expect.soft(await selected(), "dwuklik w zaznaczonym tekście").toBe("firmy");
    });
  });

  test(`${who}: puszczenie na nieaktywnym „Wyślij” odsłania całe pole`, async ({ page, context, baseURL }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    await withChat({ page, context, baseURL }, superadmin, LONG_NAME, async ({ composer, send }) => {
      const releaseOnSend = async (what: string) => {
        await expect(send).toBeDisabled();
        const press = await uncover(page, composer, 35);
        const { page: before } = await room(page, composer);
        const button = await send.boundingBox();
        if (!button) throw new Error("Missing button");
        const y = press.y + 27;
        await page.mouse.move(press.x + press.width - 6, y);
        await page.mouse.down();
        await page.mouse.move(button.x + button.width / 2, y, { steps: 3 });
        expect.soft((await room(page, composer)).page, `${what}: strona stoi do puszczenia przycisku`).toBe(before);
        expect(await send.evaluate((element, point) => element.contains(document.elementFromPoint(point.x, point.y)), { x: button.x + button.width / 2, y }), `${what}: mysz nad „Wyślij”`).toBe(true);
        await page.mouse.up();
        await frames(page);
        await whole(page, composer, what);
      };
      await releaseOnSend("puste pole");

      await page.route(/\/messages\/$/, (route) => route.abort());
      await composer.fill("bez odpowiedzi");
      await send.click();
      await expect(page.getByText("Niepewny wynik wysyłki")).toHaveCount(1);
      await composer.fill("następny szkic");
      await releaseOnSend("szkic przy niepewnej wiadomości");
    });
  });

  test(`${who}: po dwukliku puszczonym na nieaktywnym „Wyślij” następne kliknięcie stawia kursor`, async ({ page, context, baseURL }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    await withChat({ page, context, baseURL }, superadmin, LONG_NAME, async ({ composer, send }) => {
      const selected = () => composer.evaluate((element: HTMLTextAreaElement) => element.value.slice(element.selectionStart, element.selectionEnd));
      await page.route(/\/messages\/$/, (route) => route.abort());
      await composer.fill("bez odpowiedzi");
      await send.click();
      await expect(page.getByText("Niepewny wynik wysyłki")).toHaveCount(1);
      await composer.fill("następny szkic wiadomości");
      await expect(send).toBeDisabled();

      const box = await uncover(page, composer, 35);
      await page.mouse.click(box.x + 30, box.y + 27);
      await page.mouse.down({ clickCount: 2 });
      const button = await send.boundingBox();
      if (!button) throw new Error("Missing button");
      await page.mouse.move(button.x + button.width / 2, button.y + button.height / 2, { steps: 3 });
      await page.mouse.up({ clickCount: 2 });
      await frames(page);
      expect.soft(await selected(), "dwuklik").toBe("następny");

      const field = await composer.boundingBox();
      if (!field) throw new Error("Missing field");
      await page.mouse.click(field.x + 120, field.y + 27);
      await frames(page);
      expect.soft((await room(page, composer)).focused, "następne kliknięcie: fokus").toBe(true);
      expect.soft(await selected(), "następne kliknięcie: bez zaznaczenia").toBe("");
    });
  });

  for (const { width, height } of [{ width: 844, height: 390 }, { width: 320, height: 568 }, { width: 720, height: 450 }]) {
    test(`${who} ${width}x${height}: rosnące pole zostaje w całości na ekranie, a strona nie skacze przy każdym znaku`, async ({ page, context, baseURL }) => {
      await page.setViewportSize({ width, height });
      await withChat({ page, context, baseURL }, superadmin, LONG_NAME, async ({ composer }) => {
        // The field stands right above the edge of the screen or the navigation, so every new line would leave the screen.
        // At 320x568 the inbox shows the whole field without scrolling: it reaches the navigation after a few lines.
        const box = await uncover(page, composer, 20, !(superadmin && width === 320));
        await page.mouse.click(box.x + 30, box.y + 10);
        for (let line = 1; line <= 9; line += 1) {
          if (line > 1) await page.keyboard.press("Enter");
          await whole(page, composer, `linia ${line}`);
          const { page: before } = await room(page, composer);
          for (const letter of "abc") {
            await page.keyboard.type(letter);
            expect.soft((await room(page, composer)).page, `linia ${line}, znak ${letter}: strona`).toBe(before);
          }
        }
      });
    });
  }

  test(`${who}: po zgubionej odpowiedzi HTTP zostaje jeden dymek, a taka sama druga wiadomość jest osobna`, async ({ page, context, baseURL }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await withChat({ page, context, baseURL }, superadmin, "Wysyłka Rent", async ({ history, composer, send, push }) => {
      const body = "ta sama treść";
      const bubbles = history.locator("article").filter({ hasText: body });
      let delivered = true;
      let lost = 0;
      await page.route(/\/messages\/$/, async (route) => {
        const sent = route.request().postDataJSON() as { clientMessageId: string; body: string };
        if (delivered) {
          push({ id: randomUUID(), clientMessageId: sent.clientMessageId, body: sent.body, own: true });
          await expect(history.locator("[data-message-id]").filter({ hasText: body })).toHaveCount(1);
        }
        await route.abort();
        lost += 1;
      });
      await composer.fill(body);
      await send.click();
      await expect.poll(() => lost).toBe(1);
      await frames(page);
      await expect(bubbles).toHaveCount(1);
      await expect(page.getByText("Niepewny wynik wysyłki")).toHaveCount(0);
      await expect(page.getByText("Wiadomość wysłana.")).toHaveCount(1);

      // The same text once more, this time without any sign from the server: its own bubble, honestly uncertain.
      delivered = false;
      await composer.fill(body);
      await send.click();
      await expect.poll(() => lost).toBe(2);
      await expect(page.getByText("Niepewny wynik wysyłki")).toHaveCount(1);
      await expect(bubbles).toHaveCount(2);
    });
  });
}
