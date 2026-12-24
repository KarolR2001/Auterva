import { connect } from "node:net";
import { request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { currentTrustedClientAddress } from "../../src/modules/ingress/client-address";
import { createHostedListener } from "../../src/modules/ingress/hosted-listener";
import { clientAddressHeader, trustedProxyClientAddress } from "../../src/modules/ingress/trusted-proxy";

function request(peer: string | undefined, value: string | string[] | undefined) {
  return { socket: { remoteAddress: peer }, headers: { [clientAddressHeader]: value } };
}

describe("zaufany reverse proxy", () => {
  const resolve = trustedProxyClientAddress("172.30.57.10");

  it("odczytuje pojedynczy adres od skonfigurowanego peer IPv4 lub IPv4-mapped", () => {
    expect(resolve(request("172.30.57.10", "192.0.2.50"))).toBe("192.0.2.50");
    expect(resolve(request("::ffff:172.30.57.10", "192.0.2.50"))).toBe("192.0.2.50");
    expect(resolve(request("172.30.57.10", "::ffff:192.0.2.50"))).toBe("192.0.2.50");
  });

  it("łączy IPv6 z jednej sieci /64, a różne sieci rozdziela", () => {
    const first = resolve(request("172.30.57.10", "2001:db8:1:2::8"));
    expect(first).toBe("2001:db8:1:2::");
    expect(resolve(request("172.30.57.10", "2001:DB8:1:2:ffff:1:2:3"))).toBe(first);
    expect(resolve(request("172.30.57.10", "2001:db8:1:3::8"))).not.toBe(first);
    expect(resolve(request("172.30.57.10", "2001:db8::8"))).toBe("2001:db8:0:0::");
  });

  it("odmawia nagłówków z innego gniazda, bez adresu i z wieloma adresami", () => {
    expect(resolve(request("172.30.57.11", "192.0.2.50"))).toBeNull();
    expect(resolve(request("::ffff:172.30.57.11", "192.0.2.50"))).toBeNull();
    expect(resolve(request("127.0.0.1", "192.0.2.50"))).toBeNull();
    expect(resolve(request(undefined, "192.0.2.50"))).toBeNull();
    for (const value of [undefined, "", "192.0.2.50, 192.0.2.51", ["192.0.2.50", "192.0.2.51"], "192.0.2.50:443",
      " 192.0.2.50", "2001:db8::1%scope", "[2001:db8::1]", "unknown"]) {
      expect(resolve(request("172.30.57.10", value))).toBeNull();
    }
  });

  it("odmawia uruchomienia bez konkretnego adresu peer", () => {
    for (const value of [undefined, "", "0.0.0.0", "172.30.57.0/24", "172.30.57.10,172.30.57.11", "caddy", "::", "::1"]) {
      expect(() => trustedProxyClientAddress(value)).toThrow("TRUSTED_PROXY_IP");
    }
  });
});

describe("wejście hostowanego procesu WWW", () => {
  let server: Server | undefined;
  afterEach(async () => { server?.closeAllConnections(); await new Promise((done) => (server ? server.close(done) : done(null))); server = undefined; });

  const seen: Array<{ url?: string; address?: string; headers: Record<string, unknown> }> = [];
  async function start(peer: string) {
    seen.length = 0;
    server = createHostedListener({ clientAddress: trustedProxyClientAddress(peer), handle: async (incoming, response) => {
      seen.push({ url: incoming.url, address: currentTrustedClientAddress(), headers: { ...incoming.headers } });
      if (incoming.url === "/fail") throw new Error("boom");
      response.end("ok");
    } });
    await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
    return (server!.address() as AddressInfo).port;
  }
  const send = (port: number, path: string, headers: Record<string, string | string[]>, method = "GET") =>
    new Promise<{ status?: number; cache?: string }>((done, reject) => {
      httpRequest({ host: "127.0.0.1", port, path, method, headers, agent: false }, (response) => {
        response.resume();
        response.on("end", () => done({ status: response.statusCode, cache: response.headers["cache-control"] }));
      }).on("error", reject).end();
    });
  const good = { Host: "app.example.test", "X-Forwarded-Proto": "https", "X-Auterva-Client-Address": "192.0.2.50" };

  it("przekazuje jeden sprawdzony adres, HTTPS i publiczny Host, a obce nagłówki usuwa", async () => {
    const port = await start("127.0.0.1");
    expect((await send(port, "/login", { ...good, "X-Forwarded-For": "203.0.113.9", "CF-Connecting-IP": "203.0.113.9",
      "X-Real-IP": "203.0.113.9", Forwarded: "for=203.0.113.9", "X-Forwarded-Host": "evil.example.test",
      "X-Forwarded-Port": "81" })).status).toBe(200);
    expect(seen[0].address).toBe("192.0.2.50");
    expect(seen[0].headers).toMatchObject({ host: "app.example.test", "x-forwarded-host": "app.example.test",
      "x-forwarded-proto": "https", "x-forwarded-port": "443" });
    expect(JSON.stringify(seen[0].headers)).not.toMatch(/203\.0\.113\.9|evil|192\.0\.2\.50/);
  });

  it("odmawia zdublowanego adresu, braku HTTPS, adresu lub poprawnego Host", async () => {
    const port = await start("127.0.0.1");
    for (const headers of [
      { ...good, "X-Auterva-Client-Address": ["192.0.2.50", "192.0.2.51"] },
      { ...good, "X-Auterva-Client-Address": "192.0.2.50, 192.0.2.51" },
      { Host: good.Host, "X-Forwarded-Proto": "https" },
      { Host: good.Host, "X-Forwarded-Proto": "https", "CF-Connecting-IP": "192.0.2.50", "X-Forwarded-For": "192.0.2.50" },
      { Host: good.Host, "X-Auterva-Client-Address": "192.0.2.50" },
      { ...good, "X-Forwarded-Proto": "http" },
      { ...good, "X-Forwarded-Proto": ["https", "http"] },
      { ...good, Host: "app.example.test/evil" },
    ] as Array<Record<string, string | string[]>>) {
      expect(await send(port, "/login", headers)).toEqual({ status: 403, cache: "no-store" });
    }
    expect(seen).toEqual([]);
  });

  it("nadawca inny niż proxy dostaje odmowę; loopback czyta tylko dwie próby zdrowia", async () => {
    const port = await start("172.30.57.10");
    expect((await send(port, "/login", good)).status).toBe(403);
    expect((await send(port, "/api/health/metrics/", good)).status).toBe(403);
    expect((await send(port, "/api/health/ready/", good, "POST")).status).toBe(403);
    expect((await send(port, "/api/health/ready/?x=/api/health/live", good)).status).toBe(403);
    expect(seen).toEqual([]);
    expect((await send(port, "/api/health/ready/", good)).status).toBe(200);
    // Próba nie dostaje adresu ani schematu z nagłówków nadawcy.
    expect(seen[0].address).toBeUndefined();
    expect(seen[0].headers).not.toHaveProperty("x-forwarded-proto");
    expect(seen[0].headers).not.toHaveProperty(clientAddressHeader);
  });

  it("błąd obsługi to neutralne 500, a upgrade nie trafia do Next", async () => {
    const port = await start("127.0.0.1");
    expect(await send(port, "/fail", good)).toEqual({ status: 500, cache: "no-store" });
    const answer = await new Promise<string>((done, reject) => {
      const socket = connect(port, "127.0.0.1", () => socket.write("GET /ws HTTP/1.1\r\nHost: app.example.test\r\n"
        + "X-Forwarded-Proto: https\r\nX-Auterva-Client-Address: 192.0.2.50\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"));
      let text = "";
      socket.on("data", (chunk) => { text += chunk.toString(); }).on("end", () => { socket.end(); done(text); }).on("error", reject);
    });
    expect(answer).toMatch(/^HTTP\/1\.1 404 /);
    expect(seen).toHaveLength(1);
  });
});
