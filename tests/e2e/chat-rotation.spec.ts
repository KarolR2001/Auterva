import { randomUUID } from "node:crypto";
import { expect, test, type Locator, type WebSocketRoute } from "@playwright/test";
import { createPrismaClient } from "../../src/lib/prisma";
import { FIXTURE } from "../../scripts/fixture-ids";
import { ensureControlledSuperadminMfa, resetPlatformApiBudget, verifiedFixtureSession } from "../fixtures/verified-session";

test.use({ launchOptions: { args: ["--host-resolver-rules=MAP *.example.test 127.0.0.1"] } });

// #506: after the phone was turned, the history no longer showed the newest message to a reader who had been looking at it.
const PORTRAIT = { width: 390, height: 844 };
const LANDSCAPE = { width: 844, height: 390 };

/** Two frames: the layout after the change, then the scroll event it may cause. */
const settled = (history: Locator) => history.evaluate(() => new Promise<void>((resolve) => {
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
}));
/** Messages drawn inside the history (at least 1 px), from the top, and the distance to its end. */
const view = async (history: Locator) => {
  await settled(history);
  return history.evaluate((element) => {
    const box = element.getBoundingClientRect();
    const shown = [...element.querySelectorAll<HTMLElement>("[data-message-id]")].map((message) => ({ id: message.dataset.messageId, rect: message.getBoundingClientRect() }))
      .filter(({ rect }) => rect.bottom >= box.top + 1 && rect.top <= box.bottom - 1);
    return { ids: shown.map(({ id }) => id), top: shown[0].rect.top - box.top, toEnd: element.scrollHeight - element.clientHeight - element.scrollTop,
      height: element.clientHeight, page: window.scrollY };
  });
};
const scrollHistory = (history: Locator, to: number) => history.evaluate((element, top) => new Promise<void>((resolve) => {
  element.addEventListener("scroll", () => requestAnimationFrame(() => resolve()), { once: true });
  element.scrollTop = top;
}), to);

