import { createHash, timingSafeEqual } from "node:crypto";
import { BlockList, isIP } from "node:net";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";
import type { Config } from "../../config.js";

// Who is on the other end of a request, as far as the server can tell, and
// the network that address belongs to. Used to key the sign-in limiter
// (src/idp/LIMITER.md) by (identifier, client network), and the per-network
// limiter (src/core/http/limiter.ts) by client network.
//
// The socket peer is the client unless it is one of TRUSTED_PROXIES. Then
// X-Forwarded-For is walked right to left, each entry a hop the proxy before
// it saw: trusted entries are skipped, and the first untrusted one is the
// client. A malformed entry stops the walk at the last trusted hop. A request
// whose peer is not trusted has its X-Forwarded-For ignored, whatever it says.
//
// With TRUSTED_PROXY_SECRET set the peer's address is not enough: the proxy also
// sends the secret in PROXY_SECRET_HEADER, or its X-Forwarded-For is ignored
// too. Another program on the proxy's host has the same address and no secret.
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

export type TrustedProxies = {
  contains(address: string): boolean;
  // Whether a request with this PROXY_SECRET_HEADER value came through the
  // proxy: always, when no secret is set.
  proves(secret: string | null | undefined): boolean;
};

export const PROXY_SECRET_HEADER = "x-olliefms-proxy-secret";

export function trustedProxySet(entries: readonly string[], secret: string | null = null): TrustedProxies {
  // Compared as digests: equal lengths, in constant time.
  const digest = (value: string) => createHash("sha256").update(value).digest();
  const expected = secret === null ? null : digest(secret);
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
    proves: (given) => expected === null || (!!given && timingSafeEqual(digest(given), expected)),
  };
}

// An address as one canonical string, or null when it is not an address. A
// hop may carry a port (`a.b.c.d:port`, `[v6]:port`) or brackets; a zone
// index is dropped. IPv4 written as IPv6 (mapped `::ffff:a.b.c.d` or
// `::ffff:cb00:7109`, or the old IPv4-compatible `::a.b.c.d`) is its IPv4
// address, so a mapped loopback is loopback and a mapped client is keyed as
// that client.
export function normalizeAddress(raw: string): string | null {
  let value = raw.trim();
  const bracketed = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(value);
  if (bracketed) {
    if (bracketed[2] !== undefined && Number(bracketed[2]) > 65535) return null;
    value = bracketed[1] as string;
  } else {
    const withPort = /^(\d{1,3}(?:\.\d{1,3}){3}):(\d{1,5})$/.exec(value);
    if (withPort) {
      if (Number(withPort[2]) > 65535) return null;
      value = withPort[1] as string;
    }
  }
  const zone = value.indexOf("%");
  if (zone !== -1) value = value.slice(0, zone);
  const version = isIP(value);
  if (version === 0) return null;
  if (version === 4) return value;
  const groups = expandIpv6(value);
  const embedded = embeddedIpv4(groups);
  return embedded ?? groups.join(":");
}

