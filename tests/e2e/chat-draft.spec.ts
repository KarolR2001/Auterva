import { randomUUID } from "node:crypto";
import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { createAuth } from "../../src/lib/auth";
import { createPrismaClient } from "../../src/lib/prisma";
import { startRealtimeServer } from "../../src/modules/chat/realtime";
import { createRealtimeAuthority } from "../../src/modules/chat/resolve-tenant";
import { sendMessage } from "../../src/modules/chat/service";
import { FIXTURE } from "../../scripts/fixture-ids";
import { ensureControlledSuperadminMfa, resetPlatformApiBudget, verifiedFixtureSession } from "../fixtures/verified-session";

// #532: the first conversation is made known by the live channel, not by the HTTP answer. Real server, real frames.
test.use({ launchOptions: { args: ["--host-resolver-rules=MAP *.example.test 127.0.0.1"] } });

type Company = { id: string; name: string; admin: string; host: string };
type Setup = { companies: Company[]; url: (company: Company) => string; accountId: string; writeAsAdmin: (company: Company, body: string) => Promise<unknown>;
  writeAsPlatform: (company: Company, body: string) => Promise<unknown>; conversationId: (company: Company) => Promise<string> };

/** Two companies without a conversation, the realtime process and a signed-in page of the chosen side. */
async function withCompanies({ context, baseURL }: { context: BrowserContext; baseURL: string | undefined }, superadmin: boolean, run: (setup: Setup) => Promise<void>) {
  if (!baseURL) throw new Error("Missing trusted ingress URL");
  const db = createPrismaClient(process.env.DATABASE_URL ?? "");
  const wsPort = Number(process.env.E2E_WS_PORT);
  const port = new URL(baseURL).port;
  const tag = randomUUID().slice(0, 8);
  const platformHost = `chat-draft-platform-${tag}.example.test`;
  const companies = ["a", "b"].map((key): Company => ({ id: randomUUID(), name: `Szkic ${key.toUpperCase()} ${tag}`, admin: randomUUID(), host: `chat-draft-${key}-${tag}.example.test` }));
  const ids = companies.map((company) => company.id);
  const sessions: Awaited<ReturnType<typeof verifiedFixtureSession>>[] = [];
  const signIn = async (userId: string) => {
    const session = await verifiedFixtureSession(db, userId);
    sessions.push(session);
    const token = session.cookie.slice(session.cookie.indexOf("=") + 1);
    const { id } = await db.session.findUniqueOrThrow({ where: { token: token.slice(0, token.indexOf(".")) }, select: { id: true } });
    return { token, id };
  };
  let realtime: Awaited<ReturnType<typeof startRealtimeServer>> | null = null;
  try {
    for (const [index, company] of companies.entries()) {
      await db.organization.create({ data: { id: company.id, slug: `chat-draft-${index}-${tag}`, name: company.name, firstAdminRegisteredAt: new Date() } });
      await db.user.create({ data: { id: company.admin, name: company.name, email: `chat-draft-${index}-${tag}@example.test`, role: "ADMIN_FIRMY",
        organizationId: company.id, emailVerified: true, twoFactorEnabled: true } });
      await db.hostMapping.create({ data: { hostname: company.host, area: "COMPANY_ADMIN", organizationId: company.id, status: "ACTIVE" } });
    }
    await db.hostMapping.create({ data: { hostname: platformHost, area: "PLATFORM", status: "ACTIVE" } });
    await ensureControlledSuperadminMfa(db, FIXTURE.users[2]);
    await resetPlatformApiBudget(db, FIXTURE.users[2]);
    const platform = await signIn(FIXTURE.users[2]);
    const admins = new Map<string, { token: string; id: string }>();
    for (const company of companies) admins.set(company.id, await signIn(company.admin));
    const session = (company: Company) => admins.get(company.id) as { token: string; id: string };
    const origin = `http://${superadmin ? platformHost : companies[0].host}:${port}`;
    await context.addCookies([{ name: "better-auth.session_token", value: superadmin ? platform.token : session(companies[0]).token, url: origin }]);
    realtime = await startRealtimeServer({ db, databaseUrl: process.env.DATABASE_URL ?? "", authority: createRealtimeAuthority(db, createAuth(db)),
      config: { host: "127.0.0.1", port: wsPort, allowedHosts: new Set([`127.0.0.1:${wsPort}`]) } });
    await run({
      companies, accountId: superadmin ? FIXTURE.users[2] : companies[0].admin,
      url: (company) => (superadmin ? `${origin}/wiadomosci/?firma=${company.id}` : `${origin}/admin/czat/`),
      writeAsAdmin: (company, body) => sendMessage(db, { actorId: company.admin, sessionId: session(company).id, organizationId: company.id }, { clientMessageId: randomUUID(), body }),
      writeAsPlatform: (company, body) => sendMessage(db, { actorId: FIXTURE.users[2], sessionId: platform.id, organizationId: company.id }, { clientMessageId: randomUUID(), body }),
      conversationId: async (company) => (await db.conversation.findUniqueOrThrow({ where: { organizationId: company.id }, select: { id: true } })).id,
    });
  } finally {
    await context.close();
    await realtime?.close().catch(() => undefined);
    for (const session of sessions) await session.dispose();
    await db.conversationReadCursor.deleteMany({ where: { organizationId: { in: ids } } });
    await db.chatMessage.deleteMany({ where: { organizationId: { in: ids } } });
    await db.conversation.deleteMany({ where: { organizationId: { in: ids } } });
    await db.user.deleteMany({ where: { id: { in: companies.map((company) => company.admin) } } });
    await db.hostMapping.deleteMany({ where: { hostname: { in: [platformHost, ...companies.map((company) => company.host)] } } });
    await db.organization.deleteMany({ where: { id: { in: ids } } });
    await db.$disconnect();
  }
}

