import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { createAuth } from "../../src/lib/auth";
import { createPrismaClient } from "../../src/lib/prisma";
import { startRealtimeServer } from "../../src/modules/chat/realtime";
import { createRealtimeAuthority } from "../../src/modules/chat/resolve-tenant";
import { FIXTURE } from "../../scripts/fixture-ids";
import { ensureControlledSuperadminMfa, resetPlatformApiBudget, verifiedFixtureSession } from "../fixtures/verified-session";

// #426: the chat over a real WebSocket in a real browser. The trusted ingress forwards /ws and /ws/platform to the
// realtime process; this spec runs that process on E2E_WS_PORT, where nothing listens during the other specs.
// The empty conversation (#552) runs on *.localhost, so also in Safari: E2E_BROWSER=webkit pnpm test:e2e chat-live --project=trusted-ingress -g "pusta rozmowa"
const webkit = process.env.E2E_BROWSER === "webkit";
test.use({ browserName: webkit ? "webkit" : "chromium", launchOptions: webkit ? {} : { args: ["--host-resolver-rules=MAP *.example.test 127.0.0.1"] } });

test("czat na żywo przez ingress: licznik skrzynki, wiadomości, pisanie, odczyt i wznowienie po przerwie procesu WS", async ({ page, browser, baseURL }) => {
  test.setTimeout(120_000);
  if (!baseURL) throw new Error("Missing trusted ingress URL");
  const wsPort = Number(process.env.E2E_WS_PORT);
  const port = new URL(baseURL).port;
  const db = createPrismaClient(process.env.DATABASE_URL ?? "");
  const tag = randomUUID().slice(0, 8);
  const org = randomUUID();
  const adminId = randomUUID();
  const name = `Na żywo ${tag}`;
  const adminHost = `chat-live-${tag}.example.test`;
  const platformHost = `chat-live-platform-${tag}.example.test`;
  const adminOrigin = `http://${adminHost}:${port}`;
  const platformOrigin = `http://${platformHost}:${port}`;
  const startRealtime = () => startRealtimeServer({ db, databaseUrl: process.env.DATABASE_URL ?? "",
    authority: createRealtimeAuthority(db, createAuth(db)),
    config: { host: "127.0.0.1", port: wsPort, allowedHosts: new Set([`127.0.0.1:${wsPort}`]) } });
  let realtime: Awaited<ReturnType<typeof startRealtime>> | null = null;
  const sessions: Awaited<ReturnType<typeof verifiedFixtureSession>>[] = [];
  const cookie = (value: string, url: string) => ({ name: "better-auth.session_token", value: value.slice(value.indexOf("=") + 1), url });
  const operatorContext = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  try {
    await db.organization.create({ data: { id: org, slug: `chat-live-${tag}`, name, firstAdminRegisteredAt: new Date() } });
    await db.user.create({ data: { id: adminId, name: `Admin ${tag}`, email: `chat-live-${tag}@example.test`, role: "ADMIN_FIRMY",
      organizationId: org, emailVerified: true, twoFactorEnabled: true } });
    await db.hostMapping.createMany({ data: [
      { hostname: adminHost, area: "COMPANY_ADMIN", organizationId: org, status: "ACTIVE" },
      { hostname: platformHost, area: "PLATFORM", status: "ACTIVE" },
    ] });
    await ensureControlledSuperadminMfa(db, FIXTURE.users[2]);
    await resetPlatformApiBudget(db, FIXTURE.users[2]);
    sessions.push(await verifiedFixtureSession(db, adminId), await verifiedFixtureSession(db, FIXTURE.users[2]));
    await page.context().addCookies([cookie(sessions[0].cookie, adminOrigin)]);
    await operatorContext.addCookies([cookie(sessions[1].cookie, platformOrigin)]);
    realtime = await startRealtime();

    const opened: string[] = [];
    const watch = (target: Page) => target.on("websocket", (socket) => { opened.push(socket.url()); });
    const operator = await operatorContext.newPage();
    watch(page);
    watch(operator);
    const online = (target: Page) => expect(target.getByRole("status").filter({ hasText: "Online" })).toBeVisible({ timeout: 30_000 });
    const reconnecting = (target: Page) => expect(target.getByText(/łączymy ponownie/)).toBeVisible({ timeout: 30_000 });
    const composer = (target: Page) => target.getByRole("textbox", { name: /Napisz wiadomość/ });
    const send = async (target: Page, text: string) => {
      await composer(target).fill(text);
      await target.getByRole("button", { name: "Wyślij" }).click();
    };

    // Company admin: the live channel is up on the host and port of the page.
    await page.goto(`${adminOrigin}/admin/czat/`);
    await online(page);
    expect(opened).toContainEqual(expect.stringMatching(new RegExp(`^ws://${adminHost}:${port}/ws\\?organizationId=${org}`)));

    // Superadmin inbox (/ws/platform): the counter of the company moves without a reload.
    await operator.goto(`${platformOrigin}/wiadomosci/`);
    await send(page, "Pierwsza wiadomość firmy");
    const row = operator.getByRole("button", { name: new RegExp(name) });
    await expect(row).toContainText("Nowe: 1", { timeout: 30_000 });
    await expect(row).toContainText("Pierwsza wiadomość firmy");
    expect(opened).toContainEqual(`ws://${platformHost}:${port}/ws/platform`);

    // Superadmin opens the conversation (/ws in the context of the company): the read status returns to the admin live.
    await row.click();
    await online(operator);
    await expect(operator.locator("article", { hasText: "Pierwsza wiadomość firmy" })).toBeVisible();
    await expect(page.locator("article", { hasText: "Pierwsza wiadomość firmy" }).getByText("Przeczytano")).toBeVisible({ timeout: 30_000 });

    // Typing and messages, both directions, no reload.
    await composer(page).pressSequentially("piszę", { delay: 60 });
    await expect(operator.getByText(/pisze…/)).toBeVisible({ timeout: 15_000 });
    await composer(page).fill("");
    await composer(operator).pressSequentially("odpowiadam", { delay: 60 });
    await expect(page.getByText(/pisze…/)).toBeVisible({ timeout: 15_000 });
    await send(operator, "Odpowiedź platformy");
    await expect(page.locator("article", { hasText: "Odpowiedź platformy" })).toBeVisible({ timeout: 15_000 });
    await expect(operator.locator("article", { hasText: "Odpowiedź platformy" }).getByText("Przeczytano")).toBeVisible({ timeout: 30_000 });

    // The network returns (#552): without a reload the panel replaces its socket and gets the message of the outage once.
    const sockets = opened.filter((url) => url.startsWith(`ws://${adminHost}`)).length;
    await page.context().setOffline(true);
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
    await composer(page).fill("Szkic sprzed przerwy");
    await send(operator, "Wysłane bez sieci firmy");
    await page.context().setOffline(false);
    await expect.poll(() => opened.filter((url) => url.startsWith(`ws://${adminHost}`)).length).toBe(sockets + 1);
    await online(page);
    await expect(page.locator("article", { hasText: "Wysłane bez sieci firmy" })).toHaveCount(1);
    await expect(composer(page)).toHaveValue("Szkic sprzed przerwy");

    // The realtime process goes away: both sides say so, sending still works over HTTP and nothing is lost.
    await realtime.close();
    realtime = null;
    await reconnecting(page);
    await reconnecting(operator);
    await send(page, "Wysłane w czasie przerwy");
    await expect(page.locator("article", { hasText: "Wysłane w czasie przerwy" }).getByText("Wysłano")).toBeVisible();
    await expect(operator.locator("article", { hasText: "Wysłane w czasie przerwy" })).toHaveCount(0);

    // It returns: both sides resume from their cursor and the missed message arrives without a reload.
    realtime = await startRealtime();
    await online(page);
    await online(operator);
    await expect(operator.locator("article", { hasText: "Wysłane w czasie przerwy" })).toBeVisible({ timeout: 30_000 });
    await expect(page.locator("article", { hasText: "Wysłane w czasie przerwy" }).getByText("Przeczytano")).toBeVisible({ timeout: 30_000 });
    expect(await db.chatMessage.count({ where: { organizationId: org } })).toBe(4);
    expect(await db.job.count({ where: { organizationId: org } })).toBe(0);
  } finally {
    await operatorContext.close();
    await realtime?.close().catch(() => undefined);
    for (const session of sessions) await session.dispose();
    await db.conversationReadCursor.deleteMany({ where: { organizationId: org } });
    await db.chatMessage.deleteMany({ where: { organizationId: org } });
    await db.conversation.deleteMany({ where: { organizationId: org } });
    await db.user.deleteMany({ where: { id: adminId } });
    await db.hostMapping.deleteMany({ where: { hostname: { in: [adminHost, platformHost] } } });
    await db.organization.deleteMany({ where: { id: org } });
    await db.$disconnect();
  }
});

