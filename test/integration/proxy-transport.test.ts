import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server as HttpServer, request as httpRequest } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { connect as tlsConnect } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// The quick-start proxy is the caddy:2 image (v2.11.9 as of the image config
// pulled for this test) with `network_mode: host` and the repo Caddyfile mounted
// at /etc/caddy/Caddyfile. These tests run that binary the way the image does
// (`caddy run --config <Caddyfile> --adapter caddyfile`) and send the credential
// -bearing requests the API actually accepts. They fail while a non-loopback
// socket still completes any of those requests as cleartext HTTP.

const CADDY_VERSION = "v2.11.9";
const CADDY_TARBALL = `caddy_2.11.9_linux_${process.arch === "arm64" ? "arm64" : "amd64"}.tar.gz`;
const CADDY_SHA512: Record<string, string> = {
  "caddy_2.11.9_linux_amd64.tar.gz":
    "0e85544340290a16ce4bfb76fe7d65e9de1bf3a6e67f5ccfff30b30d27ea4c73e078077b7bf3e58ae60b6b12e44327705287059c775bca5782e8ee85ea7edd75",
  "caddy_2.11.9_linux_arm64.tar.gz":
    "9e5e76d7888542924de2c25353ae87c5f77e2a22c5b1198633cae13688922282e05383d142599205c88d8d80eee5e967d291214d7abce4835329a191b20dd6e0",
};
const ROOT = join(import.meta.dirname, "..", "..");
const API_UPSTREAM = { host: "127.0.0.1", port: 13000 };

type Listener = { host: string; port: number };
type Exchange = { statusLine: string | null; forwarded: boolean; refused: boolean; httpsRejection: boolean };

// Go's net/http writes this and nothing else when a TLS listener's handshake
// sees an HTTP request (src/net/http/server.go, Go 1.26, the version Caddy
// v2.11.9 builds with). The application handler does not run.
const HTTPS_REJECTION = "Client sent an HTTP request to an HTTPS server.\n";

const PASSWORD_SIGN_IN = {
  name: "password sign-in",
  method: "POST",
  target: "/idp/sign-in",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    method: "password",
    username: "placeholder-user",
    password: "placeholder-password",
    csrf: "placeholder-csrf",
    oauth_query: "",
  }).toString(),
};
const PASSWORD_RESET = {
  name: "password reset",
  method: "POST",
  target: "/idp/account/reset",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    csrf: "placeholder-csrf",
    token: "placeholder-link",
    password: "placeholder-password",
    confirm: "placeholder-password",
  }).toString(),
};
const TOKEN_ENDPOINT = {
  name: "token endpoint",
  method: "POST",
  target: "/idp/oauth2/token",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: "placeholder-refresh",
    client_id: "placeholder-client",
    client_secret: "placeholder-client-secret",
  }).toString(),
};
const SESSION_COOKIE = {
  name: "session cookie",
  method: "GET",
  target: "/idp/oauth2/userinfo",
  headers: { cookie: "olliefms-idp.session_token=placeholder-session" },
  body: "",
};
const BEARER_ME = {
  name: "bearer on /v1/me",
  method: "GET",
  target: "/v1/me",
  headers: { authorization: "Bearer placeholder-bearer" },
  body: "",
};
const BEARER_LOADS = {
  name: "bearer on /v1/loads",
  method: "GET",
  target: "/v1/loads",
  headers: { authorization: "Bearer placeholder-bearer" },
  body: "",
};
const DEVICE_UNLOCK = {
  name: "device unlock",
  method: "POST",
  target: "/v1/devices/placeholder-device/unlock",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ secret: "placeholder-device-secret" }),
};

const OPERATIONS = [
  PASSWORD_SIGN_IN,
  PASSWORD_RESET,
  TOKEN_ENDPOINT,
  SESSION_COOKIE,
  BEARER_ME,
  BEARER_LOADS,
  DEVICE_UNLOCK,
];

let backend: HttpServer | undefined;
let caddy: ChildProcess | undefined;
let caddyLog = "";
const forwarded: string[] = [];

function shippedCaddyfile(): string {
  return join(ROOT, "Caddyfile");
}

function nonInternal(family: "IPv4" | "IPv6"): string[] {
  const found: string[] = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== family) continue;
      if (family === "IPv6" && entry.address.toLowerCase().startsWith("fe80:")) continue;
      found.push(entry.address);
    }
  }
  return [...new Set(found)];
}

function isLoopback(host: string): boolean {
  return host === "::1" || host.startsWith("127.");
}