const composer = (page: Page) => page.getByRole("textbox", { name: /^Napisz wiadomość do / });
const bubble = (page: Page, text: string) => page.getByRole("log", { name: "Historia rozmowy" }).locator("[data-message-id]").filter({ hasText: text });
const online = (page: Page) => expect(page.getByRole("status").filter({ hasText: "Online" })).toBeVisible({ timeout: 30_000 });
/** Everything the chat keeps in this browser: drafts and unconfirmed messages. */
const stored = (page: Page) => page.evaluate(() => Object.fromEntries(Object.entries({ ...localStorage }).filter(([key]) => key.startsWith("auterva:chat-"))));

for (const superadmin of [false, true]) {
  const who = superadmin ? "skrzynka superadmina" : "czat firmy";
  for (const start of ["zgubiona odpowiedź HTTP", "zaczyna druga strona"] as const) {
    test(`${who}, ${start}: szkic wraca po odświeżeniu, a po wysłaniu nic nie zostaje`, async ({ page, context, baseURL }) => {
      test.setTimeout(90_000);
      await withCompanies({ context, baseURL }, superadmin, async ({ companies: [company], url, accountId, writeAsAdmin, writeAsPlatform, conversationId }) => {
        // The server stores the first message, only its answer never reaches the page.
        if (start === "zgubiona odpowiedź HTTP") await page.addInitScript(() => {
          const real = window.fetch;
          window.fetch = async (input, init) => {
            const response = await real(input, init);
            if (init?.method !== "POST" || !String(input).endsWith("/messages/") || sessionStorage.getItem("lost")) return response;
            sessionStorage.setItem("lost", "1");
            throw new TypeError("lost answer");
          };
        });
        await page.goto(url(company));
        await online(page);
        if (start === "zgubiona odpowiedź HTTP") {
          await composer(page).fill("pierwsza wiadomość");
          await page.getByRole("button", { name: "Wyślij", exact: true }).click();
          await expect(bubble(page, "pierwsza wiadomość")).toHaveCount(1);
          await expect.poll(() => page.evaluate(() => sessionStorage.getItem("lost"))).toBe("1");
          await composer(page).fill("następny szkic");
        } else {
          await composer(page).fill("następny");
          await (superadmin ? writeAsAdmin : writeAsPlatform)(company, "pierwsza wiadomość");
          await expect(bubble(page, "pierwsza wiadomość")).toHaveCount(1);
          await expect(composer(page)).toHaveValue("następny");
          await composer(page).press("End");
          await composer(page).pressSequentially(" szkic");
        }
        await expect(composer(page)).toHaveValue("następny szkic");

        await page.reload();
        await expect(bubble(page, "pierwsza wiadomość")).toHaveCount(1);
        await expect(composer(page)).toHaveValue("następny szkic");
        expect(await stored(page)).toEqual({ [`auterva:chat-draft:${accountId}:${await conversationId(company)}`]: "następny szkic" });

        await page.getByRole("button", { name: "Wyślij", exact: true }).click();
        await expect(bubble(page, "następny szkic")).toHaveCount(1);
        await expect.poll(() => stored(page)).toEqual({});
        await page.reload();
        await expect(bubble(page, "następny szkic")).toHaveCount(1);
        await expect(composer(page)).toHaveValue("");
      });
    });
  }
}

