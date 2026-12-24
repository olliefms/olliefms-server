import { and, eq, gte, isNull, lt, or, sql } from "drizzle-orm";
import { UNSAFE_NAME } from "../cli/args.js";
import type { Config, IdpConfig } from "../config.js";
import { demoNow } from "../core/auth/public.js";
import type { Db, Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import { adminAudit } from "../db/schema/adminAudit.js";
import { oauthClient, oauthClientResource } from "../db/schema/idp.js";
import { DocumentFetchError, type DocumentFetcher, fetchPublicDocument } from "../http/publicDocument.js";
import { ClientSpecProblem, checkRedirectUri, registerClient, specColumns } from "./clients.js";
import { CLIENT_ID_RE } from "./clientsFile.js";
import { impersonates, refusedInvisible } from "./dcr.js";
import type { IdpErrorCode } from "./errors.js";
import { OIDC_SCOPES } from "./grant.js";

// Client ID Metadata Documents (draft-ietf-oauth-client-id-metadata-document),
// with IDP_CIMD=on: a program signs people in with an https address as its
// client_id, and the document there says what it is called and where its
// answers go. Nobody registers it. This is how Claude and other MCP clients
// connect (docs/operations/agents.md, docs/design/agent-sign-in.md).
//
// What it gets is an oauth_client row of kind "metadata", made or brought up to
// date at the authorize route and nowhere else: public (PKCE, no secret), never
// first-party, no sign-out address. Its person is asked every time, on a page
// that shows the host of the client id and the host the answer goes to
// (src/idp/pages.ts), so neither a consent given earlier nor a change of the
// document ever sends a code somewhere its person did not just see. Nothing is
// sent to its addresses before that.
//
// The address is a stranger's and anyone may make this server fetch it, so:
// - only an https URL on port 443, with a named public host that is not this
//   server's own and is on IDP_CIMD_HOSTS when that is set;
// - fetched through src/http/publicDocument.ts: public addresses only, no
//   redirect, 5 seconds, 10 KiB; at most FETCHES_AT_ONCE at a time for programs
//   nobody has signed in with and as many for those in use, one per address, and an
//   address that failed is left alone for 10 seconds;
// - behind the authorize route's per-network limit;
// - at most NEW_PER_HOUR new rows an hour and LIVE_MAX in all per tenant, with
//   unused ones pruned as dynamic clients are; nothing is fetched for a new
//   one once either is spent.
// Accepted, as for dynamic registration: with any host allowed, a few networks
// can spend the hourly budget and keep programs not seen before from
// connecting, or hold the fetches of new ones with hosts that never answer.
// Those in use are not affected, and IDP_CIMD_HOSTS ends it.

export const METADATA_MAX_BYTES = 10 * 1024;
export const METADATA_NEW_PER_HOUR = 60;
export const METADATA_LIVE_MAX = 1000;
const PRUNE_BATCH = 50;
// Held for the transaction that writes a client, so concurrent ones count in turn.
export const METADATA_LOCK = 0x6f6c6c6d64;

const CLIENT_ID_MAX = 500;
const MAX_URIS = 20;
const NAME_MAX = 100;
const FETCHES_AT_ONCE = 10;
// A pause between fetches of an address that failed, not a cached answer.
const RETRY_AFTER_MS = 10_000;

// How long a document is taken as current: what its Cache-Control says, within
// these; an hour when it says nothing.
const MIN_TTL_S = 5 * 60;
const MAX_TTL_S = 24 * 60 * 60;
const DEFAULT_TTL_S = 60 * 60;
// How much longer, while its host cannot be reached.
const STALE_MS = 24 * 60 * 60 * 1000;

// Every client id of this kind starts so, and no other kind's does (CLIENT_ID_RE,
// newClientId).
export const looksLikeMetadataId = (clientId: string): boolean => clientId.startsWith("https://");

// The client id as an address, or null when it cannot be one: https, a named
// host, port 443, a path, no user information, fragment or dot segment, and
// written as a URL parser writes it (ids are compared character by character).
export function metadataUrl(clientId: string): URL | null {
  if (!looksLikeMetadataId(clientId) || clientId.length > CLIENT_ID_MAX) return null;
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return null;
  }
  if (url.href !== clientId || url.hash || url.username || url.password || url.port) return null;
  if (url.pathname === "/") return null;
  // A name with a dot whose last label is not a number: never an address
  // literal, never a bare local name.
  return /\.[a-z][a-z0-9-]*$/.test(url.hostname) ? url : null;
}