for (const away of ["firma", "superadmin"] as const) {
  test(`pusta rozmowa (#552): ${away} bez sieci dostaje po jej powrocie pierwszą wiadomość drugiej strony`, async ({ browser, baseURL }) => {
    test.setTimeout(90_000);
    if (!baseURL) throw new Error("Missing trusted ingress URL");
    const wsPort = Number(process.env.E2E_WS_PORT);
    const port = new URL(baseURL).port;
    const db = createPrismaClient(process.env.DATABASE_URL ?? "");
    const [org, adminId] = [randomUUID(), randomUUID()];
    const tag = org.slice(0, 8);
    const hosts = { firma: `chat-empty-${tag}.localhost`, superadmin: `chat-empty-platform-${tag}.localhost` };
    const sessions: Awaited<ReturnType<typeof verifiedFixtureSession>>[] = [];
    let realtime: Awaited<ReturnType<typeof startRealtimeServer>> | null = null;
    const open = async (side: keyof typeof hosts) => {
      const session = await verifiedFixtureSession(db, side === "firma" ? adminId : FIXTURE.users[2]);
      sessions.push(session);
      const [cookieName, value] = session.cookie.split(/=(.*)/s);
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await context.addCookies([{ name: cookieName, value, domain: hosts[side], path: "/" }]);
      const page = await context.newPage();
      // A lost network does not close a socket by itself: while `silent`, the sockets open so far bring nothing more.
      const sockets: { silent: boolean }[] = [];
      await page.routeWebSocket(/\/ws\?/, (route) => {
        const own = { silent: false };
        sockets.push(own);
        const server = route.connectToServer();
        route.onMessage((frame) => { if (!own.silent) server.send(frame); });
        server.onMessage((frame) => { if (!own.silent) route.send(frame); });
      });
      await page.goto(`http://${hosts[side]}:${port}${side === "firma" ? "/admin/czat/" : `/wiadomosci/?firma=${org}`}`);
      await expect(page.getByRole("status").filter({ hasText: "Online" })).toBeVisible({ timeout: 30_000 });
      await expect(page.getByRole("log").getByText(/Brak wiadomości/)).toBeVisible();
      return { page, sockets, composer: page.getByRole("textbox", { name: /Napisz wiadomość/ }), message: (text: string) => page.locator("article", { hasText: text }) };
    };
    try {
      await db.organization.create({ data: { id: org, slug: `chat-empty-${tag}`, name: `Pusta ${tag}`, firstAdminRegisteredAt: new Date() } });
      await db.user.create({ data: { id: adminId, name: `Admin ${tag}`, email: `chat-empty-${tag}@example.test`, role: "ADMIN_FIRMY",
        organizationId: org, emailVerified: true, twoFactorEnabled: true } });
      await db.hostMapping.createMany({ data: [
        { hostname: hosts.firma, area: "COMPANY_ADMIN", organizationId: org, status: "ACTIVE" },
        { hostname: hosts.superadmin, area: "PLATFORM", status: "ACTIVE" },
      ] });
      await ensureControlledSuperadminMfa(db, FIXTURE.users[2]);
      await resetPlatformApiBudget(db, FIXTURE.users[2]);
      realtime = await startRealtimeServer({ db, databaseUrl: process.env.DATABASE_URL ?? "", authority: createRealtimeAuthority(db, createAuth(db)),
        config: { host: "127.0.0.1", port: wsPort, allowedHosts: new Set([`127.0.0.1:${wsPort}`]) } });

      const reader = await open(away);
      const sender = await open(away === "firma" ? "superadmin" : "firma");
      const send = async (text: string) => {
        await sender.composer.fill(text);
        await sender.page.getByRole("button", { name: "Wyślij" }).click();
        await expect(sender.message(text).getByText("Wysłano")).toBeVisible();
      };
      await reader.composer.fill("Szkic sprzed przerwy");
      const before = reader.sockets.length;
      for (const socket of reader.sockets) socket.silent = true;
      await reader.page.context().setOffline(true);
      await expect.poll(() => reader.page.evaluate(() => navigator.onLine)).toBe(false);
      await send("Pierwsza w czasie przerwy");
      await expect(reader.message("Pierwsza w czasie przerwy")).toHaveCount(0);

      await reader.page.context().setOffline(false);
      await expect.poll(() => reader.sockets.length).toBeGreaterThan(before);
      await expect(reader.message("Pierwsza w czasie przerwy")).toHaveCount(1);
      await expect(reader.page.getByText(/Brak wiadomości/)).toHaveCount(0);
      await expect(reader.composer).toHaveValue("Szkic sprzed przerwy");
      // Shown to the reader, so now it may be read; the next one arrives live, behind the first.
      await expect(sender.message("Pierwsza w czasie przerwy").getByText("Przeczytano")).toBeVisible({ timeout: 30_000 });
      await send("Druga po powrocie");
      await expect(reader.page.getByRole("log").locator("article")).toHaveText([/Pierwsza w czasie przerwy/, /Druga po powrocie/]);
      await expect(sender.message("Druga po powrocie").getByText("Przeczytano")).toBeVisible({ timeout: 30_000 });
      if (away === "superadmin") await expect(reader.page.getByRole("button", { name: new RegExp(`Pusta ${tag}`) })).not.toContainText("Nowe:");
    } finally {
      for (const context of browser.contexts()) await context.close();
      await realtime?.close().catch(() => undefined);
      for (const session of sessions) await session.dispose();
      await db.conversationReadCursor.deleteMany({ where: { organizationId: org } });
      await db.chatMessage.deleteMany({ where: { organizationId: org } });
      await db.conversation.deleteMany({ where: { organizationId: org } });
      await db.user.deleteMany({ where: { id: adminId } });
      await db.hostMapping.deleteMany({ where: { hostname: { in: Object.values(hosts) } } });
      await db.organization.deleteMany({ where: { id: org } });
      await db.$disconnect();
    }
  });
}