// Linux prints the IPv6 unspecified address as eight zero groups. Caddy's
// `bind 0.0.0.0 ::` sockets show up that way in /proc/net/tcp6, including the
// IPv4 wildcard when it is dual-stacked.
function isWildcard(host: string): boolean {
  const normalized = host.toLowerCase();
  return (
    normalized === "0.0.0.0" || normalized === "::" || normalized === "0:0:0:0:0:0:0:0" || normalized === ""
  );
}

function isExposed(listener: Listener): boolean {
  return isWildcard(listener.host) || !isLoopback(listener.host);
}

function destinations(listener: Listener): string[] {
  if (isWildcard(listener.host)) {
    const hosts = [...nonInternal("IPv4"), ...nonInternal("IPv6")];
    if (listener.host !== "0.0.0.0") hosts.push("::1");
    return hosts;
  }
  return isLoopback(listener.host) ? [] : [listener.host];
}

function parseIpv4(hex: string): string {
  const value = Number.parseInt(hex, 16);
  return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >> 24) & 0xff].join(".");
}

function parseIpv6(hex: string): string {
  const bytes: number[] = [];
  for (let word = 0; word < 4; word += 1) {
    const chunk = hex.slice(word * 8, word * 8 + 8);
    for (let i = 6; i >= 0; i -= 2) bytes.push(Number.parseInt(chunk.slice(i, i + 2), 16));
  }
  const parts: string[] = [];
  for (let i = 0; i < 8; i += 1) {
    const hi = bytes[i * 2];
    const lo = bytes[i * 2 + 1];
    if (hi === undefined || lo === undefined) return "::";
    parts.push(((hi << 8) | lo).toString(16));
  }
  return parts.join(":");
}

async function listenSockets(pid: number): Promise<Listener[]> {
  const inodes = new Set<string>();
  let fds: string[] = [];
  try {
    fds = await readdir(`/proc/${pid}/fd`);
  } catch {
    return [];
  }
  for (const fd of fds) {
    try {
      const target = await readlink(`/proc/${pid}/fd/${fd}`);
      const inode = /^socket:\[(\d+)\]$/.exec(target)?.[1];
      if (inode) inodes.add(inode);
    } catch {
      // The fd can close between readdir and readlink.
    }
  }
  const listeners: Listener[] = [];
  for (const file of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    const text = await readFile(file, "utf8");
    for (const line of text.trim().split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields[3] !== "0A") continue;
      if (!inodes.has(fields[9] ?? "")) continue;
      const [addr, portHex] = (fields[1] ?? "").split(":");
      if (!addr || !portHex) continue;
      const host = addr.length === 8 ? parseIpv4(addr) : parseIpv6(addr);
      listeners.push({ host, port: Number.parseInt(portHex, 16) });
    }
  }
  return listeners;
}

function exchange(host: string, port: number, operation: (typeof OPERATIONS)[number]): Promise<Exchange> {
  const before = forwarded.length;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (statusLine: string | null, refused: boolean, httpsRejection: boolean) => {
      if (settled) return;
      settled = true;
      resolve({ statusLine, forwarded: forwarded.length > before, refused, httpsRejection });
    };
    const req = httpRequest(
      {
        host,
        port,
        method: operation.method,
        path: operation.target,
        headers: { connection: "close", ...operation.headers },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        const line = `HTTP/${res.httpVersion} ${res.statusCode ?? ""}`.trim();
        const done = () => {
          const body = Buffer.concat(chunks).toString("utf8");
          const httpsRejection = res.statusCode === 400 && body === HTTPS_REJECTION;
          finish(line.startsWith("HTTP/") ? line : null, false, httpsRejection);
        };
        res.on("end", done);
        res.on("error", done);
      },
    );
    req.setTimeout(3_000, () => req.destroy());
    req.on("error", (error: NodeJS.ErrnoException) => {
      const refused =
        error.code === "ECONNREFUSED" || error.code === "ENETUNREACH" || error.code === "EHOSTUNREACH";
      finish(null, refused, false);
    });
    req.end(operation.body);
  });
}

// A finished handshake or a TLS alert means the peer spoke TLS. Cleartext HTTP
// instead makes the client report a wrong-version record, which is not an alert.
function peerSpeaksTls(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const socket = tlsConnect({ host, port, rejectUnauthorized: false }, () => {
      finish(true);
      socket.end();
    });
    socket.setTimeout(3_000, () => {
      socket.destroy();
      finish(false);
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      finish((error.code ?? "").includes("ALERT"));
    });
  });
}

async function sha512(file: string): Promise<string> {
  const hash = createHash("sha512");
  hash.update(await readFile(file));
  return hash.digest("hex");
}

