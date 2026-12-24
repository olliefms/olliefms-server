import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { UNSAFE_NAME } from "../../cli/args.js";
import type { AuditDraft } from "../../cli/audit.js";
import {
  assertCanRegisterFirstParty,
  classifyRoute,
  demoNow,
  type PrincipalEnv,
  requireScope,
  requireTenantId,
  SCOPE,
} from "../../core/auth/public.js";
import { payloadTooLargeResponse } from "../../http/problemResponses.js";
import { notFound, Problem } from "../../http/problems.js";
import { ProviderProblem, type Providers, typedIssuer } from "../companySignIn/oidc.js";
import {
  type CompanySignIn,
  counts,
  getCompanySignIn,
  NAME_MAX,
  putCompanySignIn,
  RECHECK_DAYS,
  removeCompanySignIn,
} from "../companySignIn/store.js";
import type { IdpDeps } from "../deps.js";
import { COMPANY_RETURN_PAGE } from "../oauthRoutes.js";
import { lockOwners } from "../ownerProtection.js";
import { adminCaller, adminChange, judgedRead, problemResponse } from "./common.js";

// A company's own sign-in server over HTTP (docs/design/company-sign-in.md),
// built-in mode only. Whoever sets it decides who is let in as whom, for every
// account but an administrator's, so a change needs system:admin and every
// scope a person's account can have, as registering a first-party client does.
// The client secret goes in and never comes out.

const PATH = "/v1/idp/company-sign-in";

const Settings = z
  .object({
    name: z.string(),
    issuer: z.string().openapi({ description: "As the provider itself writes it" }),
    clientId: z.string(),
    hasSecret: z.boolean(),
    enabled: z.boolean(),
    required: z.boolean(),
    matchEmail: z.boolean(),
    recheckDays: z.number().int(),
    appsScope: z.string().nullable().openapi({
      description: "The scope that makes the provider list a person's apps (me.apps); null: not asked for",
    }),
    provenAt: z.string().datetime().nullable().openapi({
      description:
        "When somebody first got in through this issuer and client; null for not yet. required needs it",
    }),
    updatedAt: z.string().datetime(),
  })
  .openapi("CompanySignIn");

const State = z
  .object({
    settings: Settings.nullable().openapi({ description: "Null: the company has none" }),
    redirectUri: z.string().openapi({
      description: "The redirect address to register at the provider, exactly",
    }),
    canStoreSecret: z.boolean().openapi({
      description: "False while the server has no MODULES_SECRET_KEY: only a public client can be used",
    }),
    connected: z.number().int().openapi({ description: "Accounts connected to somebody at the provider" }),
    withoutOwnSignIn: z.number().int().openapi({
      description: "Accounts, not disabled, with neither a password nor a passkey here",
    }),
  })
  .openapi("CompanySignInState");

const PutBody = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .max(NAME_MAX)
      .refine((v) => !UNSAFE_NAME.test(v), "must be printable, with no bidirectional controls")
      .openapi({ description: 'What the button says after "Sign in with"' }),
    issuer: z.string().min(1).max(500).openapi({
      description: "The provider's https address (its issuer), or the address of its discovery document",
    }),
    clientId: z
      .string()
      .trim()
      .min(1)
      .max(255)
      .regex(/^[\x21-\x7e]+$/, "must be printable, with no space"),
    clientSecret: z.string().min(1).max(1000).nullable().optional().openapi({
      description:
        "Absent: the stored one stays, for the same issuer and client id. Null: a public client, with none",
    }),
    enabled: z.boolean(),
    required: z
      .boolean()
      .default(false)
      .openapi({
        description:
          "Everyone but administrators signs in at the provider, and is signed out recheckDays after they " +
          "last did. Needs provenAt and an administrator with a password or passkey here",
      }),
    matchEmail: z
      .boolean()
      .default(true)
      .openapi({
        description:
          "Connect a person the first time by an email address the provider says it verified, when exactly one " +
          "account has it. Never an administrator's account. Otherwise they sign in here once",
      }),
    recheckDays: z.number().int().min(RECHECK_DAYS.min).max(RECHECK_DAYS.max).default(RECHECK_DAYS.default),
    appsScope: z
      .string()
      // One scope as RFC 6749 section 3.3 writes it.
      .regex(/^[\x21\x23-\x5b\x5d-\x7e]{1,100}$/, "must be one scope, up to 100 characters")
      .nullable()
      .optional()
      .openapi({
        description:
          "One scope more to ask the provider for, such as apps, so that it lists the person's apps in an apps " +
          "claim (me.apps). Allow it for the client there first. Absent: the stored one stays, for the same issuer and client id. Null: none, and " +
          "the lists kept are deleted",
      }),
  })
  .strict();

