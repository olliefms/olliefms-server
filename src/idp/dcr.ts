import type { OpenAPIHono } from "@hono/zod-openapi";
import { and, eq, gte, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { UNSAFE_NAME } from "../cli/args.js";
import type { Config } from "../config.js";
import { declareRoute, demoNow, type PrincipalEnv, publicBrand } from "../core/auth/public.js";
import type { Db, Tx } from "../db/client.js";
import { lockForTenant } from "../db/locks.js";
import { adminAudit } from "../db/schema/adminAudit.js";
import { oauthClient } from "../db/schema/idp.js";
import { type ClientSpec, ClientSpecProblem, checkRedirectUri, registerClient } from "./clients.js";
import { isOidcScope, OIDC_SCOPES } from "./grant.js";

// Dynamic client registration (RFC 7591), with IDP_DCR=on: our own route, not
// the plugin's, so every client row is written by one writer
// (src/idp/clients.ts). Registration is always anonymous: no cookie, no
// initial access token, no management (RFC 7592). What registers is a public
// code-flow client (PKCE, no secret) that may ask only for the OpenID Connect
// scopes and IDP_DCR_SCOPES, is never first-party, and is shown on the consent
// page as unverified (src/idp/pages.ts).
//
// Bounded, without a job runner or the general limiter:
// - a per-network bucket, 5 an hour with a burst of 2, applied before the body
//   is read (src/core/http/limiter.ts, wired by src/app.ts; callers with no
//   usable client network share one bucket);
// - in one read-committed transaction under DCR_LOCK: up to 50 stale dynamic
//   clients pruned, then at most 30 registrations in the last hour (429) and
//   at most 1000 live dynamic clients (503), counted in the database, so they
//   hold across instances and restarts;
// - a body of at most 16 KiB, of allow-listed fields only.
// Accepted risks, since registration is an opt-in convenience and an admin
// can still register clients: a few networks can keep the hourly budget spent
// for as long as they keep at it, denying registration to everyone else; an
// anonymous registrant can hold the live cap near full with never-used
// clients, which at the cap are pruned after a day (not 7), so registration
// stays possible but its budget is theirs; and a signed-in user can fill the
// live cap with clients that stay because they are used (by consenting to
// their own clients), which blocks registration until an admin removes them.
//
// No admin_audit row: the oauth_client row (kind, created_at) is the record.

export const REGISTER_PATH = "/idp/oauth2/register";
export const DCR_BODY_MAX = 16 * 1024;
export const DCR_GLOBAL_PER_HOUR = 30;
export const DCR_LIVE_MAX = 1000;
export const DCR_PRUNE_BATCH = 50;
// Held for a registration's transaction, so concurrent ones count in turn.
export const DCR_LOCK = 0x6f6c6c6464;

const MAX_URIS = 10;
const NAME_MAX = 100;

export type Registration = {
  name: string | null;
  redirectUris: string[];
  postLogoutRedirectUris: string[];
  // The API scopes it may ask for (prefixed). OpenID Connect scopes are added
  // by the writer.
  scopes: string[];
};

// One answer for every refused name, so it never tells whether a client of
// that name exists.
const NAME_REFUSED = "client_name is not acceptable";

// Invisible or format characters, dropped from a name's skeleton: every
// format character and default-ignorable code point, and the blank braille
// pattern.
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/u;
// What a name itself may hold of them: ZWNJ, ZWJ and the variation selectors,
// which Persian words and emoji need (the skeleton drops them for comparing).
// Everything else invisible (soft hyphen, Hangul fillers, the invisible
// operators, tag characters, U+034F, U+2800) is refused.
const NAME_INVISIBLE_OK = /^(?:\u200C|\u200D|[\uFE00-\uFE0F]|[\u{E0100}-\u{E01EF}])$/u;
export const refusedInvisible = (name: string) =>
  [...name].some((ch) => INVISIBLE.test(ch) && !NAME_INVISIBLE_OK.test(ch));

// Latin look-alikes, lower case: Cyrillic, Greek, Armenian, small capitals,
// the dotless i, and digits read as letters (1 and the l it folds to, 0).
const LOOK_ALIKES: Record<string, string> = {
  "0": "o",
  "1": "l",
  ı: "i",
  օ: "o",
  ս: "u",
  հ: "h",
  ո: "n",
  զ: "q",
  ց: "g",
  ք: "p",
  ա: "w",
  ᴀ: "a",
  ʙ: "b",
  ᴄ: "c",
  ᴅ: "d",
  ᴇ: "e",
  ɢ: "g",
  ʜ: "h",
  ɪ: "i",
  ᴊ: "j",
  ᴋ: "k",
  ʟ: "l",
  ᴍ: "m",
  ɴ: "n",
  ᴏ: "o",
  ᴘ: "p",
  ʀ: "r",
  ꜱ: "s",
  ᴛ: "t",
  ᴜ: "u",
  ᴠ: "v",
  ᴡ: "w",
  ʏ: "y",
  ᴢ: "z",
  а: "a",
  в: "b",
  е: "e",
  ё: "e",
  к: "k",
  м: "m",
  н: "h",
  о: "o",
  р: "p",
  с: "c",
  т: "t",
  у: "y",
  х: "x",
  і: "i",
  ї: "i",
  ј: "j",
  ѕ: "s",
  ԁ: "d",
  ԛ: "q",
  ԝ: "w",
  һ: "h",
  ӏ: "l",
  α: "a",
  β: "b",
  ε: "e",
  η: "n",
  ι: "i",
  κ: "k",
  μ: "u",
  ν: "v",
  ο: "o",
  ρ: "p",
  τ: "t",
  υ: "u",
  χ: "x",
  ϲ: "c",
  ϳ: "j",
};

// What a name reads as: compatibility forms folded (fullwidth), combining
// marks dropped (a low line, an accent), lower case, i and l as one letter, look-alikes replaced, invisible characters dropped, runs of
// white space as one space.
export function nameSkeleton(name: string): string {
  return (
    [...name.normalize("NFKD").replace(/\p{M}/gu, "").replace(/I/g, "l").toLowerCase().normalize("NFKC")]
      .filter((ch) => !INVISIBLE.test(ch))
      .map((ch) => LOOK_ALIKES[ch] ?? ch)
      // An i and an l (and a capital I) read alike: one letter for all of them.
      .map((ch) => (ch === "i" ? "l" : ch))
      .join("")
      .replace(/\s+/gu, " ")
      .trim()
  );
}

type Refusal = { ok: false; error: "invalid_client_metadata" | "invalid_redirect_uri"; description: string };

const bad = (description: string): Refusal => ({ ok: false, error: "invalid_client_metadata", description });
const badRedirect = (description: string): Refusal => ({
  ok: false,
  error: "invalid_redirect_uri",
  description,
});

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((v) => typeof v === "string");

// The host a redirect URI sends a code to, for comparing a client's URIs:
// host and port, as the consent page shows it; the loopback names, any port,
// as one (a native client's port changes from run to run). Paths may differ.
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
export function redirectHost(uri: string): string {
  const url = new URL(uri);
  return LOOPBACK_HOSTS.has(url.hostname.toLowerCase()) ? "(loopback)" : url.host.toLowerCase();
}

// Whether every URI is on one host. A consent is remembered per client, user
// and scopes, not per address, so a client with two hosts could have a code
// sent silently to a host its user never saw on the consent page.
export const oneHost = (uris: readonly string[]): boolean => new Set(uris.map(redirectHost)).size <= 1;

function checkUris(value: unknown): string | null {
  if (!isStringArray(value)) return "must be a list of URIs";
  if (value.length > MAX_URIS) return `at most ${MAX_URIS}`;
  for (const uri of value) {
    try {
      checkRedirectUri(uri);
    } catch (err) {
      if (err instanceof ClientSpecProblem) return err.message;
      throw err;
    }
  }
  return null;
}

// The metadata, judged. allowed: every scope such a client may ask for (the
// OpenID Connect scopes and IDP_DCR_SCOPES). Any field not read here is
// ignored and never stored or echoed (RFC 7591 §2): jwks, jwks_uri, logo_uri,
// client_uri, contacts, tos_uri, policy_uri, software_*, backchannel_*,
// subject_type, require_pkce, skip_consent, client_secret and the rest.
export function parseRegistration(
  body: unknown,
  allowed: readonly string[],
): { ok: true; registration: Registration } | Refusal {
  if (body === null || typeof body !== "object" || Array.isArray(body))
    return bad("the body must be a JSON object");
  const m = body as Record<string, unknown>;

  if (m.redirect_uris === undefined) return badRedirect("redirect_uris is required");
  if (!isStringArray(m.redirect_uris) || m.redirect_uris.length === 0) {
    return badRedirect("redirect_uris must list at least one URI");
  }
  const redirectProblem = checkUris(m.redirect_uris);
  if (redirectProblem) return badRedirect(`redirect_uris: ${redirectProblem}`);
  if (!oneHost(m.redirect_uris)) return badRedirect("redirect_uris must all be on one host");
  let postLogout: string[] = [];
  if (m.post_logout_redirect_uris !== undefined) {
    const problem = checkUris(m.post_logout_redirect_uris);
    if (problem) return bad(`post_logout_redirect_uris: ${problem}`);
    postLogout = m.post_logout_redirect_uris as string[];
    if (!oneHost([...m.redirect_uris, ...postLogout])) {
      return badRedirect("post_logout_redirect_uris must be on the host of redirect_uris");
    }
  }

  let name: string | null = null;
  if (m.client_name !== undefined) {
    if (typeof m.client_name !== "string") return bad("client_name must be a string");
    const trimmed = m.client_name.trim();
    if (!trimmed || trimmed.length > NAME_MAX || UNSAFE_NAME.test(trimmed) || refusedInvisible(trimmed)) {
      return bad(NAME_REFUSED);
    }
    name = trimmed;
  }

  if (m.token_endpoint_auth_method !== undefined && m.token_endpoint_auth_method !== "none") {
    // Never a silent downgrade to a public client.
    return bad("only public clients may register: token_endpoint_auth_method must be none");
  }
  if (m.grant_types !== undefined) {
    const grants = m.grant_types;
    if (
      !isStringArray(grants) ||
      !grants.includes("authorization_code") ||
      grants.some((g) => g !== "authorization_code" && g !== "refresh_token")
    ) {
      return bad("grant_types may be authorization_code and refresh_token only");
    }
  }
  if (m.response_types !== undefined) {
    const types = m.response_types;
    if (!isStringArray(types) || types.length !== 1 || types[0] !== "code") {
      return bad("response_types must be code");
    }
  }
  if (m.application_type !== undefined && m.application_type !== "web" && m.application_type !== "native") {
    return bad("application_type must be web or native");
  }

  const permitted = new Set(allowed);
  let scopes = allowed.filter((s) => !isOidcScope(s));
  if (m.scope !== undefined) {
    if (typeof m.scope !== "string") return bad("scope must be a string");
    const asked = new Set(m.scope.split(" ").filter(Boolean));
    scopes = [...asked].filter((s) => permitted.has(s) && !isOidcScope(s));
  }
  if (!scopes.length) return bad("no scope this server offers such a client was asked for");

  return {
    ok: true,
    registration: {
      name,
      redirectUris: [...new Set(m.redirect_uris)],
      postLogoutRedirectUris: [...new Set(postLogout)],
      scopes,
    },
  };
}

const noStore = { "content-type": "application/json", "cache-control": "no-store", pragma: "no-cache" };

const answer = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { ...noStore, ...headers } });