for (const superadmin of [false, true]) {
  test(`${superadmin ? "skrzynka superadmina" : "czat firmy"}: obrót i mniejsza historia nie gubią miejsca czytania`, async ({ page, context, baseURL }) => {
    if (!baseURL) throw new Error("Missing trusted ingress URL");
    await page.setViewportSize(PORTRAIT);
    const db = createPrismaClient(process.env.DATABASE_URL ?? "");
    const tag = randomUUID().slice(0, 8);
    const org = randomUUID();
    const user = randomUUID();
    const companyHost = `chat-turn-${tag}.example.test`;
    const platformHost = `chat-turn-platform-${tag}.example.test`;
    let session: Awaited<ReturnType<typeof verifiedFixtureSession>> | null = null;
    const sockets: WebSocketRoute[] = [];
    const at = (seq: number) => new Date(Date.UTC(2026, 10, 9, 8, 0, seq));
    try {
      await db.organization.create({ data: { id: org, slug: `chat-turn-${tag}`, name: "Obrót Rent", firstAdminRegisteredAt: new Date() } });
      await db.user.create({ data: { id: user, name: "Czat obrót", email: `chat-turn-${tag}@example.test`, role: "ADMIN_FIRMY",
        organizationId: org, emailVerified: true, twoFactorEnabled: true } });
      await db.hostMapping.create({ data: { hostname: companyHost, area: "COMPANY_ADMIN", organizationId: org, status: "ACTIVE" } });
      await db.hostMapping.create({ data: { hostname: platformHost, area: "PLATFORM", status: "ACTIVE" } });
      const conversation = await db.conversation.create({ data: { organizationId: org, lastSeq: 30, activityAt: at(30) } });
      // Every third message wraps differently at the two widths, so the turn also changes the height of the content.
      await db.chatMessage.createMany({ data: Array.from({ length: 30 }, (_, index) => ({ organizationId: org, conversationId: conversation.id,
        senderId: superadmin ? user : FIXTURE.users[2], clientMessageId: randomUUID(), seq: index + 1, createdAt: at(index + 1),
        body: `wiadomość ${index + 1}${index % 3 === 0 ? ` o terminie odbioru samochodu${", dokumentach, kaucji i stanie licznika przy zwrocie".repeat(6)}` : ""}` })) });
      if (superadmin) {
        await ensureControlledSuperadminMfa(db, FIXTURE.users[2]);
        await resetPlatformApiBudget(db, FIXTURE.users[2]);
      }
      session = await verifiedFixtureSession(db, superadmin ? FIXTURE.users[2] : user);
      await page.routeWebSocket(/\/ws\?/, (route) => { sockets.push(route); });
      const origin = `http://${superadmin ? platformHost : companyHost}:${new URL(baseURL).port}`;
      const [name, ...rest] = session.cookie.split("=");
      await context.addCookies([{ name, value: rest.join("="), url: origin }]);
      await page.goto(superadmin ? `${origin}/wiadomosci/?firma=${org}` : `${origin}/admin/czat/`);

      const history = page.getByRole("log", { name: "Historia rozmowy" });
      const composer = page.getByRole("textbox", { name: /^Napisz wiadomość do / });
      await expect(history.getByText("wiadomość 30", { exact: true })).toBeVisible();
      await expect.poll(() => sockets.length).toBe(1);
      const ready = (route: WebSocketRoute, backlog: string) => route.send(JSON.stringify({ type: "ready", protocol: 1,
        role: superadmin ? "SUPERADMIN_AUTERVA" : "ADMIN_FIRMY", conversationId: conversation.id, cursor: null, backlog,
        state: { ownMessageId: null, ownSeq: 0, peerMessageId: null, peerSeq: 0, unread: 0 } }));
      ready(sockets[0], "none");
      await expect(page.getByText("Łączenie…")).toHaveCount(0);
      const newest = await history.locator("[data-message-id]").last().getAttribute("data-message-id");
      const atNewest = async (what: string) => {
        const seen = await view(history);
        expect.soft(seen.ids.at(-1), what).toBe(newest);
        expect.soft(seen.toEnd, `${what}: odległość od końca`).toBeLessThanOrEqual(1);
        expect.soft(seen.page, `${what}: strona`).toBe(0);
      };

      await test.step("przy najnowszej wiadomości", async () => {
        await atNewest("po wejściu");
        for (const [what, size] of [["poziomo", LANDSCAPE], ["z powrotem pionowo", PORTRAIT], ["niższe okno", { width: 390, height: 500 }], ["węższe okno", { width: 320, height: 844 }], ["pionowo", PORTRAIT]] as const) {
          await page.setViewportSize(size);
          await atNewest(what);
        }
        await composer.fill(Array.from({ length: 14 }, (_, index) => `linia ${index + 1}`).join("\n"));
        await atNewest("14 linii w polu");
        await composer.fill("");
        await atNewest("puste pole");
      });

      await test.step("w starszych wiadomościach", async () => {
        // From the middle of a message: its cut off part must not push it out when it wraps to fewer lines.
        // Without the browser's own scroll anchoring (older Safari has none) the panel alone has to keep the place.
        for (const [to, anchoring] of [[1, "auto"], [700, "auto"], [1, "none"], [700, "none"], [1130, "none"]] as const) {
          await history.evaluate((element, value) => element.style.setProperty("overflow-anchor", value), anchoring);
          await scrollHistory(history, to);
          const before = await view(history);
          for (const [what, size] of [["poziomo", LANDSCAPE], ["z powrotem pionowo", PORTRAIT], ["węższe okno", { width: 320, height: 844 }], ["znów pionowo", PORTRAIT], ["niższe okno", { width: 390, height: 500 }], ["pionowo", PORTRAIT]] as const) {
            await page.setViewportSize(size);
            const after = await view(history);
            expect.soft(after.ids[0], `${what}, przewinięcie ${to}, anchor ${anchoring}`).toBe(before.ids[0]);
            expect.soft(after.page, `${what}, przewinięcie ${to}, anchor ${anchoring}: strona`).toBe(0);
            if (size === PORTRAIT) expect.soft(Math.abs(after.top - before.top), `${what}, przewinięcie ${to}, anchor ${anchoring}: położenie`).toBeLessThanOrEqual(2);
          }
          await composer.fill(Array.from({ length: 14 }, (_, index) => `linia ${index + 1}`).join("\n"));
          const typing = await view(history);
          expect.soft(typing.ids[0], `14 linii, przewinięcie ${to}, anchor ${anchoring}`).toBe(before.ids[0]);
          await composer.fill("");
          await settled(history);
        }
      });

      await test.step("komunikat błędu luki przy najnowszej wiadomości", async () => {
        await scrollHistory(history, 1_000_000);
        const { height } = await view(history);
        await page.route(/\/messages\/\?.*after=/, (route) => route.fulfill({ status: 503, body: "" }));
        await sockets[0].close({ code: 4503, reason: "SHUTDOWN" });
        await expect.poll(() => sockets.length, { timeout: 15_000 }).toBe(2);
        ready(sockets[1], "refetch");
        await expect(page.getByTestId("chat-gap-alert")).toBeVisible();
        expect((await view(history)).height, "komunikat zabiera miejsce historii").toBeLessThan(height);
        await atNewest("z komunikatem");
        await page.setViewportSize(LANDSCAPE);
        await atNewest("z komunikatem poziomo");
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
  });
}
