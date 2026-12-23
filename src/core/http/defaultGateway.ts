import { readFileSync } from "node:fs";

// The gateway of this container's network, from the kernel's route table: the
// address a request has when the container runtime passes on a published port.
// Null outside Linux, and where there is no IPv4 default route.
export function defaultGateway(): string | null {
  let table: string;
  try {
    table = readFileSync("/proc/net/route", "utf8");
  } catch {
    return null;
  }
  return gatewayIn(table);
}

const RTF_UP_GATEWAY = 0x3;

// Several default routes: the one with the lowest metric, as the kernel picks.
export function gatewayIn(table: string): string | null {
  let best: { gateway: string; metric: number } | null = null;
  for (const line of table.split("\n").slice(1)) {
    const [, destination, gateway, flags, , , metric, mask] = line.trim().split(/\s+/);
    if (destination !== "00000000" || mask !== "00000000" || !gateway || !/^[0-9A-F]{8}$/i.test(gateway))
      continue;
    if ((Number.parseInt(flags ?? "", 16) & RTF_UP_GATEWAY) !== RTF_UP_GATEWAY) continue;
    const cost = Number(metric);
    if (best && best.metric <= cost) continue;
    // The kernel prints the address as a little-endian number.
    const octets = (gateway.match(/../g) ?? []).reverse().map((octet) => Number.parseInt(octet, 16));
    best = { gateway: octets.join("."), metric: cost };
  }
  return best?.gateway ?? null;
}