async function caddyBinary(): Promise<string> {
  const dir = join(tmpdir(), `olliefms-caddy-${CADDY_VERSION}`);
  const binary = join(dir, "caddy");
  try {
    if ((await stat(binary)).isFile()) return binary;
  } catch {
    // Download it below.
  }
  await mkdir(dir, { recursive: true });
  const archive = join(dir, CADDY_TARBALL);
  const response = await fetch(
    `https://github.com/caddyserver/caddy/releases/download/${CADDY_VERSION}/${CADDY_TARBALL}`,
  );
  if (!response.ok) throw new Error(`caddy download failed: ${response.status}`);
  await writeFile(archive, Buffer.from(await response.arrayBuffer()));
  const digest = await sha512(archive);
  const expected = CADDY_SHA512[CADDY_TARBALL];
  if (digest !== expected) throw new Error(`caddy tarball checksum mismatch for ${CADDY_TARBALL}`);
  await new Promise<void>((resolve, reject) => {
    const child = spawn("tar", ["-xzf", archive, "-C", dir, "caddy"], { stdio: "inherit" });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`tar exited ${code}`))));
  });
  return binary;
}

async function waitForListen(pid: number): Promise<Listener[]> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (caddy?.exitCode != null) {
      throw new Error(`caddy exited ${caddy.exitCode} before listening\n${caddyLog}`);
    }
    const sockets = await listenSockets(pid);
    if (sockets.some((socket) => socket.port === 3000)) return sockets;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`caddy did not listen on port 3000\n${caddyLog}`);
}

beforeAll(async () => {
  forwarded.length = 0;
  backend = createServer((req, res) => {
    forwarded.push(`${req.method} ${req.url}`);
    res.writeHead(200, {
      "content-type": "text/plain",
      "set-cookie": "olliefms-idp.session_token=placeholder-session; Path=/; HttpOnly; SameSite=Lax",
    });
    res.end("placeholder-bearer");
  });
  await new Promise<void>((resolve, reject) => {
    backend?.once("error", reject);
    backend?.listen(API_UPSTREAM.port, API_UPSTREAM.host, () => resolve());
  });

  const binary = await caddyBinary();
  const dataDir = join(tmpdir(), `olliefms-caddy-data-${process.pid}`);
  await rm(dataDir, { recursive: true, force: true });
  await mkdir(dataDir, { recursive: true });
  caddy = spawn(binary, ["run", "--config", shippedCaddyfile(), "--adapter", "caddyfile"], {
    env: { PATH: process.env.PATH ?? "", XDG_CONFIG_HOME: dataDir, XDG_DATA_HOME: dataDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  caddy.stdout?.on("data", (chunk) => {
    caddyLog += chunk.toString();
  });
  caddy.stderr?.on("data", (chunk) => {
    caddyLog += chunk.toString();
  });
  if (!caddy.pid) throw new Error("caddy did not start");
  await waitForListen(caddy.pid);
}, 120_000);

afterAll(async () => {
  if (caddy?.pid && caddy.exitCode == null) {
    caddy.kill("SIGTERM");
    await new Promise((resolve) => setTimeout(resolve, 500));
    if (caddy.exitCode == null) caddy.kill("SIGKILL");
  }
  if (backend) await new Promise<void>((resolve) => backend?.close(() => resolve()));
});

describe("shipped reverse proxy", () => {
  it.each(OPERATIONS)("does not accept cleartext $name on a non-loopback listener", async (operation) => {
    if (!caddy?.pid) throw new Error("caddy is not running");
    const sockets = (await listenSockets(caddy.pid)).filter((socket) => socket.port === 3000);
    expect(sockets.length).toBeGreaterThan(0);
    const exposed = sockets.filter(isExposed);
    if (exposed.length === 0) return;

    const targets = [...new Set(exposed.flatMap(destinations))];
    expect(targets.length, `no non-loopback address to probe for ${JSON.stringify(exposed)}`).toBeGreaterThan(
      0,
    );

    let reached = 0;
    for (const host of targets) {
      const result = await exchange(host, 3000, operation);
      if (result.refused) continue;
      reached += 1;
      expect(result.forwarded, `${operation.name} via ${host} was forwarded in cleartext`).toBe(false);
      expect(
        result.statusLine === null || result.httpsRejection,
        `${operation.name} via ${host} completed as cleartext HTTP (${result.statusLine ?? "no status"})`,
      ).toBe(true);
      expect(await peerSpeaksTls(host, 3000), `${operation.name} via ${host} has no TLS listener`).toBe(true);
    }
    expect(reached, `${operation.name} could not connect to ${targets.join(", ")}`).toBeGreaterThan(0);
  });
});