// The user edits the field right after the first message is drawn, before React has moved the draft to the new key.
for (const superadmin of [false, true]) {
  for (const source of ["ramka WebSocket", "odpowiedź HTTP"] as const) {
    for (const [edit, result] of [["dopisana litera", "szkic!"], ["wyczyszczone pole", ""]] as const) {
      test(`${superadmin ? "skrzynka superadmina" : "czat firmy"}, ${source}: ${edit} w chwili pokazania pierwszej wiadomości zostaje`, async ({ page, context, baseURL }) => {
        test.setTimeout(90_000);
        await withCompanies({ context, baseURL }, superadmin, async ({ companies: [company], url, accountId, writeAsAdmin, writeAsPlatform, conversationId }) => {
          const http = source === "odpowiedź HTTP";
          if (http) await page.routeWebSocket(/\/ws\?/, () => undefined); // opens, but never brings a frame
          await page.goto(url(company));
          await expect(page.getByText(/^Brak wiadomości\. /)).toBeVisible();
          if (!http) await online(page);
          let answer = () => {};
          if (http) {
            const typed = new Promise<void>((resolve) => { answer = resolve; });
            await page.exposeFunction("draftTyped", () => typed);
            await page.evaluate(() => {
              const real = window.fetch;
              window.fetch = async (input, init) => {
                const response = await real(input, init);
                if (init?.method === "POST") await (window as unknown as { draftTyped: () => Promise<void> }).draftTyped();
                return response;
              };
            });
            await composer(page).fill("pierwsza wiadomość");
            await page.getByRole("button", { name: "Wyślij", exact: true }).click();
            await expect(composer(page)).toHaveValue("");
          }
          await composer(page).fill("szkic");
          await page.evaluate((value) => {
            const observer = new MutationObserver(() => {
              if (!document.querySelector("[data-message-id]")) return;
              observer.disconnect();
              const field = document.querySelector("textarea") as HTMLTextAreaElement;
              Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, value);
              field.dispatchEvent(new Event("input", { bubbles: true }));
              document.documentElement.dataset.edited = "true";
            });
            observer.observe(document.body, { childList: true, subtree: true });
          }, result);
          if (http) answer();
          else await (superadmin ? writeAsAdmin : writeAsPlatform)(company, "pierwsza wiadomość");
          await expect(page.locator("html[data-edited]")).toHaveCount(1);
          await expect(bubble(page, "pierwsza wiadomość")).toHaveCount(1);
          const key = `auterva:chat-draft:${accountId}:${await conversationId(company)}`;
          await expect.poll(() => stored(page)).toEqual(result ? { [key]: result } : {});
          await expect(composer(page)).toHaveValue(result);
          await page.reload();
          await expect(bubble(page, "pierwsza wiadomość")).toHaveCount(1);
          await expect(composer(page)).toHaveValue(result);
        });
      });
    }
  }
}