const refusal = (r: Refusal) => answer(400, { error: r.error, error_description: r.description });

const unavailable = (status: 429 | 503, retryAfter?: number) =>
  answer(
    status,
    { error: "temporarily_unavailable" },
    retryAfter ? { "retry-after": String(retryAfter) } : {},
  );

// Every scope a self-registered client may ask for.
export const dcrAllowed = (dcrScopes: readonly string[]): string[] => [...OIDC_SCOPES, ...dcrScopes];

type Outcome =
  | { kind: "made"; clientId: string; createdAt: Date; spec: ReturnType<typeof specOf> }
  | { kind: "impersonation" }
  | { kind: "hourly" }
  | { kind: "full" };

const specOf = (r: Registration): ClientSpec & { kind: "dynamic" } => ({
  kind: "dynamic",
  name: r.name ?? "",
  redirectUris: r.redirectUris,
  postLogoutRedirectUris: r.postLogoutRedirectUris,
  authMethod: "none",
  scopes: r.scopes,
  firstParty: false,
});

// Whether a name reads as this server: the same skeleton, or, for an instance
// name of at least CONTAINS_MIN characters, one containing it ("olliefms
// login"). A shorter instance name ("App", "Fleet") would match ordinary names
// as a substring, so only the whole name counts then.
const CONTAINS_MIN = 5;
export function readsAsInstance(name: string, instance: string): boolean {
  const mine = nameSkeleton(name);
  const theirs = nameSkeleton(instance);
  return theirs.length >= CONTAINS_MIN ? mine.includes(theirs) : mine === theirs;
}

