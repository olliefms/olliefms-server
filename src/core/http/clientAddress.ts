import { BlockList, isIP } from "node:net";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";

// Who is on the other end of a request, as far as the server can tell, and
// the network that address belongs to. Used to key the sign-in limiter
// (src/idp/LIMITER.md) by (identifier, client network).
//
// The socket peer is the client unless it is one of TRUSTED_PROXIES. Then
// X-Forwarded-For is walked right to left, each entry a hop the proxy before
// it saw: trusted entries are skipped, and the first untrusted one is the
// client. A malformed entry stops the walk at the last trusted hop. A request
// whose peer is not trusted has its X-Forwarded-For ignored, whatever it says.
//
// Null when there is no usable address: no socket (an in-process request), or
// a loopback address, which is a local proxy the server was not told to trust
// (every client would share it) or a local development run. The limiter then
// keys on the identifier alone, as it did before network keys existed.

type Cidr = { family: "ipv4" | "ipv6"; address: string; prefix: number };

// An address with no prefix is a single host.
export function parseCidr(entry: string): Cidr | null {
  const slash = entry.indexOf("/");
  const address = slash === -1 ? entry : entry.slice(0, slash);
  const version = isIP(address);
  if (version === 0) return null;
  const family = version === 4 ? "ipv4" : "ipv6";
  const max = version === 4 ? 32 : 128;
  let prefix = max;
  if (slash !== -1) {
    const raw = entry.slice(slash + 1);
    if (!/^\d{1,3}$/.test(raw)) return null;
    prefix = Number(raw);
    if (prefix > max) return null;
  }
  return { family, address, prefix };
}

export type TrustedProxies = { contains(address: string): boolean };

export function trustedProxySet(entries: readonly string[]): TrustedProxies {
  const list = new BlockList();
  for (const entry of entries) {
    const cidr = parseCidr(entry);
    if (!cidr) throw new Error("TRUSTED_PROXIES holds an entry that is not an address or CIDR block");
    list.addSubnet(cidr.address, cidr.prefix, cidr.family);
  }
  return {
    contains: (address) => {
      const normal = normalizeAddress(address);
      if (!normal) return false;
      return list.check(normal, isIP(normal) === 4 ? "ipv4" : "ipv6");
    },
  };
}

// An address as one canonical string: an IPv4-mapped IPv6 address is its IPv4
// address, a zone index is dropped. Null when it is not an address.
export function normalizeAddress(raw: string): string | null {
  let value = raw.trim();
  if (value.startsWith("[") && value.endsWith("]")) value = value.slice(1, -1);
  const zone = value.indexOf("%");
  if (zone !== -1) value = value.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(value);
  if (mapped?.[1]) value = mapped[1];
  const version = isIP(value);
  if (version === 0) return null;
  return version === 4 ? value : expandIpv6(value).join(":");
}

function expandIpv6(address: string): string[] {
  let text = address.toLowerCase();
  // A trailing dotted quad (::1.2.3.4) is two groups.
  const quad = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (quad) {
    const [a, b, c, d] = quad.slice(1).map(Number) as [number, number, number, number];
    text = `${text.slice(0, quad.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head = "", tail] = text.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const fill = tail === undefined ? [] : Array(8 - left.length - right.length).fill("0");
  return [...left, ...fill, ...right].map((group) => Number.parseInt(group, 16).toString(16));
}

function isLoopback(address: string): boolean {
  return address.startsWith("127.") || address === "0:0:0:0:0:0:0:1";
}

// The client address for a socket peer and the X-Forwarded-For values the
// request carried, or null when none is usable.
export function resolveClientAddress(
  peer: string | undefined,
  forwardedFor: readonly string[],
  trusted: TrustedProxies,
): string | null {
  const socket = peer ? normalizeAddress(peer) : null;
  if (!socket) return null;
  let client = socket;
  if (trusted.contains(socket)) {
    const hops = forwardedFor
      .flatMap((header) => header.split(","))
      .map((hop) => hop.trim())
      .filter((hop) => hop !== "");
    for (let i = hops.length - 1; i >= 0; i--) {
      const hop = normalizeAddress(hops[i] as string);
      // Malformed: stop at the last trusted hop.
      if (!hop) break;
      client = hop;
      if (!trusted.contains(hop)) break;
    }
  }
  return isLoopback(client) ? null : client;
}

// The network an address is counted in: its /24 for IPv4, its /56 for IPv6
// (the smallest prefix providers commonly delegate to one customer, who can
// otherwise move between 256 /64s at will).
export function clientNetwork(address: string): string {
  const normal = normalizeAddress(address);
  if (!normal) throw new Error("not an address");
  if (isIP(normal) === 4) {
    const [a, b, c] = normal.split(".");
    return `${a}.${b}.${c}.0/24`;
  }
  const groups = normal.split(":");
  const fourth = (Number.parseInt(groups[3] ?? "0", 16) & 0xff00).toString(16);
  return `${groups.slice(0, 3).join(":")}:${fourth}::/56`;
}

// The client network of a request handled by @hono/node-server, or null.
export function requestClientNetwork(c: Context, trusted: TrustedProxies): string | null {
  let peer: string | undefined;
  try {
    peer = getConnInfo(c).remote.address;
  } catch {
    // No socket: an in-process request.
    return null;
  }
  // Repeated headers arrive joined with commas, in order.
  const forwarded = c.req.raw.headers.get("x-forwarded-for");
  const address = resolveClientAddress(peer, forwarded ? [forwarded] : [], trusted);
  return address ? clientNetwork(address) : null;
}
