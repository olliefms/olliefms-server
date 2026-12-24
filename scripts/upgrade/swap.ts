// Replaces a running server by a newer one, as a rolling update does, while
// people use it, and fails when one of them would have noticed.
//
//   tsx scripts/upgrade/swap.ts <old checkout> <new checkout>
//
// Both are built (`npm run build:image`). The old server serves; the new one
// starts beside it and migrates the database under it; both serve for a while;
// the old one stops. Then the new one is replaced by a second copy of itself,
// which checks how it stops. All the while callers read every list there is,
// write records and follow the live events. docs/operations/upgrading.md
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { type AddressInfo, createServer as createNetServer } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { asAppRole } from "../../test/helpers/db.js";

const [oldDir, newDir] = process.argv.slice(2).map((d) => resolve(d));
if (!oldDir || !newDir) throw new Error("usage: tsx scripts/upgrade/swap.ts <old checkout> <new checkout>");

// The longest anybody may wait for an answer while versions change places.
const SLOWEST_MS = 5_000;
const BOTH_SERVE_MS = 12_000;
// How long this version may take to stop with nothing slow in hand.
const STOP_MS = 4_000;
const failures: string[] = [];
const fail = (what: string) => {
  failures.push(what);
  console.error(`FAILED: ${what}`);
};

const freePort = () =>
  new Promise<number>((done) => {
    const s = createNetServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => done(port));
    });
  });

type Copy = { name: string; port: number; process: ChildProcess; exited: Promise<number | null> };

// What stands in for the load balancer: each request goes to one of the copies
// in service.
let inService: Copy[] = [];
const router = createServer((req, res) => {
  const copy = inService[Math.floor(Math.random() * inService.length)];
  if (!copy) return void res.writeHead(503).end();
  const onward = httpRequest(
    { host: "127.0.0.1", port: copy.port, method: req.method, path: req.url, headers: req.headers },
    (answer) => {
      res.writeHead(answer.statusCode ?? 502, { ...answer.headers, "x-copy": copy.name });
      answer.pipe(res);
      // Cut off, not finished: the caller must see that too.
      answer.on("error", () => res.destroy());
    },
  );
  onward.on("error", () =>
    res.headersSent ? res.destroy() : res.writeHead(502, { "x-copy": copy.name }).end(),
  );
  res.on("close", () => onward.destroy());
  req.pipe(onward);
});
await new Promise<void>((done) => router.listen(0, "127.0.0.1", done));
const base = `http://localhost:${(router.address() as AddressInfo).port}`;

const container = await new PostgreSqlContainer("pgvector/pgvector:pg17").start();
const env: Record<string, string> = {
  PATH: process.env.PATH ?? "",
  DATABASE_URL: await asAppRole(container),
  AUTH_SECRET: "upgrade-check".repeat(4),
  PUBLIC_BASE_URL: base,
  RP_ID: "localhost",
  RATE_LIMIT: "off",
  // Nothing leaves this computer.
  GEOCODING: "off",
};