// Whether a value given to an admin command or route is a client id of any kind.
export const isClientId = (value: string): boolean => CLIENT_ID_RE.test(value) || metadataUrl(value) !== null;

// Whether the settings now let a client of this id in.
export function metadataAllowed(idp: IdpConfig, clientId: string): boolean {
  const url = metadataUrl(clientId);
  if (!idp.cimd || !url) return false;
  return idp.cimd.hosts === null || idp.cimd.hosts.includes(url.hostname);
}

export type ClientDocument = { name: string | null; redirectUris: string[] };

// Something in a name that reads as a host ("claude.ai", "x by claude·ai"): on
// the page it could pass for the one host that is known to be true. Marks are
// dropped and what looks like a full stop is read as one. A full stop before a
// space ends a word ("Acme Inc. Assistant").
const DOTS =
  /[\u00B7\u0387\u06D4\u0701\u0702\u1390\u2022\u2024\u2027\u2219\u22C5\u2E31\u2E33\u3002\u30FB\uA4F8\uA60E\uFF61\uFF65]/gu;
export const readsAsHost = (name: string): boolean =>
  HOST_LIKE.test(name.normalize("NFKD").replace(/\p{M}/gu, "").replace(DOTS, "."));
const HOST_LIKE = /[\p{L}\p{N}]\.\p{L}{2,}|\d+\.\d+\.\d+\.\d+|:\/\//u;

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === "string");

// The document, judged: what is stored of it, or why it is refused. A document
// describes a program to every server there is, so what this one does not
// support is passed over when something it does is left: other grant types,
// other sign-in methods beside "none", redirect URIs of an app's own scheme.
// Every other member (logo_uri, client_uri, scope, jwks_uri, contacts, …) is
// ignored and never stored or fetched.
export function parseClientDocument(
  clientId: string,
  body: string,
  // This server's origins: an answer to one of them would borrow its name on
  // the consent page.
  own: readonly string[] = [],
): { ok: true; document: ClientDocument } | { ok: false; reason: string; meant: boolean } {
  // meant: whether it is a client document at all, published as one by its host.
  let meant = false;
  const bad = (reason: string) => ({ ok: false, reason, meant }) as const;
  let json: unknown;
  try {
    json = JSON.parse(body);
  } catch {
    return bad("not JSON");
  }
  if (json === null || typeof json !== "object" || Array.isArray(json)) return bad("not a JSON object");
  const m = json as Record<string, unknown>;
  if (m.client_id !== clientId) return bad("client_id is not the document's address");
  meant = true;
  if (m.client_secret !== undefined || m.client_secret_expires_at !== undefined) {
    return bad("holds a client secret");
  }
  const methods = m.token_endpoint_auth_methods_supported;
  if (methods !== undefined && !isStringArray(methods)) return bad("token_endpoint_auth_methods_supported");
  // Nobody can share a secret with a program known only by a public document.
  if (methods?.some((name) => name.startsWith("client_secret_"))) {
    return bad("token_endpoint_auth_methods_supported names a shared secret");
  }
  const method = m.token_endpoint_auth_method;
  if (methods ? !methods.includes("none") : method !== undefined && method !== "none") {
    return bad("no supported token_endpoint_auth_method (only none)");
  }
  if (
    m.grant_types !== undefined &&
    !(isStringArray(m.grant_types) && m.grant_types.includes("authorization_code"))
  ) {
    return bad("grant_types has no authorization_code");
  }
  if (
    m.response_types !== undefined &&
    !(isStringArray(m.response_types) && m.response_types.includes("code"))
  ) {
    return bad("response_types has no code");
  }
  if (!isStringArray(m.redirect_uris)) return bad("redirect_uris is not a list");
  if (m.redirect_uris.length > MAX_URIS) return bad(`more than ${MAX_URIS} redirect_uris`);
  const redirectUris = m.redirect_uris.filter((uri) => {
    try {
      checkRedirectUri(uri);
      return !own.includes(new URL(uri).origin);
    } catch (err) {
      if (err instanceof ClientSpecProblem) return false;
      throw err;
    }
  });
  if (!redirectUris.length) return bad("no redirect URI this server can use");
  // A name that could mislead is left out rather than refused: the page then
  // shows the address alone.
  const given = typeof m.client_name === "string" ? m.client_name.trim() : "";
  const usable =
    given &&
    given.length <= NAME_MAX &&
    !UNSAFE_NAME.test(given) &&
    !refusedInvisible(given) &&
    !readsAsHost(given);
  return { ok: true, document: { name: usable ? given : null, redirectUris: [...new Set(redirectUris)] } };
}

