import { hasScope, registerModuleScopes, type Scope } from "../core/auth/scopes.js";
import { registerEventVisibility } from "../events/policy.js";
import { registerModuleNotificationTypes } from "../notifications/catalog.js";
import type { LoadedModule } from "./manifest.js";

// What the loaded modules add to the core's catalogs: their scopes (and the
// built-in roles that get them), the kinds of record they write events about,
// and their notification types. Runs once at boot, before the app is built,
// for every loaded module, enabled or not: a scope must not come and go with
// a toggle, or tokens and webhooks would change meaning under their holders.
export function registerModuleCatalogs(modules: readonly LoadedModule[]): void {
  for (const m of modules) {
    const name = m.def.name;
    registerModuleScopes(
      name,
      Object.fromEntries(
        Object.entries(m.def.scopes ?? {}).map(([scope, def]) => [
          scope,
          {
            description: def.description,
            reach: scope.endsWith(":self") ? ("own" as const) : ("all" as const),
            defaultRoles: def.defaultRoles ?? [],
          },
        ]),
      ),
    );
    for (const [kind, def] of Object.entries(m.def.eventKinds ?? {})) {
      const readScope = def.readScope as Scope;
      registerEventVisibility(kind, (p) => p.kind !== "anonymous" && hasScope(p.scopes, readScope));
    }
    registerModuleNotificationTypes(
      name,
      Object.fromEntries(
        Object.entries(m.def.notificationTypes ?? {}).map(([type, def]) => [
          type,
          {
            scopes: def.scopes as readonly Scope[],
            webhook: def.webhook ?? true,
            urgency: def.urgency ?? "normal",
            title: (d: Record<string, unknown>) => safeText(def.title, d, type),
            body: (d: Record<string, unknown>) => safeText(def.body, d, ""),
            path: (e: { kind: string; id: string }, d: Record<string, unknown>) => {
              try {
                const path = def.path(e, d);
                return typeof path === "string" && path.startsWith("/") ? path : "/";
              } catch {
                return "/";
              }
            },
          },
        ]),
      ),
    );
  }
}

// A module's text for a push message or webhook: a throw or a non-string
// falls back, so one module's bug never stops a delivery.
function safeText(fn: (d: Record<string, unknown>) => string, d: Record<string, unknown>, fallback: string) {
  try {
    const text = fn(d);
    return typeof text === "string" ? text : fallback;
  } catch {
    return fallback;
  }
}
