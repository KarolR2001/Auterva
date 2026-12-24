import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import * as OTPAuth from "otpauth";
import sharp from "sharp";
import WebSocket from "ws";

/**
 * Próba całego zestawu przez Caddy, w miejscu konektora tunelu: ten proces ma adres, któremu Caddy ufa, i sam ustawia
 * nagłówki, które na publicznym adresie ustawia Cloudflare. Tylko dane testowe. Etapy (stan w SMOKE_STATE):
 *   start    odmowy wejścia, logowanie i MFA superadmina, limity, firma, zaproszenie
 *   company  aktywacja z linku (SMOKE_INVITATION), MFA admina, pojazd, zdjęcie, oferta, czat
 *   again    po restarcie: te same sesje, dane i wznowiony czat
 *   restored po odtworzeniu kopii: stare sesje nie działają, logowanie z tym samym TOTP i dane działają
 */
const env = (name: string) => { const value = process.env[name]; if (!value) throw new Error(`${name} is required`); return value; };
const [gatewayHost, gatewayPort] = env("SMOKE_GATEWAY").split(":");
const zone = env("SMOKE_ZONE");
const stateFile = env("SMOKE_STATE");
const app = `app-test.${zone}`;
const superadmin = { email: "superadmin@example.test", password: env("SMOKE_PASSWORD") };
const admin = { email: "admin@example.test", password: `${superadmin.password}-admin` };
const slug = "alfa";
const panel = `test-panel-${slug}.${zone}`;
const offer = `test-oferta-${slug}.${zone}`;

type State = { superadmin: { cookie: string; totp: string }; admin?: { cookie: string; totp: string }; organizationId: string;
  vehicleId?: string; imageUrl?: string; cursor?: string; messageId?: string };
type Answer = { status: number; headers: IncomingHttpHeaders; bytes: Buffer; json: any; cookie: string }; // eslint-disable-line @typescript-eslint/no-explicit-any
type Options = { method?: string; cookie?: string; body?: unknown; bytes?: Buffer; client?: string | null;
  headers?: Record<string, string | string[]>; origin?: string };

const step = (text: string) => process.stdout.write(`PASS ${text}\n`);
const load = () => JSON.parse(readFileSync(stateFile, "utf8")) as State;
const save = (state: State) => writeFileSync(stateFile, JSON.stringify(state), { mode: 0o600 });

function edge(host: string, client: string | null | undefined) {
  return { Host: host, "X-Forwarded-Proto": "https", ...(client === null ? {} : { "CF-Connecting-IP": client ?? "192.0.2.10" }) };
}