export function ttlSeconds(cacheControl: string): number {
  const directives = cacheControl
    .toLowerCase()
    .split(",")
    .map((d) => d.trim());
  if (directives.some((d) => d === "no-store" || d.startsWith("no-cache"))) return MIN_TTL_S;
  const maxAge = directives.map((d) => /^max-age="?(\d{1,10})"?$/.exec(d)?.[1]).find(Boolean);
  return maxAge === undefined ? DEFAULT_TTL_S : Math.min(MAX_TTL_S, Math.max(MIN_TTL_S, Number(maxAge)));
}

type Pool = "used" | "new";
type Fetched =
  | { kind: "document"; body: string; ttlS: number }
  | { kind: "temporary"; reason: string }
  | { kind: "refused"; reason: string };

// The documents, fetched. One per process: what is out there is the same for
// every tenant.
function documentSource(fetcher: DocumentFetcher, now: () => number) {
  // By address; those for programs in use counted apart, so that hosts that
  // never answer, which anyone can name, do not keep them waiting.
  const running = new Map<string, { pool: Pool; result: Promise<Fetched> }>();
  const failed = new Map<string, { until: number; result: Fetched }>();

  const read = async (clientId: string): Promise<Fetched> => {
    let res: Awaited<ReturnType<DocumentFetcher>>;
    try {
      res = await fetcher(clientId);
    } catch (err) {
      if (!(err instanceof DocumentFetchError)) throw err;
      return { kind: err.temporary ? "temporary" : "refused", reason: err.message };
    }
    if (res.status !== 200) {
      const temporary = res.status >= 500 || res.status === 429 || res.status === 408;
      return { kind: temporary ? "temporary" : "refused", reason: `answered ${res.status}` };
    }
    const type = res.contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (type !== "application/json" && !/^application\/[a-z0-9.-]+\+json$/.test(type)) {
      return { kind: "refused", reason: "not served as JSON" };
    }
    return { kind: "document", body: res.body, ttlS: ttlSeconds(res.cacheControl) };
  };

  return (clientId: string, pool: Pool): Promise<Fetched> => {
    const before = failed.get(clientId);
    if (before && before.until > now()) return Promise.resolve(before.result);
    failed.delete(clientId);
    const already = running.get(clientId);
    if (already) return already.result;
    if ([...running.values()].filter((r) => r.pool === pool).length >= FETCHES_AT_ONCE) {
      return Promise.resolve({ kind: "temporary", reason: "too many documents being fetched" });
    }
    const fetching = read(clientId)
      .then((result) => {
        if (result.kind !== "document") {
          // Bounded: the oldest goes first.
          if (failed.size >= 1000) failed.delete(failed.keys().next().value as string);
          failed.set(clientId, { until: now() + RETRY_AFTER_MS, result });
        }
        return result;
      })
      .finally(() => running.delete(clientId));
    running.set(clientId, { pool, result: fetching });
    return fetching;
  };
}

const specOf = (document: ClientDocument, scopes: string[] | null) => ({
  kind: "metadata" as const,
  name: document.name ?? "",
  redirectUris: document.redirectUris,
  postLogoutRedirectUris: [],
  authMethod: "none" as const,
  scopes,
  firstParty: false,
});

const sameList = (a: readonly string[] | null, b: readonly string[] | null) =>
  a === null || b === null ? a === b : a.length === b.length && a.every((v, i) => v === b[i]);

export type MetadataRefusal = {
  code: Extract<IdpErrorCode, "client_unchecked" | "client_not_listed" | "client_unsuitable">;
  detail: string;
};
const unchecked = (detail: string): MetadataRefusal => ({ code: "client_unchecked", detail });
const unsuitable = (detail: string): MetadataRefusal => ({ code: "client_unsuitable", detail });

export type MetadataClients = {
  // Before the authorize route looks at the client a request names: makes or
  // refreshes its row. Null when the route may go on (which it then does for
  // any client id, known or not), or the page that refuses it, with the reason
  // for the log.
  prepare(clientId: string | null): Promise<MetadataRefusal | null>;
  // Whether a grant of this client may still be used: false for a metadata
  // client the settings no longer let in.
  usable(clientId: string): boolean;
};

