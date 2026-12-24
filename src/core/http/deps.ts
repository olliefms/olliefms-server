import type { Config } from "../../config.js";
import type { Db } from "../../db/client.js";
import type { BlobStore } from "../../documents/blobStore.js";
import type { NotificationBus } from "../../events/bus.js";
import type { EventBus } from "../../events/stream.js";
import type { ModuleHost } from "../../modules/host.js";
import type { Tenancy } from "../../tenancy/provider.js";
import type { BuiltinAccounts } from "../auth/builtin.js";
import type { TokenVerifier } from "../auth/issuer.js";
import type { UserinfoSource } from "../auth/userinfo.js";
import type { Limiter } from "./limiter.js";

// What the app is built from. Here rather than in src/app.ts, so the core's
// route modules can name it without importing the composition root.
export type AppDeps = {
  db: Db;
  // Built-in mode only: the built-in identity provider, loaded by a composition
  // root (src/boot.ts) with a dynamic import. Absent in external mode.
  builtin?: BuiltinAccounts;
  config: Config;
  version: string;
  driverProfileIdFor: (principalId: string) => Promise<string | null>;
  eventBus: EventBus;
  // The caller's own notifications, live (src/notifications/routes.ts).
  notificationBus: NotificationBus;
  // SSE keepalive and the principal re-check. Defaults to 25s inside the stream.
  sseHeartbeatMs?: number;
  // Aborted when the server begins to stop: every open stream then ends as a
  // finished answer, so its client comes back at once, to another instance.
  stopping?: AbortSignal;
  // External mode only. Defaults to a verifier that fetches the configured
  // issuer's keys. Tests pass one with their own clock.
  issuerVerifier?: TokenVerifier;
  // External mode only. Defaults to the configured issuer's userinfo endpoint,
  // unless OIDC_USERINFO is off. Tests pass one with a shorter timeout.
  userinfo?: UserinfoSource;
  // The per-network limiter (src/core/http/limiter.ts). Defaults to a new one
  // for the app. Tests pass their own.
  limiter?: Limiter;
  // The background job runner, told when a write has queued a job so it need
  // not wait for its next poll. Absent: jobs are found at the next poll, by
  // whichever instance runs one.
  jobs?: { wake(): void };
  // The loaded modules (OLLIE_MODULES), from a composition root. Absent: none,
  // and /v1/modules lists nothing.
  modules?: ModuleHost;
  // Where document bytes live. Defaults to the store DOCUMENT_STORE names.
  blobStore?: BlobStore;
  // Which tenant each request is for (src/tenancy/provider.ts). Defaults to the
  // one tenant of a self-hosted install.
  tenancy?: Tenancy;
};
