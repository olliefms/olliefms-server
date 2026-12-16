import type pg from "pg";
import { type AuditDraft, audited } from "../cli/audit.js";
import { failed, notFound, usage } from "../cli/errors.js";
import { table } from "../cli/output.js";
import type { Command, CommandModule } from "../cli/runner.js";
import type { ModulesConfig } from "../config.js";
import type { Db } from "../db/client.js";
import { createModuleHost, type ModuleHost } from "./host.js";
import { type LoadedModule, ModuleError } from "./manifest.js";
import { disableModule, enableModule } from "./ops.js";
import { presentModule } from "./routes.js";
import { ensureStates, statesOf } from "./state.js";

// The module commands: `olliefms module list|enable|disable`, and each loaded
// module's own commands as `olliefms <module> <command>`. Built by the CLI's
// composition root (src/cli/run.ts) from the modules OLLIE_MODULES loads.

async function hostFor(db: Db, modules: readonly LoadedModule[], config: ModulesConfig): Promise<ModuleHost> {
  let host: ModuleHost;
  try {
    host = createModuleHost({
      db,
      pool: (db as unknown as { $client: pg.Pool }).$client,
      modules,
      secretKey: config.secretKey,
    });
  } catch (err) {
    // A module that needs MODULES_SECRET_KEY: the message names the module and the setting only.
    if (err instanceof ModuleError) throw failed(err.message);
    throw err;
  }
  await ensureStates(
    db,
    modules.map((m) => m.def.name),
  );
  return host;
}

export function moduleCommands(modules: readonly LoadedModule[]): CommandModule {
  const find = (name: string | undefined) => {
    const m = modules.find((x) => x.def.name === name);
    if (!m) throw notFound("module-not-found", "no module by that name is loaded (OLLIE_MODULES)");
    return m;
  };

  const list: Command = {
    name: "module list",
    synopsis: "",
    summary:
      "List the modules OLLIE_MODULES loads: version, publisher, on or off, event delivery and connection.",
    prepare(_input, { config }) {
      return async ({ db }) => {
        await hostFor(db, modules, config.modules);
        const rows = await statesOf(
          db,
          modules.map((m) => m.def.name),
        );
        const data = modules.flatMap((m) => {
          const row = rows.get(m.def.name);
          return row ? [presentModule(m, row)] : [];
        });
        return {
          data: { modules: data },
          text: data.length
            ? table([
                ["NAME", "VERSION", "PUBLISHER", "ENABLED", "EVENTS", "CONNECTION"],
                ...data.map((d) => [
                  d.name,
                  d.version,
                  d.publisher,
                  d.enabled ? "yes" : "no",
                  d.events
                    ? d.events.error
                      ? `stopped (${d.events.error})`
                      : `at ${d.events.cursor ?? "-"}`
                    : "-",
                  d.connection
                    ? `${d.connection.status}${d.connection.account ? ` (${d.connection.account})` : ""}`
                    : "-",
                ]),
              ])
            : ["no modules loaded (OLLIE_MODULES is empty)"],
        };
      };
    },
  };

  const enable: Command = {
    name: "module enable",
    synopsis: "<module>",
    summary:
      "Turn a module on: it gets events from now on and its jobs run. On a module already on, resume event " +
      "delivery that stopped, from the event that failed.",
    args: [1, 1],
    prepare(input, { config }) {
      const m = find(input.positionals[0]);
      return async ({ db }) => {
        const host = await hostFor(db, modules, config.modules);
        const draft: AuditDraft = { target: m.def.name, detail: { module: m.def.name } };
        const out = await audited(db, "module enable", draft, async (tx) => {
          const o = await enableModule(tx, host, m);
          Object.assign(draft.detail, o);
          return o;
        });
        const line = out.changed
          ? "is on"
          : out.resumed
            ? "was on; event delivery resumed"
            : "was already on";
        return { data: { module: m.def.name, ...out }, text: [`module ${m.def.name} ${line}`] };
      };
    },
  };

  const disable: Command = {
    name: "module disable",
    synopsis: "<module>",
    summary: "Turn a module off: it gets no events and its jobs wait. Its settings and data stay.",
    args: [1, 1],
    prepare(input, { config }) {
      const m = find(input.positionals[0]);
      return async ({ db }) => {
        await hostFor(db, modules, config.modules);
        const draft: AuditDraft = { target: m.def.name, detail: { module: m.def.name } };
        const out = await audited(db, "module disable", draft, async (tx) => {
          const o = await disableModule(tx, m);
          Object.assign(draft.detail, o);
          return o;
        });
        return {
          data: { module: m.def.name, ...out },
          text: [`module ${m.def.name} ${out.changed ? "is off" : "was already off"}`],
        };
      };
    },
  };

  // A module's own commands, each run audited by name.
  const own: Command[] = modules.flatMap((m) =>
    (m.def.commands ?? []).map(
      (c): Command => ({
        name: `${m.def.name} ${c.name}`,
        synopsis: c.synopsis ?? "",
        summary: `${c.summary} (module ${m.def.name})`,
        ...(c.args ? { args: c.args } : {}),
        ...(c.options ? { options: c.options } : {}),
        prepare(input, { config }) {
          return async ({ db }) => {
            const host = await hostFor(db, modules, config.modules);
            const draft: AuditDraft = { target: m.def.name, detail: { module: m.def.name, command: c.name } };
            const result = await audited(db, "module command", draft, async () =>
              c.run(input, host.contextFor(m)),
            );
            if (!result || typeof result !== "object" || !Array.isArray(result.text)) {
              throw usage(`module ${m.def.name}: command ${c.name} returned no result`);
            }
            return { data: result.data ?? {}, text: result.text.map(String) };
          };
        },
      }),
    ),
  );

  return { commands: [list, enable, disable, ...own] };
}