test("skrzynka superadmina: szkic przeniesiony po ramce zostaje przy swojej firmie", async ({ page, context, baseURL }) => {
  test.setTimeout(90_000);
  await withCompanies({ context, baseURL }, true, async ({ companies: [first, second], url, accountId, writeAsAdmin, conversationId }) => {
    const row = (company: Company) => page.getByRole("button", { name: new RegExp(company.name) });
    await page.goto(url(first));
    await online(page);
    await composer(page).fill("tylko dla pierwszej");
    await writeAsAdmin(first, "pisze pierwsza");
    await expect(bubble(page, "pisze pierwsza")).toHaveCount(1);

    // Another company, still without a conversation, then with one started by its own frame.
    await page.goto(url(second));
    await online(page);
    await expect(composer(page)).toHaveValue("");
    await writeAsAdmin(second, "pisze druga");
    await expect(bubble(page, "pisze druga")).toHaveCount(1);
    await expect(composer(page)).toHaveValue("");
    await composer(page).fill("tylko dla drugiej");

    // The same panel switches between them without a reload.
    await row(first).click();
    await expect(bubble(page, "pisze pierwsza")).toHaveCount(1);
    await expect(composer(page)).toHaveValue("tylko dla pierwszej");
    await row(second).click();
    await expect(bubble(page, "pisze druga")).toHaveCount(1);
    await expect(composer(page)).toHaveValue("tylko dla drugiej");
    expect(await stored(page)).toEqual({
      [`auterva:chat-draft:${accountId}:${await conversationId(first)}`]: "tylko dla pierwszej",
      [`auterva:chat-draft:${accountId}:${await conversationId(second)}`]: "tylko dla drugiej",
    });
  });
});

/** Keeps the answer to the first message back until the returned function is called; the server has it at once. */
async function holdFirstAnswer(page: Page) {
  let release = () => {};
  const released = new Promise<void>((resolve) => { release = resolve; });
  await page.exposeFunction("answerReleased", () => released);
  await page.evaluate(() => {
    const real = window.fetch;
    let held = false;
    window.fetch = async (input, init) => {
      const response = await real(input, init);
      if (init?.method === "POST" && String(input).endsWith("/messages/") && !held) {
        held = true;
        document.documentElement.dataset.held = "true";
        await (window as unknown as { answerReleased: () => Promise<void> }).answerReleased();
        document.documentElement.dataset.held = "false";
      }
      return response;
    };
  });
  return { release, stored: () => expect(page.locator("html[data-held='true']")).toHaveCount(1), answered: () => expect(page.locator("html[data-held='false']")).toHaveCount(1) };
}
const sendMessageNow = (page: Page) => page.getByRole("button", { name: "Wyślij", exact: true }).click();
const row = (page: Page, company: Company) => page.getByRole("button", { name: new RegExp(company.name) });
const noFrames = (page: Page) => page.routeWebSocket(/\/ws\?/, () => undefined); // opens, but never brings a frame

