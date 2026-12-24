import { randomUUID } from "node:crypto";
import { expect, test, type Locator, type WebSocketRoute } from "@playwright/test";
import { createPrismaClient } from "../../src/lib/prisma";
import { FIXTURE } from "../../scripts/fixture-ids";
import { verifiedFixtureSession } from "../fixtures/verified-session";

test.use({ launchOptions: { args: ["--host-resolver-rules=MAP *.example.test 127.0.0.1"] } });

// #486: on a low screen the history of the company chat shrank to its own padding while a longer message was being written.
// The company name has the form's limit of 120 characters: its line above the history takes the most room then.
const NAME = "Wypożyczalnia Samochodów Dostawczych i Osobowych Kowalski, Nowak i Wspólnicy Spółka z ograniczoną odpowiedzialnością Poł";

/** The element's box, the box of the fixed bottom navigation (if shown) and whether the element is really on top at its
    centre and at both horizontal edges. */
const seen = (target: Locator) => target.evaluate((element) => {
  const box = element.getBoundingClientRect();
  const nav = document.querySelector('nav[aria-label="Nawigacja mobilna"]');
  const floor = nav && nav.getClientRects().length > 0 ? nav.getBoundingClientRect().top : window.innerHeight;
  const hit = (y: number) => { const top = document.elementFromPoint(box.left + box.width / 2, y); return !!top && (top === element || element.contains(top)); };
  return { onScreen: box.top >= 0 && box.bottom <= floor, uncovered: hit(box.top + 2) && hit(box.top + box.height / 2) && hit(box.bottom - 2) };
});
const CLEAR = { onScreen: true, uncovered: true };

