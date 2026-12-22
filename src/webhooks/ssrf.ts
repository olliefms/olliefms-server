import { lookup } from "node:dns/promises";
import { BlockList, isIP, type LookupFunction } from "node:net";

// Where a webhook may be sent (issue #4's SSRF guard). Checked when a webhook
// is registered or changed, and again on every delivery: the host is resolved,
// every address it resolves to must be public, and the request goes to the
// address checked (send.ts pins it), so a DNS answer that changes between the
// check and the connection cannot point it inside the network.

const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4],
] as const)
  blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 128],
  ["::1", 128],
  ["64:ff9b::", 96], // NAT64
  ["64:ff9b:1::", 48],
  ["100::", 64],
  ["2001::", 23], // IETF protocol assignments (Teredo among them)
  ["2001:db8::", 32],
  ["2002::", 16], // 6to4
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10],
  ["ff00::", 8], // multicast
] as const)
  blocked.addSubnet(net, bits, "ipv6");

export type Allowance = { allowHttp: boolean; allowedCidrs: readonly string[] };

const allowListOf = (cidrs: readonly string[]) => {
  const list = new BlockList();
  for (const c of cidrs) {
    const [net = "", bits = ""] = c.split("/");
    const family = isIP(net) === 6 ? "ipv6" : "ipv4";
    list.addSubnet(net, Number(bits), family);
  }
  return list;
};

// The IPv4 address an IPv4-mapped IPv6 address carries, if it is one. Such
// an address is judged by its IPv4 address. (No ::ffff:0:0/96 rule above: a
// BlockList matches IPv4 addresses against it too, which would refuse every one.)
function mappedV4(address: string): string | null {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (m?.[1]) return m[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  if (!hex?.[1] || !hex[2]) return null;
  const hi = Number.parseInt(hex[1], 16);
  const lo = Number.parseInt(hex[2], 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

export function addressAllowed(address: string, allowedCidrs: readonly string[] = []): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  const v4 = family === 6 ? mappedV4(address) : address;
  const [addr, type] = v4 ? [v4, "ipv4" as const] : [address, "ipv6" as const];
  if (allowedCidrs.length && allowListOf(allowedCidrs).check(addr, type)) return true;
  return !blocked.check(addr, type);
}

export class WebhookTargetError extends Error {}

// The URL as a webhook may hold it, or a WebhookTargetError saying why not.
export function parseTarget(raw: string, allow: Allowance): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new WebhookTargetError("not a URL");
  }
  if (url.protocol !== "https:" && !(allow.allowHttp && url.protocol === "http:"))
    throw new WebhookTargetError(allow.allowHttp ? "must be an http or https URL" : "must be an https URL");
  if (url.username || url.password) throw new WebhookTargetError("must not carry a user name or password");
  if (url.hash) throw new WebhookTargetError("must not have a fragment");
  if (raw.length > 2000) throw new WebhookTargetError("must be at most 2000 characters");
  return url;
}

export type Resolved = { url: URL; address: string; family: 4 | 6 };

// A lookup for http(s).request that answers the address resolveTarget checked,
// so the host is never resolved a second time.
export const pinnedLookup =
  (target: Resolved): LookupFunction =>
  (_host, opts, cb) => {
    if ((opts as { all?: boolean }).all) {
      (cb as unknown as (e: null, a: Array<{ address: string; family: number }>) => void)(null, [
        { address: target.address, family: target.family },
      ]);
    } else cb(null, target.address, target.family);
  };

export type Resolver = (host: string) => Promise<Array<{ address: string; family: number }>>;
const systemResolver: Resolver = (host) => lookup(host, { all: true, verbatim: true });

// Resolves the URL's host and checks every address. The first is the one to
// connect to.
export async function resolveTarget(
  raw: string,
  allow: Allowance,
  resolve: Resolver = systemResolver,
): Promise<Resolved> {
  const url = parseTarget(raw, allow);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  let addresses: Array<{ address: string; family: number }>;
  if (isIP(host)) addresses = [{ address: host, family: isIP(host) }];
  else {
    if (host === "localhost" || host.endsWith(".localhost"))
      throw new WebhookTargetError("names a local host");
    try {
      addresses = await resolve(host);
    } catch {
      throw new WebhookTargetError(`${host} did not resolve`);
    }
  }
  if (!addresses.length) throw new WebhookTargetError(`${host} did not resolve`);
  for (const a of addresses) {
    if (!addressAllowed(a.address, allow.allowedCidrs))
      throw new WebhookTargetError(`${host} resolves to a private or reserved address`);
  }
  const first = addresses[0] as { address: string; family: number };
  return { url, address: first.address, family: first.family === 6 ? 6 : 4 };
}