// #540: the answer to the first message comes to a panel that is closed by then.
for (const newer of [false, true]) {
  test(`skrzynka superadmina: spóźniona odpowiedź zamkniętego panelu nie przywraca ${newer ? "starszego szkicu" : "wysłanego szkicu"}`, async ({ page, context, baseURL }) => {
    test.setTimeout(90_000);
    await withCompanies({ context, baseURL }, true, async ({ companies: [first, second], url, writeAsAdmin }) => {
      await writeAsAdmin(second, "pisze druga");
      await page.goto(url(first));
      await online(page);
      const answer = await holdFirstAnswer(page);
      await composer(page).fill("pierwsza wiadomość");
      await sendMessageNow(page);
      await expect(bubble(page, "pierwsza wiadomość")).toHaveCount(1); // from the frame
      await answer.stored();
      await composer(page).fill("szkic");
      await row(page, second).click();
      await expect(bubble(page, "pisze druga")).toHaveCount(1);
      await expect(composer(page)).toHaveValue("");
      await row(page, first).click();
      await expect(composer(page)).toHaveValue("szkic");
      if (newer) await composer(page).fill("nowszy tekst");
      await sendMessageNow(page);
      await expect(bubble(page, newer ? "nowszy tekst" : "szkic")).toHaveCount(1);
      await expect.poll(() => stored(page)).toEqual({});
      answer.release();
      await answer.answered();
      await page.reload();
      await expect(bubble(page, newer ? "nowszy tekst" : "szkic")).toHaveCount(1);
      await expect(composer(page)).toHaveValue("");
      expect(await stored(page)).toEqual({});
    });
  });
}

test("skrzynka superadmina, bez ramki: szkic wraca po przejściu do innej firmy przed odpowiedzią HTTP i nie trafia do tamtej", async ({ page, context, baseURL }) => {
  test.setTimeout(90_000);
  await withCompanies({ context, baseURL }, true, async ({ companies: [first, second], url, accountId, writeAsAdmin, conversationId }) => {
    await writeAsAdmin(second, "pisze druga");
    await noFrames(page);
    await page.goto(url(first));
    await expect(page.getByText(/^Brak wiadomości\. /)).toBeVisible();
    const answer = await holdFirstAnswer(page);
    await composer(page).fill("pierwsza wiadomość");
    await sendMessageNow(page);
    await answer.stored();
    await composer(page).fill("tylko dla pierwszej");
    await row(page, second).click();
    await expect(bubble(page, "pisze druga")).toHaveCount(1);
    await expect(composer(page)).toHaveValue("");
    answer.release();
    await answer.answered();
    await expect(composer(page)).toHaveValue("");
    await row(page, first).click();
    await expect(bubble(page, "pierwsza wiadomość")).toHaveCount(1);
    await expect(composer(page)).toHaveValue("tylko dla pierwszej");
    await expect.poll(() => stored(page)).toEqual({ [`auterva:chat-draft:${accountId}:${await conversationId(first)}`]: "tylko dla pierwszej" });
    await sendMessageNow(page);
    await expect(bubble(page, "tylko dla pierwszej")).toHaveCount(1);
    await expect.poll(() => stored(page)).toEqual({});
  });
});

for (const superadmin of [false, true]) {
  test(`${superadmin ? "skrzynka superadmina" : "czat firmy"}: bez ramki i bez odpowiedzi szkic wraca po odświeżeniu, a po wysłaniu nic nie zostaje`, async ({ page, context, baseURL }) => {
    test.setTimeout(90_000);
    await withCompanies({ context, baseURL }, superadmin, async ({ companies: [company], url, accountId, conversationId }) => {
      await noFrames(page);
      await page.goto(url(company));
      await expect(page.getByText(/^Brak wiadomości\. /)).toBeVisible();
      const answer = await holdFirstAnswer(page);
      await composer(page).fill("pierwsza wiadomość");
      await sendMessageNow(page);
      await answer.stored();
      await composer(page).fill("następny szkic");
      await page.reload();
      await expect(bubble(page, "pierwsza wiadomość")).toHaveCount(1);
      await expect(composer(page)).toHaveValue("następny szkic");
      // The first message has reached the server, so nothing waits for another try.
      await expect(page.locator("[data-pending]")).toHaveCount(0);
      expect(await stored(page)).toEqual({ [`auterva:chat-draft:${accountId}:${await conversationId(company)}`]: "następny szkic" });
      await sendMessageNow(page);
      await expect(bubble(page, "następny szkic")).toHaveCount(1);
      await expect.poll(() => stored(page)).toEqual({});
      await page.reload();
      await expect(bubble(page, "następny szkic")).toHaveCount(1);
      await expect(composer(page)).toHaveValue("");
    });
  });
}