for (const { width, height, navigation } of [{ width: 320, height: 568, navigation: true }, { width: 844, height: 390, navigation: false }]) {
  test(`czat firmy ${width}x${height}: ostatnia wiadomość zostaje widoczna przy pisaniu 1, 5 i 14 linii`, async ({ page, context, baseURL }) => {
    if (!baseURL) throw new Error("Missing trusted ingress URL");
    await page.setViewportSize({ width, height });
    const db = createPrismaClient(process.env.DATABASE_URL ?? "");
    const tag = randomUUID().slice(0, 8);
    const org = randomUUID();
    const user = randomUUID();
    const host = `chat-low-${tag}.example.test`;
    let session: Awaited<ReturnType<typeof verifiedFixtureSession>> | null = null;
    const sockets: WebSocketRoute[] = [];
    const at = (seq: number) => new Date(Date.UTC(2026, 10, 9, 8, 0, seq));
    try {
      await db.organization.create({ data: { id: org, slug: `chat-low-${tag}`, name: NAME, firstAdminRegisteredAt: new Date() } });
      await db.user.create({ data: { id: user, name: "Czat niski ekran", email: `chat-low-${tag}@example.test`, role: "ADMIN_FIRMY",
        organizationId: org, emailVerified: true, twoFactorEnabled: true } });
      await db.hostMapping.create({ data: { hostname: host, area: "COMPANY_ADMIN", organizationId: org, status: "ACTIVE" } });
      const conversation = await db.conversation.create({ data: { organizationId: org, lastSeq: 40, activityAt: at(40) } });
      await db.chatMessage.createMany({ data: Array.from({ length: 40 }, (_, index) => ({ organizationId: org, conversationId: conversation.id,
        senderId: FIXTURE.users[2], clientMessageId: randomUUID(), seq: index + 1, body: `wiadomość ${index + 1}`, createdAt: at(index + 1) })) });
      session = await verifiedFixtureSession(db, user);
      await page.routeWebSocket(/\/ws\?/, (route) => { sockets.push(route); });
      const origin = `http://${host}:${new URL(baseURL).port}`;
      const [name, ...rest] = session.cookie.split("=");
      await context.addCookies([{ name, value: rest.join("="), url: origin }]);
      await page.goto(`${origin}/admin/czat/`);

      const history = page.getByRole("log", { name: "Historia rozmowy" });
      const composer = page.getByRole("textbox", { name: "Napisz wiadomość do Auterva", exact: true });
      const send = page.getByRole("button", { name: "Wyślij", exact: true });
      const bubble = (text: string) => history.locator("article").filter({ has: page.getByText(text, { exact: true }) });
      await expect(bubble("wiadomość 40")).toBeVisible();
      await expect.poll(() => sockets.length).toBe(1);
      sockets[0].send(JSON.stringify({ type: "ready", protocol: 1, role: "ADMIN_FIRMY", conversationId: conversation.id, cursor: null, backlog: "none",
        state: { ownMessageId: null, ownSeq: 0, peerMessageId: null, peerSeq: 0, unread: 0 } }));
      await expect(page.getByText("Łączenie…")).toHaveCount(0);
      expect(await page.locator('nav[aria-label="Nawigacja mobilna"]').isVisible()).toBe(navigation);

      let newest = 40;
      for (const lines of [1, 5, 14]) {
        await test.step(`${lines} linii`, async () => {
          await composer.fill(Array.from({ length: lines }, (_, index) => `linia ${index + 1}`).join("\n"));
          await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
          // The whole newest message is on screen inside the history, next to the field and "Wyślij" above the navigation.
          await expect.soft(bubble(`wiadomość ${newest}`)).toBeInViewport({ ratio: 1 });
          expect.soft(await seen(bubble(`wiadomość ${newest}`)), `ostatnia wiadomość, ${lines} linii`).toEqual(CLEAR);
          expect.soft(await seen(composer), `pole, ${lines} linii`).toEqual(CLEAR);
          expect.soft(await seen(send), `„Wyślij”, ${lines} linii`).toEqual(CLEAR);

          // A message that arrives while older ones are read: the button floats inside the history, clear of "Wyślij".
          // Waits for the scroll event: only then does the panel know that the reader left the newest message.
          await history.evaluate((element) => new Promise<void>((resolve) => {
            element.addEventListener("scroll", () => requestAnimationFrame(() => resolve()), { once: true });
            element.scrollTop = 0;
          }));
          newest += 1;
          sockets[0].send(JSON.stringify({ type: "message", conversationId: conversation.id, cursor: null, message: { id: randomUUID(),
            clientMessageId: null, body: `wiadomość ${newest}`, senderRole: "SUPERADMIN_AUTERVA", own: false, createdAt: at(newest).toISOString() } }));
          const button = page.getByRole("button", { name: "Nowe wiadomości (1)", exact: true });
          await expect(button).toBeVisible();
          const [buttonBox, listBox, sendBox] = await Promise.all([button.boundingBox(), history.boundingBox(), send.boundingBox()]);
          if (!buttonBox || !listBox || !sendBox) throw new Error("Missing boxes");
          expect.soft(buttonBox.y, `„Nowe wiadomości” od góry, ${lines} linii`).toBeGreaterThanOrEqual(listBox.y);
          expect.soft(buttonBox.y + buttonBox.height, `„Nowe wiadomości” od dołu, ${lines} linii`).toBeLessThanOrEqual(listBox.y + listBox.height);
          expect.soft(buttonBox.y + buttonBox.height, `„Nowe wiadomości” nad „Wyślij”, ${lines} linii`).toBeLessThanOrEqual(sendBox.y);
          await button.click();
          await expect(button).toHaveCount(0);
          await expect(bubble(`wiadomość ${newest}`)).toBeInViewport();
        });
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    } finally {
      await session?.dispose();
      await db.conversationReadCursor.deleteMany({ where: { organizationId: org } });
      await db.chatMessage.deleteMany({ where: { organizationId: org } });
      await db.conversation.deleteMany({ where: { organizationId: org } });
      await db.user.deleteMany({ where: { id: user } });
      await db.hostMapping.deleteMany({ where: { organizationId: org } });
      await db.organization.deleteMany({ where: { id: org } });
      await db.$disconnect();
    }
  });
}