// A name that reads as this server, as the company it is for, or as one of the operator's own clients
// (any kind an admin made), compared by skeleton. The operator's clients are
// few, so they are read and compared here.
export async function impersonates(db: Db | Tx, name: string, instance: string) {
  if (readsAsInstance(name, instance)) return true;
  const company = await publicBrand(db);
  if (company && readsAsInstance(name, company.name)) return true;
  const mine = nameSkeleton(name);
  const names = await db
    .select({ name: oauthClient.name })
    .from(oauthClient)
    .where(notInArray(oauthClient.kind, ["dynamic", "metadata"]));
  return names.some((row) => row.name !== null && nameSkeleton(row.name) === mine);
}

export function mountRegistration(
  app: OpenAPIHono<PrincipalEnv>,
  deps: { db: Db; config: Config; ensureResource: () => Promise<unknown> },
) {
  const { db, config } = deps;
  const idp = config.idp;
  if (!idp?.dcr) return;
  const allowed = dcrAllowed(idp.dcr.scopes);
  declareRoute("POST", REGISTER_PATH, { kind: "public" });

  app.post(
    REGISTER_PATH,
    bodyLimit({
      maxSize: DCR_BODY_MAX,
      onError: () => refusal(bad(`the body exceeds ${DCR_BODY_MAX / 1024} KiB`)),
    }),
    async (c: Context) => {
      if ((await demoNow(db)) === "visitor") return refusal(bad("programs can't be registered in a demo"));
      // The Cookie and Authorization headers are never read: registration is anonymous.
      const type = (c.req.header("content-type") ?? "").toLowerCase();
      if (!/^application\/json\s*(;|$)/.test(type)) return refusal(bad("the body must be application/json"));
      let body: unknown;
      try {
        body = JSON.parse(await c.req.text());
      } catch {
        return refusal(bad("the body is not JSON"));
      }
      const parsed = parseRegistration(body, allowed);
      if (!parsed.ok) return refusal(parsed);
      const spec = specOf(parsed.registration);
      // The plugin seeds the API resource the client is linked to on first use.
      await deps.ensureResource();
      const outcome = await db.transaction(
        async (tx): Promise<Outcome> => {
          await lockForTenant(tx, DCR_LOCK);
          if (
            parsed.registration.name &&
            (await impersonates(tx, parsed.registration.name, idp.instanceName))
          ) {
            return { kind: "impersonation" };
          }
          await pruneDynamicClients(tx);
          const [hour] = await tx
            .select({ n: sql<number>`count(*)::int` })
            .from(oauthClient)
            .where(
              and(
                eq(oauthClient.kind, "dynamic"),
                gte(oauthClient.createdAt, sql`now() - interval '1 hour'`),
              ),
            );
          if ((hour?.n ?? 0) >= DCR_GLOBAL_PER_HOUR) return { kind: "hourly" };
          const [live] = await tx
            .select({ n: sql<number>`count(*)::int` })
            .from(oauthClient)
            .where(eq(oauthClient.kind, "dynamic"));
          if ((live?.n ?? 0) >= DCR_LIVE_MAX) {
            // Full: never-used clients over a day old go first (an anonymous
            // registrant fills the cap with those: 30 an hour for 7 days is
            // over 1000), then count again.
            const freed = await pruneDynamicClients(tx, "24 hours");
            if ((live?.n ?? 0) - freed >= DCR_LIVE_MAX) return { kind: "full" };
          }
          const made = await registerClient(tx, config.apiResource, { ...spec, name: spec.name || "" });
          const [stored] = await tx
            .select({ createdAt: oauthClient.createdAt })
            .from(oauthClient)
            .where(eq(oauthClient.clientId, made.clientId));
          return { kind: "made", clientId: made.clientId, createdAt: stored?.createdAt ?? new Date(), spec };
        },
        { isolationLevel: "read committed" },
      );
      if (outcome.kind === "impersonation") {
        return refusal(bad(NAME_REFUSED));
      }
      if (outcome.kind === "hourly") return unavailable(429, 3600);
      if (outcome.kind === "full") {
        console.warn(
          `idp: dynamic client registration refused: ${DCR_LIVE_MAX} dynamic clients exist; remove some ` +
            "(olliefms idp client remove) or wait for unused ones to be pruned",
        );
        return unavailable(503, 3600);
      }
      const [row] = await db.select().from(oauthClient).where(eq(oauthClient.clientId, outcome.clientId));
      if (!row) throw new Error("the registered client is missing");
      console.log(`idp: dynamic client ${outcome.clientId} registered`);
      return answer(201, {
        client_id: row.clientId,
        client_id_issued_at: Math.floor(outcome.createdAt.getTime() / 1000),
        ...(parsed.registration.name ? { client_name: parsed.registration.name } : {}),
        redirect_uris: row.redirectUris,
        post_logout_redirect_uris: row.postLogoutRedirectUris ?? [],
        grant_types: row.grantTypes ?? [],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
        application_type: row.applicationType,
        scope: (row.scopes ?? []).join(" "),
      });
    },
  );
}