const admin = { kind: "scoped", scopes: [SCOPE.systemAdmin] } as const;
const state = {
  description: "The settings, never the secret",
  content: { "application/json": { schema: State } },
};
const forbiddenResponse = problemResponse(
  "insufficient_scope naming system:admin or a scope the caller lacks, or a device credential (forbidden)",
);

const getRoute = classifyRoute(
  createRoute({
    method: "get",
    path: PATH,
    tags: ["idp"],
    operationId: "idp.companySignIn.get",
    summary: "Read the company's own sign-in server",
    middleware: [requireScope(SCOPE.systemAdmin)],
    responses: { 200: state, 403: forbiddenResponse },
  }),
  admin,
);

const putRoute = classifyRoute(
  createRoute({
    method: "put",
    path: PATH,
    tags: ["idp"],
    operationId: "idp.companySignIn.set",
    summary: "Let people sign in at the company's own OpenID Connect provider",
    description:
      "Replaces every setting; an absent one takes its default, but an absent clientSecret or appsScope " +
      "keeps the stored one. The provider is asked for its discovery document when the issuer is new or enabled is turned on. " +
      "Another issuer or client id disconnects everybody, as the provider's ids for people mean nothing to " +
      "another. Accounts are never made: somebody nobody knows is asked to sign in here once. The caller " +
      "needs system:admin and every scope a person's account can have. Accepts Idempotency-Key.",
    middleware: [requireScope(SCOPE.systemAdmin)],
    request: { body: { content: { "application/json": { schema: PutBody } }, required: true } },
    responses: {
      200: state,
      403: forbiddenResponse,
      409: problemResponse(
        "secret-key-missing (the server has no MODULES_SECRET_KEY), company-sign-in-unproven (required " +
          "before anybody got in through it), administrator-needs-own-sign-in, demo-company, or " +
          "idempotency-in-progress",
      ),
      413: payloadTooLargeResponse("1 MiB"),
      422: problemResponse(
        "provider-unusable (detail says why), company-sign-in-off (required but not enabled), " +
          "client-secret-needed (another issuer or client id), or idempotency-mismatch",
      ),
    },
  }),
  admin,
);

const deleteRoute = classifyRoute(
  createRoute({
    method: "delete",
    path: PATH,
    tags: ["idp"],
    operationId: "idp.companySignIn.remove",
    summary: "Remove the company's own sign-in server, and who is connected to it",
    description:
      "Accounts stay, and so do their sign-ins. Whoever has no password or passkey needs a link to set one " +
      "(idp.users.issueLink). Accepts Idempotency-Key.",
    middleware: [requireScope(SCOPE.systemAdmin)],
    responses: {
      200: state,
      403: forbiddenResponse,
      404: problemResponse("The company has none (not-found)"),
      409: problemResponse("idempotency-in-progress"),
    },
  }),
  admin,
);

const unusable = (why: string) =>
  new Problem(422, "provider-unusable", "Unprocessable Content", `The sign-in server can't be used: ${why}`);

