import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Running as the system sees and writes every tenant's rows (docs/STATE_MACHINES.md
// section 35, T3). Only the server's own work may: adding a file here is a
// design change, reviewed as one.
const ROOT = resolve(import.meta.dirname, "../..");
const SRC = join(ROOT, "src");

const SYSTEM_CALLERS = [
  "src/accounting/job.ts", // queues the instance accounting.tick job
  "src/core/auth/companyAppsPrune.ts", // queues the instance prune job
  "src/db/migrate.ts", // migrations and the module table check
  "src/demo/jobs.ts", // queues the instance jobs for visitors' demos
  "src/demo/visitors.ts", // queues the one that makes them ready
  "src/documents/prune.ts", // queues the instance prune job
  "src/email/send.ts", // queues and runs the instance email.prune job
  "src/jobs/queue.ts", // claims across tenants
  "src/jobs/runner.ts", // runs a job that has no tenant
  "src/notifications/jobs.ts", // queues the compliance scan and prune jobs
  "src/positions/prune.ts", // queues the instance prune job
  "src/routing/job.ts", // queues the instance miles.tick job
  "src/tenancy/cli.ts", // olliefms tenant ...
  "src/tenancy/context.ts", // defines it
  "src/tenancy/deletionNotices.ts", // queues the instance deletion notices job
  "src/tracking/updates.ts", // queues the instance tracking.tick job
  "src/usage/measure.ts", // measures each company's part of the database, an instance job
  "src/usage/meter.ts", // writes down every company's use at once
  "src/usage/store.ts", // GET /v1/instance/usage, for the operator: numbers only
  "src/v2import/jobs.ts", // queues the instance v2.prune job
  "src/webhooks/cli.ts", // push rotate-key: the instance's VAPID key and every tenant's subscriptions
];

// Setting the tenant settings by hand bypasses the context; only the pool
// wrapper does, and inTenantOf, for part of one transaction.
const SET_CONFIG_WRITERS = ["src/db/client.ts", "src/tenancy/within.ts"];

// Acting in a tenant the caller is not in: the operator's API alone.
const OTHER_TENANT_CALLERS = ["src/tenancy/routes.ts", "src/tenancy/within.ts"];

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return files(path);
    return path.endsWith(".ts") ? [path] : [];
  });
}

const sources = files(SRC).map((path) => ({
  path: relative(ROOT, path).split("\\").join("/"),
  text: readFileSync(path, "utf8"),
}));

describe("tenancy boundary", () => {
  it("runs as the system only from the server's own work", () => {
    const callers = sources.filter((s) => /\basSystem\b/.test(s.text)).map((s) => s.path);
    expect(callers.sort()).toEqual([...SYSTEM_CALLERS].sort());
  });

  it("acts in another tenant only from the operator's API", () => {
    const callers = sources.filter((s) => /\binTenantOf\b/.test(s.text)).map((s) => s.path);
    expect(callers.sort()).toEqual(OTHER_TENANT_CALLERS);
  });

  it("sets the tenant on a connection only where listed", () => {
    const writers = sources
      .filter(
        (s) => /app\.tenant_(id|scope)/.test(s.text) && /set_config|\bset\s+(local\s+)?app\./i.test(s.text),
      )
      .map((s) => s.path);
    expect(writers.sort()).toEqual(SET_CONFIG_WRITERS);
  });
});
