import { BlockList, isIP } from "node:net";

/** IPv4 ranges that are not on the public internet: private, loopback, link-local, reserved. */
const NOT_PUBLIC_V4 = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const) {
  NOT_PUBLIC_V4.addSubnet(network, prefix, "ipv4");
}

/** The public IPv6 range, and the parts of it that can wrap an IPv4 address (Teredo, 6to4). */
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet("2000::", 3, "ipv6");
const TUNNEL_V6 = new BlockList();
TUNNEL_V6.addSubnet("2001::", 32, "ipv6");
TUNNEL_V6.addSubnet("2002::", 16, "ipv6");

/** Whether an IP address is on the public internet. Anything that isn't an IP address is not. */
export function isPublicAddress(address: string): boolean {
  switch (isIP(address)) {
    case 4:
      return !NOT_PUBLIC_V4.check(address, "ipv4");
    case 6:
      return GLOBAL_V6.check(address, "ipv6") && !TUNNEL_V6.check(address, "ipv6");
    default:
      return false;
  }
}

/** The host of a URL without the brackets of IPv6 addresses. */
export const hostOf = (url: URL) => url.hostname.replace(/^\[|\]$/g, "");

/**
 * Whether a URL is internal just by looking at it: `localhost` or a non-public IP address. A name
 * that resolves to an internal address is only found out when connecting (see `public-proxy`).
 */
export function isInternalUrl(url: string): boolean {
  const host = hostOf(new URL(url));
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  return isIP(host) !== 0 && !isPublicAddress(host);
}