// The IPv4 address an IPv6 address carries as IPv4-mapped (::ffff:0:0/96) or
// IPv4-compatible (::/96 with a non-zero first octet, so :: and ::1 stay
// IPv6), or null.
function embeddedIpv4(groups: string[]): string | null {
  const head = groups.slice(0, 5);
  if (head.some((group) => group !== "0")) return null;
  const marker = groups[5];
  if (marker !== "0" && marker !== "ffff") return null;
  const high = Number.parseInt(groups[6] ?? "0", 16);
  const low = Number.parseInt(groups[7] ?? "0", 16);
  if (marker === "0" && high >> 8 === 0) return null;
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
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

// Private and link-local ranges: a peer there that sends X-Forwarded-For is
// most likely a proxy nobody listed in TRUSTED_PROXIES.
const PRIVATE = new BlockList();
PRIVATE.addSubnet("10.0.0.0", 8, "ipv4");
PRIVATE.addSubnet("172.16.0.0", 12, "ipv4");
PRIVATE.addSubnet("192.168.0.0", 16, "ipv4");
PRIVATE.addSubnet("100.64.0.0", 10, "ipv4");
PRIVATE.addSubnet("169.254.0.0", 16, "ipv4");
PRIVATE.addSubnet("fc00::", 7, "ipv6");
PRIVATE.addSubnet("fe80::", 10, "ipv6");
const isPrivate = (address: string) => PRIVATE.check(address, isIP(address) === 4 ? "ipv4" : "ipv6");

// Proxy trust fails silently otherwise: each warning is printed once per
// process. Tests replace the sink, which also forgets what was printed.
let warn: (message: string) => void = (message) => console.warn(message);
const warned = new Set<string>();
export function setClientAddressWarner(next: ((message: string) => void) | undefined): void {
  warn = next ?? ((message) => console.warn(message));
  warned.clear();
}
function warnOnce(kind: string, message: string): void {
  if (warned.has(kind)) return;
  warned.add(kind);
  warn(message);
}

// The client address for a socket peer and the X-Forwarded-For values the
// request carried, or null when none is usable.
export function resolveClientAddress(
  peer: string | undefined,
  forwardedFor: readonly string[],
  trusted: TrustedProxies,
  proxySecret?: string | null,
): string | null {
  const socket = peer ? normalizeAddress(peer) : null;
  if (!socket) return null;
  let client = socket;
  const hops = forwardedFor
    .flatMap((header) => header.split(","))
    .map((hop) => hop.trim())
    .filter((hop) => hop !== "");
  if (trusted.contains(socket) && !trusted.proves(proxySecret)) {
    if (hops.length > 0) {
      warnOnce(
        "unproven-proxy",
        "A peer in TRUSTED_PROXIES sent X-Forwarded-For without the right X-OllieFMS-Proxy-Secret, so it " +
          "is ignored. If it is your proxy, have it send TRUSTED_PROXY_SECRET in that header; if not, " +
          "something else on that address is calling this server.",
      );
    }
  } else if (trusted.contains(socket)) {
    for (let i = hops.length - 1; i >= 0; i--) {
      const hop = normalizeAddress(hops[i] as string);
      // Malformed: stop at the last trusted hop.
      if (!hop) {
        warnOnce(
          "unreadable-hop",
          "A trusted proxy sent an X-Forwarded-For hop that is not an address; the limiters key such " +
            "requests on the last trusted hop. Check what the proxy writes into the header.",
        );
        break;
      }
      client = hop;
      if (!trusted.contains(hop)) break;
    }
  } else if (hops.length > 0 && isLoopback(socket)) {
    // The one reliable sign of a local proxy nobody listed: the server cannot
    // see what it is bound to, or what is in front of it.
    warnOnce(
      "untrusted-loopback-proxy",
      "A loopback peer that is not in TRUSTED_PROXIES sent X-Forwarded-For, which is ignored: the " +
        "limiters see no client network behind it, so every client shares one bucket per class and " +
        "anyone can exhaust it. If it is your proxy, list its address in TRUSTED_PROXIES.",
    );
  } else if (hops.length > 0 && isPrivate(socket)) {
    warnOnce(
      "untrusted-private-peer",
      "A peer on a private network that is not in TRUSTED_PROXIES sent X-Forwarded-For, which is " +
        "ignored: the limiters key every client behind it as that one peer. If it is your " +
        "proxy, list its address in TRUSTED_PROXIES.",
    );
  }
  return isLoopback(client) ? null : client;
}

// Tailscale's IPv6 range. Every device of every tailnet has one address in it,
// given by Tailscale and not the device's to change.
const TAILSCALE_IPV6 = "fd7a:115c:a1e0:";

// The network an address is counted in: its /24 for IPv4, its /56 for IPv6
// (the smallest prefix providers commonly delegate to one customer, who can
// otherwise move between 256 /64s at will). A Tailscale IPv6 address is counted
// alone, or a whole tailnet would be one network. Tailscale's IPv4 addresses
// need no such rule: they are spread over 16,384 /24s.
export function clientNetwork(address: string): string {
  const normal = normalizeAddress(address);
  if (!normal) throw new Error("not an address");
  if (isIP(normal) === 4) {
    const [a, b, c] = normal.split(".");
    return `${a}.${b}.${c}.0/24`;
  }
  if (normal.startsWith(TAILSCALE_IPV6)) return `${normal}/128`;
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
  const address = resolveClientAddress(
    peer,
    forwarded ? [forwarded] : [],
    trusted,
    c.req.raw.headers.get(PROXY_SECRET_HEADER),
  );
  return address ? clientNetwork(address) : null;
}

export type LimitWarning = { level: "warn" | "info"; message: string };

// What boot says about proxy trust and RATE_LIMIT (src/boot.ts), before the
// app serves. A log line, not a boot step: nothing here fails boot.
export function limitWarnings(
  config: Pick<Config, "oidc" | "rateLimit" | "trustedProxies" | "trustedProxySecret">,
): LimitWarning[] {
  const lines: LimitWarning[] = [];
  const builtin = config.oidc === null;
  const on = config.rateLimit === "on";
  if (config.trustedProxies.length === 0 && (builtin || on)) {
    const parts = [
      "TRUSTED_PROXIES is empty: X-Forwarded-For is ignored and each connection's own address is the client.",
    ];
    if (builtin) {
      parts.push(
        "The sign-in limiter keys on it: behind a proxy on loopback that is the identifier alone (no client " +
          "network), so a stranger's failures delay the owner.",
      );
    }
    if (on) {
      parts.push(
        "The per-network limits key on it: behind a proxy on loopback every client shares one bucket per " +
          "class, and anyone can exhaust it.",
      );
    }
    parts.push(
      "Behind any other proxy every client shares the proxy's network. List the proxy's address in TRUSTED_PROXIES.",
    );
    lines.push({ level: "warn", message: parts.join(" ") });
  }
  if (config.trustedProxies.length > 0 && config.trustedProxySecret === null && (builtin || on)) {
    lines.push({
      level: "info",
      message:
        `TRUSTED_PROXY_SECRET is unset: anything that connects from ${config.trustedProxies.join(", ")} ` +
        "(TRUSTED_PROXIES), such as another program on the proxy's host, can name any client address. If the " +
        "proxy can send a header of your choosing, set the secret here and there.",
    });
  }
  if (!on) {
    lines.push({
      level: "info",
      message:
        "RATE_LIMIT is off: no per-network limits; your reverse proxy must limit token, sign-in, authorize, " +
        "link, unlock and pairing routes",
    });
  }
  if (config.trustedProxies.some((entry) => parseCidr(entry)?.prefix === 0)) {
    lines.push({
      level: "warn",
      message:
        "TRUSTED_PROXIES holds an entry with prefix 0: every peer is trusted to name any client in " +
        "X-Forwarded-For, which bypasses the limiters and lets anyone spend another network's budget. " +
        "Never trust a range untrusted clients connect from.",
    });
  }
  return lines;
}
