// What every container issuer needs: gating by AUTH_MATRIX_IDPS, images that
// are there or a named failure, loopback URLs, and a small cookie-keeping
// browser for driving login pages.
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:net";
import {
  GenericContainer,
  getContainerRuntimeClient,
  ImageName,
  type PortWithOptionalBinding,
  type StartedTestContainer,
} from "testcontainers";
import { MATRIX_IDPS, type MatrixIdp } from "./images.js";

// AUTH_MATRIX_IDPS: a comma list of IdP names, or all. Unset: none, so nobody's
// npm test pulls an IdP image. An unknown name is an error, not a silent skip.
export function selectedIdps(value = process.env.AUTH_MATRIX_IDPS): Set<MatrixIdp> {
  const names = (value ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean);
  if (names.includes("all")) return new Set(MATRIX_IDPS);
  const unknown = names.filter((name) => !(MATRIX_IDPS as readonly string[]).includes(name));
  if (unknown.length) {
    throw new Error(`AUTH_MATRIX_IDPS names unknown IdPs: ${unknown.join(", ")} (known: ${MATRIX_IDPS})`);
  }
  return new Set(names as MatrixIdp[]);
}

export const matrixEnabled = (idp: MatrixIdp) => selectedIdps().has(idp);

// An enabled IdP whose image is missing and cannot be pulled fails, by name:
// a matrix run that skipped would be a green lie.
export async function ensureImage(ref: string): Promise<void> {
  const client = await getContainerRuntimeClient();
  const name = ImageName.fromString(ref);
  if (await client.image.exists(name)) return;
  try {
    await client.image.pull(name);
  } catch (err) {
    throw new Error(
      `auth matrix: image ${ref} is not available and could not be pulled; ` +
        `run npm run test:matrix:pull with network access (${(err as Error).message})`,
    );
  }
}

// A container whose published ports listen on 127.0.0.1 only, so an IdP's
// admin API is not reachable from the network while a test runs.
export class LoopbackContainer extends GenericContainer {
  withLoopbackPorts(...ports: PortWithOptionalBinding[]): this {
    this.withExposedPorts(...ports);
    for (const bindings of Object.values(this.hostConfig.PortBindings ?? {})) {
      for (const binding of bindings as Array<{ HostIp?: string }>) binding.HostIp = "127.0.0.1";
    }
    return this;
  }
}

// A port free on loopback now, for an issuer whose URL is configured before it starts.
export async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (!address || typeof address === "string") throw new Error("no port");
  return address.port;
}

// The verifier accepts an http issuer only on loopback, so every container
// must be reached there. Returns the one host name every URL uses.
export function loopback(container: StartedTestContainer): "127.0.0.1" {
  const host = container.getHost();
  if (host !== "localhost" && host !== "127.0.0.1") {
    throw new Error(
      `auth matrix: containers are reached at ${host}, not loopback; an http issuer must be on loopback ` +
        "(unset TESTCONTAINERS_HOST_OVERRIDE or run Docker locally)",
    );
  }
  return "127.0.0.1";
}

export function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

export const basicAuth = (id: string, secret: string) =>
  `Basic ${Buffer.from(`${encodeURIComponent(id)}:${encodeURIComponent(secret)}`).toString("base64")}`;

export const form = (fields: Record<string, string>) => new URLSearchParams(fields).toString();

// A browser that keeps cookies per host and never follows a redirect itself.
export class Browser {
  private jar = new Map<string, Map<string, string>>();

  async go(
    url: string,
    init: RequestInit = {},
  ): Promise<{ res: Response; text: string; location: string | null }> {
    const host = new URL(url).host;
    const cookies = this.jar.get(host) ?? new Map<string, string>();
    this.jar.set(host, cookies);
    const headers = new Headers(init.headers);
    if (cookies.size) headers.set("cookie", [...cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const res = await fetch(url, { ...init, headers, redirect: "manual" });
    for (const line of res.headers.getSetCookie()) {
      const [pair] = line.split(";");
      const at = pair?.indexOf("=") ?? -1;
      if (pair && at > 0) cookies.set(pair.slice(0, at).trim(), pair.slice(at + 1));
    }
    const next = res.headers.get("location");
    return { res, text: await res.text(), location: next ? new URL(next, url).toString() : null };
  }

  postForm(url: string, fields: Record<string, string>) {
    return this.go(url, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form(fields),
    });
  }
}

// POSTs a form to a token endpoint and returns the JSON, or throws with the
// endpoint's answer.
export async function tokenRequest(
  url: string,
  fields: Record<string, string>,
  headers: Record<string, string> = {},
): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: form(fields),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof body.access_token !== "string") {
    throw new Error(`token endpoint ${url}: ${res.status} ${JSON.stringify(body)}`);
  }
  return body;
}

// Polls url until it answers 200, for state a container applies after it is ready.
export async function waitFor200(url: string, timeoutMs: number, what: string): Promise<void> {
  const until = Date.now() + timeoutMs;
  let last = "";
  while (Date.now() < until) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
      last = `${res.status}`;
    } catch (err) {
      last = (err as Error).message;
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`auth matrix: ${what} did not answer 200 at ${url} within ${timeoutMs} ms (last: ${last})`);
}