// Up to DCR_PRUNE_BATCH dynamic clients that are no use to anyone: never used
// and 7 days old (not sooner: an app may register when it is installed and be
// first used days later), or unused for 90 days (their refresh tokens, which live 30
// days, are gone). One statement; refresh tokens, consents and resource links
// go with the client (foreign keys). A code a pruned client never spent stays
// in the verification table until it expires, and is refused meanwhile: its
// client is gone. Rows another transaction holds are skipped.
// At the live cap, unused is "never used and a day old".
export async function pruneDynamicClients(
  tx: Parameters<Parameters<Db["transaction"]>[0]>[0],
  unusedAfter: "7 days" | "24 hours" = "7 days",
): Promise<number> {
  const stale = or(
    and(isNull(oauthClient.lastUsedAt), lt(oauthClient.createdAt, sql`now() - ${unusedAfter}::interval`)),
    lt(oauthClient.lastUsedAt, sql`now() - interval '90 days'`),
  );
  const pruned = await tx.execute(sql`
    delete from ${oauthClient} where ${oauthClient.id} in (
      select ${oauthClient.id} from ${oauthClient}
      where ${oauthClient.kind} = 'dynamic' and ${stale}
      order by ${oauthClient.createdAt}
      limit ${DCR_PRUNE_BATCH}
      for update skip locked
    )`);
  return pruned.rowCount ?? 0;
}

