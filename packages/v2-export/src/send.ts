import { createHash } from "node:crypto";
import { open, readdir, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { ExportError } from "./errors.ts";
import { hashOf } from "./hash.ts";

// Sends an export folder to a v3 server's API, tries the import there, and
// imports what a trial run showed (docs/operations/v2-migration.md).

const V2 = "/v1/imports/v2";
// Small enough that a poor connection loses little when a part fails.
const PART = 8 * 1024 * 1024;
const AT_ONCE = 3;
const TRIES = 6;

export type Credential = { token: string } | { clientId: string; clientSecret: string };
export type Options = {
  payFrom: string | null;
  termsDays: number | null;
  customerMap: Array<{ from: string; to: string }>;
  replace: boolean;
  discardChanges: boolean;
};
type Part = { sha256: string; size: number };
export type State = {
  maxPartBytes: number;
  upload: { parts: { total: number; received: number }; complete: boolean; missing: string[] } | null;
};
export type Run = {
  id: string;
  kind: "trial" | "import";
  status: "queued" | "running" | "succeeded" | "failed";
  failure: { reason: string; detail: string } | null;
};
type Deps = { fetch?: typeof fetch; wait?: (ms: number) => Promise<void>; log?: (line: string) => void };

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function serverAt(to: string, credential: Credential, deps: Deps = {}) {
  const ask = deps.fetch ?? fetch;
  const wait = deps.wait ?? pause;
  const log = deps.log ?? (() => {});
  let url: URL;
  try {
    url = new URL(to);
  } catch {
    throw new ExportError(`--to ${to} is not an address`);
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !local) throw new ExportError("--to must be an https address");
  // The secret goes nowhere it could be read on the way.
  const safe = (address: unknown) => {
    const found = URL.canParse(String(address)) ? new URL(String(address)) : null;
    if (!found || (found.protocol !== "https:" && !(local && found.protocol === "http:")))
      throw new ExportError(`the server names no safe address to sign in at (${String(address)})`);
    return found;
  };
  const base = url.origin;
  let held: { token: string; until: number } | undefined;

  async function token(): Promise<string> {
    if ("token" in credential) return credential.token;
    if (held && held.until > Date.now()) return held.token;
    // The first of the addresses that answers.
    const found = async (...addresses: string[]) => {
      for (const [n, address] of addresses.entries()) {
        const res = await ask(address);
        if (res.ok) return (await res.json()) as Record<string, unknown>;
        if (res.status >= 500 || res.status === 429) throw new Error(`${address} answered ${res.status}`);
        if (n === addresses.length - 1)
          throw new ExportError(`${address} answered ${res.status}: is --to an OllieFMS server?`);
      }
      return {};
    };
    const about = await found(`${base}/.well-known/oauth-protected-resource`);
    const issuer = safe((about.authorization_servers as string[] | undefined)?.[0]);
    const path = issuer.pathname.replace(/\/$/, "");
    const server = await found(
      `${issuer.origin}/.well-known/oauth-authorization-server${path}`,
      `${issuer.origin}${path}/.well-known/openid-configuration`,
    );
    const encoded = [credential.clientId, credential.clientSecret].map(encodeURIComponent).join(":");
    const res = await ask(safe(server.token_endpoint).href, {
      method: "POST",
      headers: {
        authorization: `Basic ${Buffer.from(encoded).toString("base64")}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        resource: String(about.resource),
      }).toString(),
    });
    if (res.status >= 500 || res.status === 429) throw new Error(`signing in answered ${res.status}`);
    const got = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
    if (!res.ok || !got.access_token)
      throw new ExportError(`signing in failed (${res.status}): check the client id and secret`);
    held = { token: got.access_token, until: Date.now() + ((got.expires_in ?? 300) - 60) * 1000 };
    return held.token;
  }

  // Tries again when the server is busy, restarting or out of reach. Every
  // call here is safe to repeat: the two that start a run carry a key.
  async function call<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const bytes = body instanceof Uint8Array;
    let renewed = false;
    for (let attempt = 1; ; attempt++) {
      let res: Response | undefined;
      let why = "";
      let used = "";
      try {
        used = await token();
        res = await ask(`${base}${path}`, {
          method,
          headers: {
            ...headers,
            authorization: `Bearer ${used}`,
            ...(body === undefined
              ? {}
              : { "content-type": bytes ? "application/octet-stream" : "application/json" }),
          },
          ...(body === undefined ? {} : { body: bytes ? (body as BodyInit) : JSON.stringify(body) }),
        });
      } catch (err) {
        if (err instanceof ExportError) throw err;
        why = (err as Error).message;
      }
      if (res?.ok) return (res.status === 204 ? null : await res.json()) as T;
      // Several calls can meet the same expired token: the first gives it up.
      const expired = res?.status === 401 && !("token" in credential) && !renewed;
      if (expired) {
        renewed = true;
        if (held?.token === used) held = undefined;
      }
      if (res && !expired && res.status !== 429 && res.status < 500) {
        const said = (await res.json().catch(() => ({}))) as {
          detail?: string;
          title?: string;
          errors?: Array<{ path: string; message: string }>;
        };
        const more = said.errors?.map((e) => `${e.path}: ${e.message}`).join("; ");
        const hint =
          res.status === 403
            ? " The account needs the permission company:import, which only owners hold."
            : "";
        throw new ExportError(
          `the server said no (${res.status}): ${more || said.detail || said.title || "no reason"}.${hint}`,
        );
      }
      why ||= `it answered ${res?.status}`;
      if (attempt >= TRIES)
        throw new ExportError(`${base} could not be reached: ${why}. Run this again to go on.`);
      const asked = Number(res?.headers.get("retry-after") ?? 0) * 1000;
      if (!expired) await wait(Math.max(asked, 1000 * 2 ** (attempt - 1)));
    }
  }

  async function finished(run: Run): Promise<Run> {
    let now = run;
    while (now.status === "queued" || now.status === "running") {
      await wait(2000);
      now = await call<Run>("GET", `${V2}/runs/${run.id}`);
    }
    if (now.status === "failed")
      throw new ExportError(`it did not work, and nothing was changed: ${now.failure?.detail}`);
    return now;
  }
  const key = () => ({ "idempotency-key": crypto.randomUUID() });

  return {
    // Everything the server does not have yet.
    async send(dir: string): Promise<State> {
      const { manifest, parts, damaged } = await describe(dir);
      for (const path of damaged)
        log(`left out, because it is not the file v2 stored (the report lists it as missing): ${path}`);
      let state = await call<State>("PUT", `${V2}/export`, manifest);
      for (;;) {
        const { missing, parts: counted } = state.upload ?? { missing: [], parts: { total: 0, received: 0 } };
        if (!missing.length) break;
        log(`sending: ${counted.received} of ${counted.total} parts are there`);
        const queue = [...missing];
        let stopped = false;
        await Promise.all(
          Array.from({ length: AT_ONCE }, async () => {
            for (let sha = queue.shift(); sha !== undefined && !stopped; sha = queue.shift()) {
              try {
                const read = parts.get(sha);
                if (!read) throw new ExportError("another export was sent to the server meanwhile");
                await call("PUT", `${V2}/parts/${sha}`, await read());
              } catch (err) {
                stopped = true;
                throw err;
              }
            }
          }),
        );
        state = await call<State>("GET", V2);
      }
      log("the whole export is there");
      return state;
    },
    async trial(options: Options): Promise<Run> {
      return finished(await call<Run>("POST", `${V2}/trials`, options, key()));
    },
    async import(trialId: string): Promise<Run> {
      return finished(
        await call<Run>("POST", `${V2}/trials/${encodeURIComponent(trialId)}/import`, undefined, key()),
      );
    },
    async report(id: string): Promise<{ text: string } & Record<string, unknown>> {
      return call("GET", `${V2}/runs/${encodeURIComponent(id)}/report`);
    },
    async discard(): Promise<void> {
      await call("DELETE", `${V2}/export`);
    },
  };
}

type Read = () => Promise<Uint8Array>;

// What the export folder holds, and how to read each part of it.
export async function describe(dir: string) {
  const written = JSON.parse(
    await readFile(join(dir, "manifest.json"), "utf8").catch(() => {
      throw new ExportError(`${dir} is not a finished export: it has no manifest.json`);
    }),
  ) as {
    format: string;
    version: number;
    exportedAt: string;
    tables: Record<string, { file: string; rows: number; sha256: string }>;
    unknownTables: string[];
    files: { copied: number; missing: string[] } | null;
  };
  const parts = new Map<string, Read>();
  const tables: Record<string, { rows: number; sha256: string; parts: Part[] }> = {};
  for (const [name, t] of Object.entries(written.tables)) {
    const path = join(dir, basename(t.file));
    const file = await open(path).catch(() => {
      throw new ExportError(`the export's ${name} file is missing: export again`);
    });
    try {
      const { size } = await file.stat();
      const cut: Part[] = [];
      for (let at = 0; at < size; at += PART) {
        const read = piece(path, at, Math.min(PART, size - at));
        const sha256 = createHash("sha256")
          .update(await read())
          .digest("hex");
        cut.push({ sha256, size: Math.min(PART, size - at) });
        parts.set(sha256, read);
      }
      tables[name] = { rows: t.rows, sha256: t.sha256, parts: cut };
    } finally {
      await file.close();
    }
  }
  let files: Part[] | null = null;
  const damaged: string[] = [];
  if (written.files) {
    files = [];
    // <files>/ab/cd/<sha256>, named by what it holds.
    for (const f of await readdir(join(dir, "files"), { recursive: true, withFileTypes: true })) {
      if (!f.isFile() || !/^[0-9a-f]{64}$/.test(f.name)) continue;
      const path = join(f.parentPath, f.name);
      if ((await hashOf(path)) !== f.name) {
        damaged.push(path);
        continue;
      }
      const { size } = await stat(path);
      files.push({ sha256: f.name, size });
      if (!parts.has(f.name)) parts.set(f.name, () => readFile(path));
    }
    files.sort((a, b) => a.sha256.localeCompare(b.sha256));
  }
  const { format, version, exportedAt, unknownTables } = written;
  return { manifest: { format, version, exportedAt, tables, unknownTables, files }, parts, damaged };
}

const piece =
  (path: string, at: number, length: number): Read =>
  async () => {
    const file = await open(path);
    try {
      const bytes = Buffer.alloc(length);
      for (let got = 0; got < length; ) {
        const { bytesRead } = await file.read(bytes, got, length - got, at + got);
        if (!bytesRead) throw new ExportError(`${path} changed while it was sent: export again`);
        got += bytesRead;
      }
      return bytes;
    } finally {
      await file.close();
    }
  };

// Two columns: the name in v2, the name to use. As `olliefms v2 import` reads it.
export function customerMap(text: string): Options["customerMap"] {
  const cell = /\s*(?:"((?:[^"]|"")*)"|([^",]*))\s*/.source;
  const row = new RegExp(`^${cell},${cell}$`);
  return text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .flatMap((line, n) => {
      if (line.trim() === "") return [];
      const m = row.exec(line);
      const from = (m?.[1]?.replaceAll('""', '"') ?? m?.[2] ?? "").trim();
      const to = (m?.[3]?.replaceAll('""', '"') ?? m?.[4] ?? "").trim().replace(/\s+/g, " ");
      if (!from || !to)
        throw new ExportError(`line ${n + 1} of the customer map is not "name in v2,name in v3"`);
      return [{ from, to }];
    });
}