export function mountCompanySignIn(app: OpenAPIHono<PrincipalEnv>, deps: IdpDeps, providers: Providers) {
  const { config } = deps;
  const what = "the company's sign-in server";

  const view = async (store: Parameters<typeof counts>[0], row: CompanySignIn | null) => ({
    settings: row && {
      name: row.name,
      issuer: row.issuer,
      clientId: row.clientId,
      hasSecret: row.clientSecretSealed !== null,
      enabled: row.enabled,
      required: row.required,
      matchEmail: row.matchEmail,
      recheckDays: row.recheckDays,
      appsScope: row.appsScope,
      provenAt: row.provenAt?.toISOString() ?? null,
      updatedAt: row.updatedAt.toISOString(),
    },
    redirectUri: `${origin()}${COMPANY_RETURN_PAGE}`,
    canStoreSecret: config.modules.secretKey !== null,
    ...(await counts(store)),
  });
  // Read per request: it follows the tenant's address (src/tenancy/urls.ts).
  const origin = () => new URL(config.idp?.issuer ?? config.publicBaseUrl).origin;

  const respond = (c: Context<PrincipalEnv>, result: { status: number; body: unknown }) =>
    c.json(result.body as never, result.status as 200) as never;

  // The issuer to store, in the provider's own spelling. The provider is asked
  // only when it is new or being turned on, so a dead one can always be made
  // optional, or turned off.
  const settle = async (asked: string, enabling: boolean): Promise<string> => {
    const before = await getCompanySignIn(deps.db);
    const url = typedIssuer(asked);
    const slashless = (value: string) => value.replace(/\/$/, "");
    if (before && slashless(before.issuer) === slashless(url.href) && (before.enabled || !enabling)) {
      return before.issuer;
    }
    const own = [config.publicBaseUrl, config.idp?.issuer ?? config.publicBaseUrl].map(
      (u) => new URL(u).host,
    );
    if (own.includes(url.host)) throw new ProviderProblem("it is this server itself");
    return (await providers.check(asked)).issuer;
  };

  app.openapi(getRoute, async (c) => {
    await judgedRead(deps, adminCaller(c, what), SCOPE.systemAdmin);
    return respond(c, { status: 200, body: await view(deps.db, await getCompanySignIn(deps.db)) });
  });

  app.openapi(putRoute, async (c) => {
    const p = adminCaller(c, what);
    const body = c.req.valid("json");
    // Judged before the provider is asked anything, and again with the change.
    assertCanRegisterFirstParty(await judgedRead(deps, p, SCOPE.systemAdmin), null, config.scopePrefix);
    const demo = (await demoNow(deps.db)) === "visitor";
    let issuer: string | null = null;
    let refusal: Problem | null = null;
    if (demo) {
      refusal = new Problem(409, "demo-company", "Conflict", "A demo has no sign-in server of its own");
    } else {
      try {
        issuer = await settle(body.issuer, body.enabled);
      } catch (err) {
        if (!(err instanceof ProviderProblem)) throw err;
        refusal = unusable(err.message);
      }
    }
    const draft: AuditDraft = {
      target: null,
      detail: {
        issuer: issuer ?? undefined,
        clientId: body.clientId,
        enabled: body.enabled,
        required: body.required,
        matchEmail: body.matchEmail,
        recheckDays: body.recheckDays,
        appsScope: body.appsScope,
      },
    };
    const result = await adminChange(
      deps,
      c,
      p,
      { command: "company sign-in set", draft, path: PATH, idempotent: true, scope: SCOPE.systemAdmin },
      async (tx, current) => {
        assertCanRegisterFirstParty(current, null, config.scopePrefix);
        if (refusal || issuer === null) throw refusal ?? unusable("no issuer");
        // Whether an administrator keeps a way in is judged here.
        await lockOwners(tx);
        const row = await putCompanySignIn(
          tx,
          { key: config.modules.secretKey, tenantId: requireTenantId(), localSignIn: config.authLocalSignIn },
          { ...body, issuer, clientSecret: body.clientSecret, appsScope: body.appsScope },
          draft,
        );
        return { status: 200, body: await view(tx, row) };
      },
    );
    return respond(c, result);
  });

  app.openapi(deleteRoute, async (c) => {
    const p = adminCaller(c, what);
    const draft: AuditDraft = { target: null, detail: {} };
    const result = await adminChange(
      deps,
      c,
      p,
      { command: "company sign-in remove", draft, path: PATH, idempotent: true, scope: SCOPE.systemAdmin },
      async (tx) => {
        if (!(await removeCompanySignIn(tx, draft))) throw notFound("The company has no sign-in server");
        return { status: 200, body: await view(tx, null) };
      },
    );
    return respond(c, result);
  });
}