// At boot with IDP_DCR=on: every dynamic client's scopes cut down to what such
// a client may ask for now, so narrowing IDP_DCR_SCOPES reaches clients that
// registered before (a refresh is narrowed to the client's scopes). One
// admin_audit row, `idp dcr narrow` (os_user "(server)"), when any changed.
// The number of clients changed.
export async function narrowDynamicClients(db: Db, config: Config): Promise<number> {
  const dcr = config.idp?.dcr;
  if (!dcr) return 0;
  const allowed = dcrAllowed(dcr.scopes);
  const allowedArray = sql`array[${sql.join(
    allowed.map((s) => sql`${s}`),
    sql`, `,
  )}]::text[]`;
  return db.transaction(
    async (tx) => {
      await lockForTenant(tx, DCR_LOCK);
      const changed = await tx.execute(sql`
        update ${oauthClient}
        set scopes = array(select s from unnest(${oauthClient.scopes}) with ordinality as u(s, i)
                           where s = any(${allowedArray}) order by i),
            updated_at = now()
        where ${oauthClient.kind} = 'dynamic' and not (${oauthClient.scopes} <@ ${allowedArray})`);
      const count = changed.rowCount ?? 0;
      if (count > 0) {
        await tx.insert(adminAudit).values({
          command: "idp dcr narrow",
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
