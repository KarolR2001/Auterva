import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { sourceKey } from "../chat/handshake-limit";

export const clientAddressHeader = "x-auterva-client-address";
type ProxyRequest = Pick<IncomingMessage, "headers"> & { socket: Pick<IncomingMessage["socket"], "remoteAddress"> };

function unmapIpv4(address: string | undefined): string | undefined {
  if (!address) return undefined;
  const mapped = /^::ffff:(.+)$/i.exec(address)?.[1];
  return mapped && isIP(mapped) === 4 ? mapped : address;
}

/**
 * Client address set by the one configured reverse proxy (HTTP and WebSocket). The socket peer decides whether the
 * header is read at all; Node joins a repeated header with ", ", so anything but exactly one valid IP is refused.
 * IPv6 is reduced to its /64 network, the same rule as the handshake limit: the HTTP limits take the address as their
 * key, and a client that rotates the interface part of its own /64 must not get a new budget each time.
 */
export function trustedProxyClientAddress(configuredPeer: string | undefined) {
  const peer = unmapIpv4(configuredPeer);
  if (!peer || isIP(peer) !== 4 || peer === "0.0.0.0") {
    throw new Error("TRUSTED_PROXY_IP must identify one IPv4 reverse proxy");
  }

  return (request: ProxyRequest): string | null => {
    if (unmapIpv4(request.socket.remoteAddress) !== peer) return null;
    const address = request.headers[clientAddressHeader];
    if (typeof address !== "string" || address.includes("%") || isIP(address) === 0) return null;
    return sourceKey(address).replace(/\/64$/, "");
  };
}