export function metadataClients(deps: {
  db: Db;
  config: Config;
  ensureResource: () => Promise<unknown>;
  fetcher?: DocumentFetcher;
  now?: () => number;
}): MetadataClients {
  const { db, config } = deps;
  const now = deps.now ?? Date.now;
  const idp = () => config.idp as IdpConfig;
  const fetched = documentSource(
    deps.fetcher ?? ((url) => fetchPublicDocument(url, { maxBytes: METADATA_MAX_BYTES })),
    now,
  );
  const usable = (clientId: string) => !looksLikeMetadataId(clientId) || metadataAllowed(idp(), clientId);

  return {
    usable,
    prepare: async (clientId) => {
      if (clientId === null || !looksLikeMetadataId(clientId)) return null;
      // Nothing is fetched for a stranger who made themselves a company.
      if ((await demoNow(db)) === "visitor") return unsuitable("metadata client: not in a visitor's demo");
      const own = [idp().issuer, config.apiResource, config.publicBaseUrl].map((u) => new URL(u));
      if (own.some((u) => u.hostname === metadataUrl(clientId)?.hostname))
        return unsuitable("metadata client: this server's own host");
      if (!usable(clientId)) {
        const host = metadataUrl(clientId)?.hostname;
        return host
          ? {
              code: "client_not_listed",
              detail: `metadata client: ${host} is not allowed by IDP_CIMD and IDP_CIMD_HOSTS`,
            }
          : unsuitable("metadata client: not a usable address");
      }
      const [row] = await db
        .select({
          disabled: oauthClient.disabled,
          expiresAt: oauthClient.metadataExpiresAt,
          // Set by a first token, so by someone who allowed it.
          lastUsedAt: oauthClient.lastUsedAt,
        })
        .from(oauthClient)
        .where(eq(oauthClient.clientId, clientId));
      // Disabled by an administrator: the route says so, and nothing is fetched.
      if (row?.disabled) return null;
      const expiresAt = row?.expiresAt?.getTime() ?? null;
      if (expiresAt !== null && expiresAt > now()) return null;
      const full = row ? null : await noRoom(db);
      if (full !== null) return unchecked(full);
      let result: Fetched | { kind: "client"; document: ClientDocument; ttlS: number } = await fetched(
        clientId,
        row?.lastUsedAt ? "used" : "new",
      );
      let refusal = unchecked;
      if (result.kind === "document") {
        const parsed = parseClientDocument(
          clientId,
          result.body,
          own.map((u) => u.origin),
        );
        // Of anything else an address answers, the page tells nothing.
        if (!parsed.ok && parsed.meant) refusal = unsuitable;
        result = parsed.ok
          ? { kind: "client", document: parsed.document, ttlS: result.ttlS }
          : { kind: "refused", reason: parsed.reason };
      }
      if (result.kind === "temporary" && expiresAt !== null && expiresAt + STALE_MS > now()) return null;
      if (result.kind !== "client") {
        // A refusal by the address itself ends the day of grace: what was known
        // of the client is not used again until its document is good.
        if (result.kind === "refused" && row) {
          await db
            .update(oauthClient)
            .set({ metadataExpiresAt: new Date(0) })
            .where(eq(oauthClient.clientId, clientId));
        }
        return refusal(`metadata client: ${result.reason}: ${clientId}`);
      }
      // The plugin seeds the API resource the client is linked to on first use.
      await deps.ensureResource();
      const expires = new Date(now() + result.ttlS * 1000);
      const unstored = await store(db, idp(), config.apiResource, clientId, result, expires);
      return unstored === null ? null : unchecked(unstored);
    },
  };
}

const count = async (db: Db | Tx, recent: boolean) => {
  const [counted] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(oauthClient)
    .where(
      and(
        eq(oauthClient.kind, "metadata"),
        recent ? gte(oauthClient.createdAt, sql`now() - interval '1 hour'`) : undefined,
      ),
    );
  return counted?.n ?? 0;
};
const HOUR_SPENT = "metadata client: too many new ones this hour";

// Why no new client could be made now, before anything is fetched for one. The
// live cap is judged when it is written, since pruning may make room.
const noRoom = async (db: Db): Promise<string | null> =>
  (await count(db, true)) >= METADATA_NEW_PER_HOUR ? HOUR_SPENT : null;