function call(host: string, path: string, options: Options = {}): Promise<Answer> {
  const data = options.bytes ?? (options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body)));
  const method = options.method ?? (data ? "POST" : "GET");
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest({ host: gatewayHost, port: Number(gatewayPort), path, method, headers: { ...edge(host, options.client),
      ...(method === "GET" ? {} : { Origin: options.origin ?? `https://${host}` }),
      ...(options.cookie ? { Cookie: options.cookie } : {}),
      ...(data ? { "Content-Type": "application/json", "Content-Length": data.length } : {}), ...options.headers } }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => {
        const bytes = Buffer.concat(chunks);
        const json = response.headers["content-type"]?.includes("application/json") && bytes.length ? JSON.parse(bytes.toString()) : null;
        resolve({ status: response.statusCode ?? 0, headers: response.headers, bytes, json,
          cookie: (response.headers["set-cookie"] ?? []).map((item) => item.split(";", 1)[0]).join("; ") });
      }).on("error", reject);
    });
    outgoing.on("error", reject);
    outgoing.end(data);
  });
}
async function ok(host: string, path: string, options: Options = {}, status = 200) {
  const answer = await call(host, path, options);
  assert.equal(answer.status, status, `${options.method ?? ""} ${host}${path}: ${answer.status} ${answer.bytes.toString().slice(0, 300)}`);
  return answer;
}
const code = (uri: string) => (OTPAuth.URI.parse(uri) as OTPAuth.TOTP).generate();
async function until<T>(what: string, probe: () => Promise<T | null | undefined | false>, ms = 60_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const value = await probe();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out: ${what}`);
}

async function enroll(host: string, account: { email: string; password: string }) {
  const login = await ok(host, "/api/auth/sign-in/email/", { body: account });
  const cookies = login.headers["set-cookie"] ?? [];
  assert(cookies.length > 0 && cookies.every((item) => /;\s*Secure/i.test(item) && /;\s*HttpOnly/i.test(item)), "cookies are Secure and HttpOnly");
  assert(cookies.some((item) => item.startsWith("__Secure-")), "session cookie has the __Secure- prefix");
  assert.equal(login.headers["cache-control"], "no-store");
  assert.notEqual((await call(host, host === app ? "/api/platform/companies/" : "/api/admin/vehicles/", { cookie: login.cookie })).status, 200,
    "password alone gives no panel access");
  const setup = await ok(host, "/api/auth/two-factor/enable/", { cookie: login.cookie, body: { password: account.password, method: "totp" } });
  const verified = await ok(host, "/api/auth/two-factor/verify-totp/", { cookie: login.cookie, body: { code: code(setup.json.totpURI), trustDevice: false } });
  return { cookie: verified.cookie, totp: setup.json.totpURI as string };
}

async function login(host: string, account: { email: string; password: string }, totp: string) {
  const first = await ok(host, "/api/auth/sign-in/email/", { body: account });
  return (await ok(host, "/api/auth/two-factor/verify-totp/", { cookie: first.cookie, body: { code: code(totp), trustDevice: false } })).cookie;
}

function socket(host: string, path: string, options: { cookie?: string; client?: string | null; origin?: string } = {}) {
  const ws = new WebSocket(`ws://${gatewayHost}:${gatewayPort}${path}`, { headers: { ...edge(host, options.client),
    Origin: options.origin ?? `https://${host}`, ...(options.cookie ? { Cookie: options.cookie } : {}) } });
  const frames: any[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
  let status = 0;
  ws.on("message", (raw) => frames.push(JSON.parse(raw.toString())));
  ws.on("open", () => { status = 101; }).on("unexpected-response", (_request, response) => { status = response.statusCode ?? 0; response.resume(); ws.terminate(); });
  ws.on("error", () => undefined);
  return { ws, frames, opened: () => until("WebSocket handshake", async () => status),
    frame: (match: (frame: any) => boolean) => until("WebSocket frame", async () => frames.find(match), 15_000) }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

async function start() {
  assert.equal((await call(app, "/login/", { client: null })).status, 403);
  assert.equal((await call(app, "/login/", { headers: { "X-Forwarded-Proto": "http" } })).status, 403);
  assert.equal((await call(app, "/login/", { headers: { "CF-Connecting-IP": ["192.0.2.10", "192.0.2.11"] } })).status, 403);
  assert.equal((await call(app, "/login/", { client: "not-an-address" })).status, 403);
  step("wejście odmawia bez adresu klienta, bez HTTPS, z dwoma adresami i z niepoprawnym adresem");
  for (const host of [`nieznany.${zone}`, `test-panel-nieistnieje.${zone}`, "obcy.example.org"]) assert.equal((await call(host, "/")).status, 404);
  step("nieznany host dostaje 404");
  await ok(app, "/api/health/live/");
  assert.deepEqual((await ok(app, "/api/health/ready/")).json, { status: "ok" });
  assert.equal((await call(app, "/api/health/metrics/")).status, 404);
  await ok(`test.${zone}`, "/");
  const page = await ok(app, "/login/");
  assert.match(String(page.headers["content-security-policy"]), new RegExp(`wss://${app.replaceAll(".", "\\.")}`));
  assert.match(String(page.headers["strict-transport-security"]), /max-age/);
  step("health i readiness, strona Autervy, ekran logowania z CSP dla wss");

  const wrong = (client: string, n: number) => call(app, "/api/auth/sign-in/email/", { client, body: { email: `nobody-${n}@example.test`, password: "Wrong password 1234!" },
    headers: { "X-Auterva-Client-Address": `198.51.100.${n}`, "X-Forwarded-For": `198.51.100.${n}`, "X-Real-IP": `198.51.100.${n}` } });
  for (let n = 1; n <= 20; n += 1) assert.equal((await wrong("192.0.2.66", n)).status, 401);
  assert.equal((await wrong("192.0.2.66", 21)).status, 429);
  assert.equal((await wrong("192.0.2.67", 22)).status, 401);
  step("sfałszowane nagłówki nie zmieniają adresu: 21. próba klienta dostaje 429, drugi klient ma osobny limit");

  assert.equal((await call(app, "/api/auth/sign-in/email/", { body: superadmin, origin: `https://test.${zone}` })).status, 403);
  const session = await enroll(app, superadmin);
  step("superadmin loguje się i włącza MFA; ciasteczka są Secure i HttpOnly, obcy Origin dostaje 403");

  const company = { name: "Alfa testowa", slug, adminEmail: admin.email, trialGranted: true, paidThrough: null, idempotencyKey: randomUUID() };
  const created = await ok(app, "/api/platform/companies/", { cookie: session.cookie, body: company });
  assert.equal(created.json.adminHostname, panel);
  assert.equal((await call(app, "/api/platform/companies/", { cookie: session.cookie, body: { ...company, idempotencyKey: randomUUID() } })).status, 409);
  await ok(app, `/api/platform/companies/${created.json.organizationId}/invitations/`, { cookie: session.cookie, body: { idempotencyKey: randomUUID() } }, 201);
  step("firma dodana z adresem panelu według wzoru, ten sam slug dostaje 409, zaproszenie wystawione");
  save({ superadmin: session, organizationId: created.json.organizationId });
}

async function company() {
  const state = load();
  const link = new URL(env("SMOKE_INVITATION"));
  assert.equal(link.origin, `https://${panel}`);
  await ok(panel, `${link.pathname.replace(/\/$/, "")}/`);
  const token = link.pathname.split("/").filter(Boolean).at(-1);
  await ok(panel, `/api/auth/invitation/${token}/`, { body: { password: admin.password } });
  assert.equal((await call(panel, `/api/auth/invitation/${token}/`)).status, 404);
  const session = await enroll(panel, admin);
  assert.notEqual((await call(app, "/api/platform/companies/", { cookie: session.cookie })).status, 200);
  step("link zaproszenia prowadzi na adres panelu firmy, działa raz; administrator loguje się i włącza MFA");

  const categories = (await ok(panel, "/api/admin/vehicle-categories/", { cookie: session.cookie })).json.items;
  const vehicle = (await ok(panel, "/api/admin/vehicles/", { cookie: session.cookie, body: { fields: { name: "Bus testowy", slug: "bus-testowy",
    categoryId: categories[0].id, shortDescription: "Bus", description: "Pełny opis.", seats: 9,
    availableFrom: new Date().toISOString().slice(0, 10) } } }, 201)).json;
  // Szum słabo się kompresuje: plik jest bliski limitu 10 MB, więc przechodzi drogą dużych żądań.
  const side = 1_800;
  const noise = Buffer.from(Array.from({ length: side * side * 3 }, () => Math.floor(Math.random() * 256)));
  const photo = await sharp(noise, { raw: { width: side, height: side, channels: 3 } }).png({ compressionLevel: 0 }).toBuffer();
  assert(photo.length > 9_000_000 && photo.length < 10_000_000, `photo size ${photo.length}`);
  const images = `/api/admin/vehicles/${vehicle.id}/images/`;
  const upload = (bytes: Buffer) => call(panel, images, { cookie: session.cookie, bytes, headers: { "Content-Type": "image/png", "Idempotency-Key": randomUUID() } });
  const tooLarge = await upload(Buffer.alloc(10_000_001)).catch(() => null);
  assert(tooLarge === null || (tooLarge.status >= 400 && tooLarge.status < 500), `oversized upload: ${tooLarge?.status}`);
  const accepted = await upload(photo);
  assert.equal(accepted.status, 202, accepted.bytes.toString().slice(0, 300));
  const ready = await until("photo processing", async () => {
    const current = (await ok(panel, `/api/admin/vehicles/${vehicle.id}/`, { cookie: session.cookie })).json;
    return current.images.some((image: { status: string }) => image.status === "READY") && current;
  });
  const preview = await ok(panel, ready.images[0].urls.large, { cookie: session.cookie });
  assert.match(String(preview.headers["cache-control"]), /no-store/);
  assert.equal((await call(panel, ready.images[0].urls.large)).status === 200, false);
  step(`zdjęcie ${(photo.length / 1e6).toFixed(1)} MB zapisane i przetworzone, większe niż limit odrzucone, podgląd tylko z sesją i bez cache`);

  assert.deepEqual((await ok(offer, "/api/public/vehicles/")).json.items, []);
  await ok(panel, `/api/admin/vehicles/${vehicle.id}/publish/`, { cookie: session.cookie, body: { expectedVersion: ready.version } });
  const listed = await ok(offer, "/api/public/vehicles/");
  assert.equal(listed.json.items.length, 1);
  assert.doesNotMatch(listed.bytes.toString(), /internalNote|reference|storageKey/);
  const imageUrl = /\/api\/public\/media\/[0-9a-f-]{36}\/(?:large|thumb)\/?/.exec(listed.bytes.toString())?.[0];
  assert(imageUrl, "public photo URL");
  assert.equal((await ok(offer, imageUrl)).headers["content-type"], "image/webp");
  assert.match((await ok(offer, "/pojazdy/bus-testowy/")).bytes.toString(), /Bus testowy/);
  for (const path of ["/admin/", "/api/admin/vehicles/", "/api/auth/get-session/"]) assert.equal((await call(offer, path, { cookie: session.cookie })).status, 404);
  step("oferta publiczna pokazuje pojazd i zdjęcie po publikacji; panel i auth na hoście oferty dają 404");

  const live = `/ws?organizationId=${state.organizationId}`;
  const statuses = [socket(panel, live, { cookie: session.cookie, client: null }), socket(panel, live, { cookie: session.cookie, client: "bad" }),
    socket(panel, live), socket(panel, live, { cookie: session.cookie, origin: `https://${offer}` }), socket(offer, live, { cookie: session.cookie }),
    socket(panel, "/ws/platform", { cookie: session.cookie })];
  const refused = await Promise.all(statuses.map((item) => item.opened()));
  assert(refused.every((status) => status >= 400), `refused handshakes: ${refused.join(", ")}`);
  assert.equal(refused[0], 403);
  step(`czat odmawia bez adresu, sesji, z obcym Origin i na hoście oferty (${refused.join(", ")})`);
  const company = socket(panel, live, { cookie: session.cookie });
  const inbox = socket(app, "/ws/platform", { cookie: state.superadmin.cookie });
  const operator = socket(app, live, { cookie: state.superadmin.cookie });
  for (const item of [company, inbox, operator]) { assert.equal(await item.opened(), 101); await item.frame((frame) => frame.type === "ready"); }
  company.ws.send(JSON.stringify({ type: "send", clientMessageId: randomUUID(), body: "Pierwsza wiadomość" }));
  const sent = await company.frame((frame) => frame.type === "sent");
  await operator.frame((frame) => frame.type === "message" && frame.message.body === "Pierwsza wiadomość");
  await inbox.frame((frame) => frame.type === "conversation");
  // Dłużej niż heartbeat (30 s): przerwa bez wiadomości nie zrywa połączenia przez proxy.
  await new Promise((resolve) => setTimeout(resolve, 65_000));
  operator.ws.send(JSON.stringify({ type: "send", clientMessageId: randomUUID(), body: "Odpowiedź" }));
  await company.frame((frame) => frame.type === "message" && frame.message.body === "Odpowiedź");
  for (const item of [company, inbox, operator]) item.ws.close();
  step("czat przez proxy: wiadomość, skrzynka platformy i odpowiedź po 65 s ciszy");
  save({ ...state, admin: session, vehicleId: vehicle.id, imageUrl, cursor: sent.cursor });
}

async function dataIsThere(state: State, cookies: { superadmin: string; admin: string }) {
  const vehicle = await ok(panel, `/api/admin/vehicles/${state.vehicleId}/`, { cookie: cookies.admin });
  assert.equal(vehicle.json.status, "PUBLISHED");
  assert.equal((await ok(offer, "/api/public/vehicles/")).json.items.length, 1);
  assert.equal((await ok(offer, state.imageUrl!)).headers["content-type"], "image/webp");
  assert.match((await ok(app, "/api/platform/companies/", { cookie: cookies.superadmin })).bytes.toString(), /Alfa testowa/);
}

async function again() {
  const state = load();
  await until("readiness", async () => (await call(app, "/api/health/ready/").catch(() => null))?.status === 200, 120_000);
  await dataIsThere(state, { superadmin: state.superadmin.cookie, admin: state.admin!.cookie });
  const company = socket(panel, `/ws?organizationId=${state.organizationId}&after=${encodeURIComponent(state.cursor!)}`, { cookie: state.admin!.cookie });
  assert.equal(await company.opened(), 101);
  await company.frame((frame) => frame.type === "message" && frame.message.body === "Odpowiedź");
  company.ws.close();
  step("po restarcie sesje, pojazd, zdjęcie i oferta są na miejscu, a czat wznawia od ostatniego kursora");
}

async function restored() {
  const state = load();
  await until("readiness", async () => (await call(app, "/api/health/ready/").catch(() => null))?.status === 200, 120_000);
  assert.equal((await call(app, "/api/platform/companies/", { cookie: state.superadmin.cookie })).status === 200, false);
  const cookies = { superadmin: await login(app, superadmin, state.superadmin.totp), admin: await login(panel, admin, state.admin!.totp) };
  await dataIsThere(state, cookies);
  const history = await ok(panel, "/api/admin/chat/messages/", { cookie: cookies.admin });
  assert.match(history.bytes.toString(), /Pierwsza wiadomość/);
  assert.match(history.bytes.toString(), /Odpowiedź/);
  assert.equal((await ok(panel, "/api/admin/vehicles/", { cookie: cookies.admin, body: { fields: { name: "Po odtworzeniu" } } }, 201)).status, 201);
  step("po odtworzeniu stare sesje nie działają, logowanie z tym samym TOTP działa, dane są kompletne, a zapis przechodzi");
}

const stages = { start, company, again, restored };
const stage = process.argv[2] as keyof typeof stages;
if (!Object.hasOwn(stages, stage)) throw new Error(`Użyj: ${Object.keys(stages).join("|")}`);
await stages[stage]();
process.exit(0);
