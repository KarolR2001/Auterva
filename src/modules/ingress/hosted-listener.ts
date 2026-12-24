import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { parseHostAuthority } from "../tenancy/host-registry";
import { runWithTrustedClientAddress } from "./client-address";
import { clientAddressHeader } from "./trusted-proxy";
import { isLoopbackPeer } from "./ws-upgrade-proxy";

const forwarded = ["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-port", "x-forwarded-proto",
  "x-real-ip", "cf-connecting-ip", clientAddressHeader];
const probe = /^\/api\/health\/(?:live|ready)\/?$/;

/**
 * HTTP listener of the hosted web process. A request passes only from the configured proxy, with one client address,
 * a valid Host and HTTPS at the edge; everything else is 403. The one exception is the container's own health check:
 * a loopback peer may read the two host-independent probes and nothing more.
 */
export function createHostedListener(options: {
  clientAddress: (request: IncomingMessage) => string | null;
  handle: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
}): Server {
  const server = createServer((request, response) => {
    const run = (action: () => Promise<void>) => void action().catch(() => {
      if (response.headersSent) return void response.destroy();
      response.writeHead(500, { "Cache-Control": "no-store" }).end();
    });
    const address = options.clientAddress(request);
    const host = request.headers.host;
    const authority = host ? parseHostAuthority(host) : null;
    const https = request.headers["x-forwarded-proto"] === "https";
    for (const header of forwarded) delete request.headers[header];
    if (isLoopbackPeer(request.socket.remoteAddress) && request.method === "GET" && probe.test(request.url ?? "")) {
      return run(() => options.handle(request, response));
    }
    if (!address || !authority || !https) {
      response.writeHead(403, { "Cache-Control": "no-store" }).end();
      return;
    }
    // Next builds request.url from these; route handlers read the verified address from AsyncLocalStorage.
    request.headers["x-forwarded-proto"] = "https";
    request.headers["x-forwarded-host"] = host;
    request.headers["x-forwarded-port"] = String(authority.port ?? 443);
    run(() => runWithTrustedClientAddress(address, () => options.handle(request, response)));
  });
  // The proxy sends /ws to the realtime process; no upgrade is served here, and Next must not see one unchecked.
  server.on("upgrade", (_request, socket) => {
    socket.on("error", () => undefined);
    socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\nCache-Control: no-store\r\n\r\n");
  });
  // Longer than the proxy keeps an idle upstream connection (Caddy: 2 min). With Node's default of 5 s the proxy could
  // send a POST on a connection this side is just closing, and the user would get a 502.
  server.keepAliveTimeout = 130_000;
  return server;
}