// Writes what the document says. Grants survive a change: the program is the
// same one, known by the same address, and its person sees the new one at the
// next sign-in. So a change of the document leaves updated_at alone, which a
// grant being issued meanwhile is confirmed against (src/idp/issuance.ts); only
// a change of what the client may ask for moves it.
async function store(
  db: Db,
  idp: IdpConfig,
  apiResource: string,
  clientId: string,
  fetched: { document: ClientDocument },
  metadataExpiresAt: Date,
): Promise<string | null> {
  return db.transaction(
    async (tx) => {
      await lockForTenant(tx, METADATA_LOCK);
      const name = fetched.document.name;
      const document = {
        ...fetched.document,
        name: name !== null && (await impersonates(tx, name, idp.instanceName)) ? null : name,
      };
      const spec = specOf(document, idp.cimd?.scopes ?? null);
      const [row] = await tx
        .select()
        .from(oauthClient)
        .where(eq(oauthClient.clientId, clientId))
        .for("update");
      if (row) {
        const want = specColumns(spec);
        await tx
          .update(oauthClient)
          .set({
            metadataExpiresAt,
            ...want,
            ...(sameList(row.scopes, want.scopes) ? {} : { updatedAt: new Date() }),
          })
          .where(eq(oauthClient.clientId, clientId));
        // After a change of API_RESOURCE, or of the tenant's address.
        await tx
          .insert(oauthClientResource)
          .values({ clientId, resourceId: apiResource, createdAt: new Date() })
          .onConflictDoNothing();
        return null;
      }
      await prune(tx, "7 days");
      if ((await count(tx, true)) >= METADATA_NEW_PER_HOUR) return HOUR_SPENT;
      if ((await count(tx, false)) >= METADATA_LIVE_MAX) {
        await prune(tx, "24 hours");
        if ((await count(tx, false)) >= METADATA_LIVE_MAX) {
          return `metadata client: ${METADATA_LIVE_MAX} exist; remove some (olliefms idp client remove)`;
        }
      }
      await registerClient(tx, apiResource, spec, { clientId, metadataExpiresAt });
      return null;
    },
    { isolationLevel: "read committed" },
  );
}

// Up to PRUNE_BATCH that are no use to anyone, by the rule of
// pruneDynamicClients. One an administrator disabled stays: its row is what
// keeps it out.
async function prune(tx: Tx, unusedAfter: "7 days" | "24 hours"): Promise<void> {
  const stale = or(
    and(isNull(oauthClient.lastUsedAt), lt(oauthClient.createdAt, sql`now() - ${unusedAfter}::interval`)),
    lt(oauthClient.lastUsedAt, sql`now() - interval '90 days'`),
  );
  await tx.execute(sql`
    delete from ${oauthClient} where ${oauthClient.id} in (
      select ${oauthClient.id} from ${oauthClient}
      where ${oauthClient.kind} = 'metadata' and coalesce(${oauthClient.disabled}, false) = false and ${stale}
      order by ${oauthClient.createdAt}
      limit ${PRUNE_BATCH}
      for update skip locked
    )`);
}

// When a tenant is made ready (src/idp/index.ts): every metadata client may ask
// for what IDP_CIMD_SCOPES says now, so narrowing it reaches those already
// connected at their next refresh. One admin_audit row when any changed.
export async function syncMetadataScopes(db: Db, config: Config): Promise<number> {
  const cimd = config.idp?.cimd;
  if (!cimd) return 0;
  const scopes = cimd.scopes === null ? null : [...new Set([...OIDC_SCOPES, ...cimd.scopes])];
  return db.transaction(
    async (tx) => {
      await lockForTenant(tx, METADATA_LOCK);
      const wanted = scopes === null ? sql`null::text[]` : sql`${sql.param(scopes)}::text[]`;
      const changed = await tx.execute(sql`
        update ${oauthClient} set scopes = ${wanted}, updated_at = now()
        where ${oauthClient.kind} = 'metadata' and ${oauthClient.scopes} is distinct from ${wanted}`);
      const count = changed.rowCount ?? 0;
      if (count > 0) {
        await tx.insert(adminAudit).values({
          command: "idp cimd scopes",
          target: null,
          osUser: "(server)",
          result: "ok",
          detail: { clients: count },
        });
      }
      return count;
    },
    { isolationLevel: "read committed" },
  );
}