async function start(name: string, dir: string): Promise<Copy> {
  const port = await freePort();
  const child = spawn(process.execPath, ["dist/index.js"], {
    cwd: dir,
    env: { ...env, PORT: String(port) },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const say = (chunk: Buffer) => {
    for (const line of chunk.toString().trimEnd().split("\n")) {
      console.log(`  [${name}] ${line}`);
      // Something was given up on (src/shutdown.ts).
      if (name !== "old" && line.startsWith("stopping:")) fail(`${name}: ${line}`);
    }
  };
  child.stdout?.on("data", say);
  child.stderr?.on("data", say);
  const exited = new Promise<number | null>((done) => child.once("exit", (code) => done(code)));
  const copy = { name, port, process: child, exited };
  let gone = false;
  void exited.then(() => {
    gone = true;
  });
  for (const until = Date.now() + 180_000; ; ) {
    if (gone) throw new Error(`${name} ended while it started`);
    const ok = await fetch(`http://127.0.0.1:${port}/v1/system/health`).then(
      (r) => r.ok,
      () => false,
    );
    if (ok) return copy;
    if (Date.now() > until) throw new Error(`${name} did not start in three minutes`);
    await sleep(200);
  }
}

type Operation = { operationId?: string; parameters?: Array<{ required?: boolean }>; responses: object };
const contract = JSON.parse(readFileSync(join(oldDir, "openapi.json"), "utf8")) as {
  paths: Record<string, Record<string, Operation>>;
};
// Every question the old version answers that needs nothing filled in.
const questions = Object.entries(contract.paths)
  .filter(([path, on]) => on.get && !path.includes("{") && !path.endsWith("/stream"))
  .filter(([, on]) => !on.get?.parameters?.some((p) => p.required))
  // The whole company at once: slow by nature.
  .filter(([path]) => !path.startsWith("/v1/export"))
  .map(([path]) => path);

let token = "";
let slowest = { ms: 0, what: "" };
let answered = 0;
// What the old version answered each question with, alone. Some it refuses: this
// caller is no driver or tablet.
const usual = new Map<string, number>();
async function ask(method: string, path: string, body?: unknown): Promise<unknown> {
  const what = `${method} ${path}`;
  const started = Date.now();
  let from = "?";
  try {
    const res = await fetch(base + path, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    from = res.headers.get("x-copy") ?? "?";
    const text = await res.text();
    answered++;
    const ms = Date.now() - started;
    if (ms > slowest.ms) slowest = { ms, what: `${what} from ${from}` };
    const before = usual.get(what);
    if (method === "GET" && before === undefined) usual.set(what, res.status);
    const refused = res.status >= 400 && (method !== "GET" || (before !== undefined && before < 400));
    if (res.status >= 500 || refused) fail(`${what} from ${from}: ${res.status} ${text.slice(0, 300)}`);
    return res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : undefined;
  } catch (err) {
    fail(`${what} from ${from}: ${err instanceof Error ? `${err.message} ${err.cause ?? ""}` : err}`);
    return undefined;
  }
}

const made: string[] = [];
let n = 0;
async function write(): Promise<void> {
  const id = ++n;
  const customer = (await ask("POST", "/v1/customers", { name: `Customer ${id}` })) as { id?: string };
  if (!customer?.id) return;
  made.push(customer.id);
  await ask("PATCH", `/v1/customers/${customer.id}`, { name: `Customer ${id}, renamed` });
  const load = (await ask("POST", "/v1/loads", { customerId: customer.id })) as { id?: string };
  if (!load?.id) return;
  made.push(load.id);
  await ask("GET", `/v1/loads/${load.id}`);
  const trip = (await ask("POST", "/v1/trips", {})) as { id?: string };
  if (!trip?.id) return;
  made.push(trip.id);
  await ask("GET", `/v1/trips/${trip.id}`);
}

// Follows the live events as an app does: from where it was when a stream ends.
const seen = new Set<string>();
const announced = new Set<string>();
let follow = true;
let streams = 0;
const following = new AbortController();
async function followEvents(): Promise<void> {
  let last: string | undefined;
  while (follow) {
    let from = "?";
    try {
      const res = await fetch(`${base}/v1/events/stream`, {
        headers: { authorization: `Bearer ${token}`, ...(last ? { "last-event-id": last } : {}) },
        signal: following.signal,
      });
      if (!res.ok || !res.body) {
        fail(`the event stream answered ${res.status}`);
        await sleep(500);
        continue;
      }
      from = res.headers.get("x-copy") ?? "?";
      streams++;
      let text = "";
      for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
        text += chunk;
        const frames = text.split("\n\n");
        text = frames.pop() ?? "";
        for (const frame of frames) {
          const id = /^id: (.*)$/m.exec(frame)?.[1];
          const data = /^data: (.*)$/m.exec(frame)?.[1];
          if (id) last = id;
          if (!data) continue;
          const event = JSON.parse(data) as { entityId: string };
          if (id && seen.has(id)) fail(`the event ${id} arrived twice`);
          if (id) seen.add(id);
          if (/^event: .*\.created$/m.test(frame)) announced.add(event.entityId);
        }
      }
    } catch (err) {
      if (!follow) return;
      // The version before may not know better.
      if (from !== "old") fail(`the event stream from ${from} was cut off: ${err}`);
      await sleep(100);
    }
  }
}

let use = true;
async function reader(): Promise<void> {
  for (let i = Math.floor(Math.random() * questions.length); use; i++) {
    await ask("GET", questions[i % questions.length] as string);
    await sleep(10);
  }
}
async function writer(): Promise<void> {
  while (use) {
    await write();
    await sleep(50);
  }
}

// A person's request that is under way when the copy is told to stop.
function halfSent(copy: Copy): { finish(): Promise<{ status: number; id?: string }> } {
  const body = JSON.stringify({ name: `Sent while ${copy.name} stopped` });
  let answer: (got: { status: number; id?: string }) => void = () => {};
  const got = new Promise<{ status: number; id?: string }>((done) => {
    answer = done;
  });
  const req = httpRequest(
    {
      host: "127.0.0.1",
      port: copy.port,
      method: "POST",
      path: "/v1/customers",
      headers: {
        host: new URL(base).host,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "content-length": Buffer.byteLength(body),
      },
    },
    (res) => {
      let text = "";
      res.on("data", (chunk) => {
        text += chunk;
      });
      res.on("end", () => answer({ status: res.statusCode ?? 0, id: JSON.parse(text).id }));
    },
  );
  req.on("error", () => answer({ status: 0 }));
  req.write(body.slice(0, 5));
  return {
    finish: () => {
      req.end(body.slice(5));
      return got;
    },
  };
}

// The copy that stops, and the one that serves from then on.
async function retire(copy: Copy, next: Copy): Promise<void> {
  const thisVersion = copy.name !== "old";
  // Some platforms send requests for a moment after the signal. The version
  // before may not allow for that.
  if (!thisVersion) inService = [next];
  const half = thisVersion ? halfSent(copy) : undefined;
  // Answers already on their way.
  await sleep(thisVersion ? 300 : 2_000);
  const started = Date.now();
  copy.process.kill("SIGTERM");
  if (half) {
    await sleep(500);
    inService = [next];
    await sleep(1_000);
    const { status, id } = await half.finish();
    if (status !== 201 || !id)
      fail(`a request under way when ${copy.name} was told to stop was answered ${status}`);
    else made.push(id);
  }
  const code = await Promise.race([copy.exited, sleep(10_000, "late" as const)]);
  if (code === "late") {
    copy.process.kill("SIGKILL");
    if (thisVersion) fail(`${copy.name} was still running ten seconds after it was told to stop`);
  } else if (code !== 0 && thisVersion) fail(`${copy.name} ended with ${code}`);
  const took = Date.now() - started;
  console.log(`${copy.name} stopped after ${took} ms`);
  if (thisVersion && took > STOP_MS) fail(`${copy.name} took ${took} ms to stop`);
}

const running: Copy[] = [];
try {
  console.log(`the old version serves (${questions.length} lists and pages are asked for)`);
  const old = await start("old", oldDir);
  running.push(old);
  inService = [old];
  const scopes = [
    ...new Set(
      readFileSync(join(oldDir, "docs/scopes.md"), "utf8").matchAll(/^\| `([^`]+)` \|.*\| in use \|/gm),
    ),
  ].map((m) => m[1] as string);
  const account = JSON.parse(
    execFileSync(
      process.execPath,
      [
        "dist/cli/index.js",
        ...["idp", "service-account", "create", "--name", "Upgrade check", "--allow-privileged", "--json"],
        ...scopes.filter((s) => !s.endsWith(":self")).flatMap((s) => ["--scope", s]),
      ],
      { cwd: oldDir, env, encoding: "utf8" },
    ),
  ) as { clientId: string; secret?: string; clientSecret?: string };
  const granted = await fetch(`${base}/idp/oauth2/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: `Basic ${Buffer.from(`${account.clientId}:${account.secret ?? account.clientSecret}`).toString("base64")}`,
    },
    body: new URLSearchParams({ grant_type: "client_credentials", resource: base }),
  });
  token = ((await granted.json()) as { access_token?: string }).access_token ?? "";
  if (!token) throw new Error(`no token: ${granted.status}`);

  // So that the lists have something behind them.
  await ask("POST", "/v1/accounting/books", { startsOn: "2026-01-01" });
  await ask("PUT", "/v1/ifta/profile", { baseJurisdiction: "TN" });
  for (const path of questions) await ask("GET", path);
  const refused = questions.filter((path) => (usual.get(`GET ${path}`) ?? 500) >= 400);
  console.log(`refused to this caller: ${refused.join(", ")}`);

  const work = [followEvents(), reader(), reader(), writer(), writer()];
  await sleep(4_000);
  if (failures.length) throw new Error("the old version fails by itself");

  console.log("the new version starts beside it");
  const next = await start("new", newDir);
  running.push(next);
  console.log("both serve");
  inService = [old, next];
  await sleep(BOTH_SERVE_MS);
  await retire(old, next);

  console.log("the new version is replaced by another copy of itself");
  const again = await start("again", newDir);
  running.push(again);
  inService = [next, again];
  await sleep(2_000);
  await retire(next, again);
  await sleep(2_000);

  use = false;
  await Promise.all(work.slice(1));
  await sleep(1_000);
  follow = false;
  following.abort();
  await work[0];

  const missed = made.filter((id) => !announced.has(id));
  if (missed.length) fail(`${missed.length} of ${made.length} new records never reached the event stream`);
  if (slowest.ms > SLOWEST_MS) fail(`somebody waited ${slowest.ms} ms: ${slowest.what}`);
  if (streams < 3) fail(`the event stream was opened ${streams} times, so its ends were not tried`);
  console.log(
    `${answered} answers, ${made.length} records made, ${streams} streams, slowest ${slowest.ms} ms (${slowest.what})`,
  );
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
} finally {
  use = false;
  follow = false;
  following.abort();
  for (const copy of running) copy.process.kill("SIGKILL");
  router.close();
  router.closeAllConnections();
  await container.stop();
}
console.log(failures.length ? `${failures.length} failure(s)` : "nobody would have noticed");
process.exit(failures.length ? 1 : 0);
