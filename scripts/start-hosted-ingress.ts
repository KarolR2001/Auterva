import { createServer } from "node:http";
import next from "next";
import { createHostedListener } from "../src/modules/ingress/hosted-listener";
import { trustedProxyClientAddress } from "../src/modules/ingress/trusted-proxy";

if (process.env.NODE_ENV !== "production") throw new Error("Hosted ingress requires a production build");
const port = Number(process.env.PORT ?? "3000");
if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("Invalid hosted ingress port");
const clientAddress = trustedProxyClientAddress(process.env.TRUSTED_PROXY_IP);

// Next attaches its own upgrade handler to `httpServer`. It gets a server that never listens, so upgrades reach only
// the refusal in createHostedListener.
const app = next({ dev: false, hostname: "0.0.0.0", port, httpServer: createServer() });
await app.prepare();
const handle = app.getRequestHandler();
const server = createHostedListener({ clientAddress, handle: (request, response) => handle(request, response) });
server.listen(port, "0.0.0.0", () => process.stdout.write("Auterva hosted ingress ready\n"));

async function shutdown() {
  // Requests in progress (an upload, a save) get 8 s; Docker kills the container after 10 s.
  const force = setTimeout(() => server.closeAllConnections(), 8_000);
  await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeIdleConnections(); });
  clearTimeout(force);
  await app.close();
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => { void shutdown().then(() => process.exit(0), () => process.exit(1)); });
}
