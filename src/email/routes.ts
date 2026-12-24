import { isIP } from "node:net";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { shownChrome } from "../chrome/store.js";
import { type AuditDraft, type AuditedCommand, apiActor, recordAudit, recordRefusal } from "../cli/audit.js";
import { isEmailAddress } from "../config.js";
import { assertStillHolds, currentAuthority } from "../core/auth/authority.js";
import { type PrincipalEnv, requireScope, type SignedIn, signInRequired } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import type { Tx } from "../db/client.js";
import { EMAIL_STATUSES } from "../db/schema/index.js";
import { problemResponse } from "../http/fields.js";
import { refuseIdempotencyKey } from "../http/idempotency.js";
import { decodeCursor, decodeIdCursor, encodeCursor, listParamsSchema } from "../http/pagination.js";
import { notFound, Problem } from "../http/problems.js";
import { classifyRoute } from "../policy/credentials.js";
import { CompanyTheme } from "../themes/routes.js";
import { shownTheme } from "../themes/store.js";
import {
  brandPalette,
  clearLogo,
  forgetShown,
  getBrand,
  LogoRefused,
  lockMainColor,
  logoBytes,
  logoPath,
  setBrandText,
  setLogo,
  shownBrand,
} from "./brand.js";
import { paletteOf, schemesFor } from "./palette.js";
import { BrandPalettes, menuColorField, paletteField } from "./paletteSchema.js";
import { BRAND_SHOWN_PATH } from "./paths.js";
import { renderEmail } from "./render.js";
import { emailAvailable, emailDomain } from "./send.js";
import {
  clearTenantSmtp,
  EmailKeyMissing,
  getTenantSmtp,
  presentTenantSmtp,
  putTenantSmtp,
  SmtpPasswordNeeded,
} from "./settings.js";
import {
  listMessages,
  listSuppressions,
  type MessageRow,
  queueEmail,
  removeSuppression,
  type SuppressionRow,
} from "./store.js";
import { resolveTenantSmtpHost, SmtpTargetError, TENANT_SMTP_PORTS } from "./transport.js";

// A tenant's email and brand over HTTP (decisions B2, B18, B19): its own SMTP
// server, its display name, Reply-To and logo, a test message, the send log
// and the suppression list. Every route needs system:admin, which a tenant's
// owner holds and which reaches only that tenant. Writes judge the caller's
// authority now and write an admin_audit row (os_user "(api)"), never an
// event. The logo itself is public, on the tenant's own host.

const SmtpOwn = z
  .object({
    host: z.string(),
    port: z.number().int(),
    tls: z.enum(["starttls", "implicit"]),
    user: z.string().nullable(),
    hasPassword: z.boolean().openapi({ description: "The password is never returned" }),
    fromAddress: z.string(),
    updatedAt: z.string().datetime(),
  })
  .openapi("TenantSmtp");

const EmailSettings = z
  .object({
    available: z.boolean().openapi({ description: "Whether this tenant can send email now" }),
    server: z.object({
      provider: z.enum(["off", "smtp", "log"]),
      fromAddress: z.string().nullable(),
    }),
    tenantSmtpAllowed: z.boolean().openapi({
      description: "Whether this server lets a tenant use its own SMTP server (EMAIL_TENANT_SMTP)",
    }),
    own: SmtpOwn.nullable().openapi({
      description: "The tenant's own SMTP server, or null: the server's default",
    }),
    sendsAs: z
      .object({ name: z.string(), address: z.string().nullable(), replyTo: z.string().nullable() })
      .openapi({ description: "The From name and address, and Reply-To, email goes out with" }),
  })
  .openapi("EmailSettings");

const SmtpPut = z
  .object({
    host: z.string().min(1).max(253),
    port: z
      .number()
      .int()
      .openapi({ description: `One of ${TENANT_SMTP_PORTS.join(", ")}` }),
    tls: z.enum(["starttls", "implicit"]).openapi({ description: "starttls (587) or implicit TLS (465)" }),
    user: z.string().min(1).max(254).nullable(),
    password: z
      .string()
      .min(1)
      .max(1000)
      .nullable()
      .optional()
      .openapi({
        description:
          "Left out: keep the stored one, for the same host and user only (else 409 " +
          "smtp-password-required). null: none.",
      }),
    fromAddress: z.string().max(254).openapi({ description: "The address the tenant's mail comes from" }),
  })
  .strict()
  .openapi("TenantSmtpPut");

const Message = z
  .object({
    id: z.string(),
    purpose: z.string(),
    to: z.string(),
    subject: z.string(),
    status: z.enum(EMAIL_STATUSES),
    attempts: z.number().int(),
    lastError: z.string().nullable(),
    messageId: z.string().openapi({ description: "The Message-ID header it was sent with" }),
    transport: z.enum(["server", "tenant"]).nullable(),
    related: z.object({ kind: z.string(), id: z.string() }).nullable(),
    createdAt: z.string().datetime(),
    sentAt: z.string().datetime().nullable(),
  })
  .openapi("EmailMessage");

const Suppression = z
  .object({
    address: z.string(),
    reason: z.enum(["rejected", "unsubscribed", "manual"]),
    detail: z.string().nullable(),
    createdAt: z.string().datetime(),
  })
  .openapi("EmailSuppression");

const BrandBody = z
  .object({
    name: z.string().openapi({ description: "The name shown: displayName, else the tenant's name" }),
    displayName: z.string().nullable(),
    replyTo: z.string().nullable(),
    mainColor: z
      .string()
      .nullable()
      .openapi({ description: "#rrggbb; null: each app's own color", example: "#1f5fbf" }),
    menuColor: menuColorField,
    palette: paletteField,
    logo: z
      .object({
        url: z.string().openapi({ description: "Public, on the tenant's host; changes when the logo does" }),
        mediaType: z.string(),
        width: z.number().int(),
        height: z.number().int(),
      })
      .nullable(),
  })
  .openapi("Brand");

const Hex = z.string().regex(/^#[0-9a-fA-F]{6}$/, "must be a color like #1f5fbf");

const BrandPatch = z
  .object({
    displayName: z.string().min(1).max(120).nullable().optional(),
    replyTo: z.string().max(254).nullable().optional(),
    mainColor: Hex.nullable()
      .optional()
      .openapi({
        description:
          "The company's main color: buttons, links and what is chosen, in every app, page and email. null clears " +
          "menuColor too",
      }),
    menuColor: Hex.nullable()
      .optional()
      .openapi({ description: "The menu's color; null: a deep shade of mainColor. Needs a mainColor" }),
  })
  .strict()
  .openapi("BrandPatch");

const admin = { kind: "scoped", scopes: [SCOPE.systemAdmin] } as const;
const mw = () => [requireScope(SCOPE.systemAdmin)];
const json = (schema: z.ZodTypeAny, description: string) => ({
  description,
  content: { "application/json": { schema } },
});
const body = (schema: z.ZodTypeAny) => ({
  body: { content: { "application/json": { schema } }, required: true },
});
const listOf = <T extends z.ZodTypeAny>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().nullable() });
const def = <R extends Parameters<typeof createRoute>[0]>(cfg: R) => classifyRoute(createRoute(cfg), admin);
const tags = ["email"];

const getEmail = def({
  method: "get",
  path: "/v1/system/email",
  tags,
  operationId: "email.settings",
  summary: "How this tenant sends email",
  middleware: mw(),
  responses: { 200: json(EmailSettings, "The settings") },
});
const putSmtp = def({
  method: "put",
  path: "/v1/system/email/smtp",
  tags,
  operationId: "email.smtpSet",
  summary: "Use the tenant's own SMTP server",
  description:
    "The host must resolve only to public addresses, and the port be 25, 465, 587 or 2525. The password is " +
    "stored encrypted and never returned. Audited.",
  middleware: mw(),
  request: body(SmtpPut),
  responses: {
    200: json(SmtpOwn, "Stored"),
    400: problemResponse("A host, port or address that is not allowed (validation)"),
    409: problemResponse(
      "This server does not let tenants use their own SMTP server (tenant-smtp-off), cannot store a password (secret-key-missing), or holds one for another host or user and none was given (smtp-password-required)",
    ),
  },
});
const deleteSmtp = def({
  method: "delete",
  path: "/v1/system/email/smtp",
  tags,
  operationId: "email.smtpUnset",
  summary: "Send through the server's default again",
  middleware: mw(),
  responses: { 204: { description: "Removed, or there was none" } },
});
const testRoute = def({
  method: "post",
  path: "/v1/system/email/test",
  tags,
  operationId: "email.test",
  summary: "Send a test message",
  description: "Queues one message to the address; its status shows in the log. Refuses Idempotency-Key.",
  middleware: [requireScope(SCOPE.systemAdmin), refuseIdempotencyKey("Each call sends a message.")] as const,
  request: body(
    z
      .object({ to: z.string().max(254) })
      .strict()
      .openapi("EmailTest"),
  ),
  responses: {
    202: json(Message, "Queued (or suppressed)"),
    400: problemResponse("Not an email address (validation)"),
    409: problemResponse("This tenant cannot send email (email-off)"),
  },
});
const messagesRoute = def({
  method: "get",
  path: "/v1/system/email/messages",
  tags,
  operationId: "email.messages",
  summary: "The email log",
  description: `Newest first. Kept EMAIL_LOG_RETENTION_DAYS. Bodies are never shown.`,
  middleware: mw(),
  request: { query: listParamsSchema.extend({ status: z.enum(EMAIL_STATUSES).optional() }) },
  responses: { 200: json(listOf(Message), "Newest first") },
});
const suppressionsRoute = def({
  method: "get",
  path: "/v1/system/email/suppressions",
  tags,
  operationId: "email.suppressions",
  summary: "Addresses this tenant sends nothing to",
  middleware: mw(),
  request: { query: listParamsSchema },
  responses: { 200: json(listOf(Suppression), "By address") },
});
const unsuppressRoute = def({
  method: "delete",
  path: "/v1/system/email/suppressions/{address}",
  tags,
  operationId: "email.unsuppress",
  summary: "Send to an address again",
  middleware: mw(),
  request: { params: z.object({ address: z.string() }) },
  responses: { 204: { description: "Removed" }, 404: problemResponse("Not on the list (not-found)") },
});
const getBrandRoute = def({
  method: "get",
  path: "/v1/system/brand",
  tags,
  operationId: "brand.get",
  summary: "The tenant's brand",
  middleware: mw(),
  responses: { 200: json(BrandBody, "The brand") },
});
const palettesRoute = def({
  method: "get",
  path: "/v1/system/brand/palettes",
  tags,
  operationId: "brand.palettes",
  summary: "Try colors out",
  description:
    "The palette these colors would give, and menu colors that go with the main one, each with its palette. " +
    "Changes nothing: PATCH /v1/system/brand sets the pair chosen.",
  middleware: mw(),
  request: { query: z.object({ mainColor: Hex, menuColor: Hex.optional() }) },
  responses: { 200: json(BrandPalettes, "The palettes") },
});
const patchBrand = def({
  method: "patch",
  path: "/v1/system/brand",
  tags,
  operationId: "brand.update",
  summary: "Change the display name, Reply-To or main color",
  description: "Changes only the fields named; null clears one. Audited.",
  middleware: mw(),
  request: body(BrandPatch),
  responses: {
    200: json(BrandBody, "The brand"),
    400: problemResponse("Not an email address or a color (validation)"),
  },
});
const putLogo = def({
  method: "put",
  path: "/v1/system/brand/logo",
  tags,
  operationId: "brand.logoSet",
  summary: "Set the logo",
  description:
    "The request body is the image itself: PNG, JPEG or WebP (no SVG), at most 512 KB and 1024 pixels each " +
    "way, its type read from its bytes. Audited.",
  middleware: mw(),
  request: {
    body: {
      content: {
        "image/png": { schema: z.any() },
        "image/jpeg": { schema: z.any() },
        "image/webp": { schema: z.any() },
      },
      required: true,
    },
  },
  responses: { 200: json(BrandBody, "The brand"), 400: problemResponse("Not a usable image (validation)") },
});
const deleteLogo = def({
  method: "delete",
  path: "/v1/system/brand/logo",
  tags,
  operationId: "brand.logoRemove",
  summary: "Remove the logo",
  middleware: mw(),
  responses: { 204: { description: "Removed, or there was none" } },
});

const LOGO_FILE = /^([0-9a-f]{64})\.(png|jpg|webp)$/;

const caller = (c: Context<PrincipalEnv>): SignedIn => {
  const p = c.get("principal");
  if (p.kind === "anonymous") throw signInRequired(c);
  return p;
};
const badInput = (detail: string) => new Problem(400, "validation", "Bad Request", detail);
const HOST_NAME =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i;

export function presentMessage(m: MessageRow) {
  return {
    id: m.id,
    purpose: m.purpose,
    to: m.toAddress,
    subject: m.subject,
    status: m.status,
    attempts: m.attempts,
    lastError: m.lastError,
    messageId: m.messageIdHeader,
    transport: m.transport,
    related: m.relatedKind && m.relatedId ? { kind: m.relatedKind, id: m.relatedId } : null,
    createdAt: m.createdAt.toISOString(),
    sentAt: m.sentAt?.toISOString() ?? null,
  };
}

const presentSuppression = (s: SuppressionRow) => ({
  address: s.address,
  reason: s.reason,
  detail: s.detail,
  createdAt: s.createdAt.toISOString(),
});

export function mountEmailRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const cfg = deps.config.email;

  const brandOut = async (db = deps.db) => {
    const b = await getBrand(db);
    return {
      name: b.name,
      displayName: b.displayName,
      replyTo: b.replyTo,
      mainColor: b.mainColor,
      menuColor: b.menuColor,
      palette: brandPalette(b),
      logo: b.logo
        ? { url: logoPath(b.logo), mediaType: b.logo.mediaType, width: b.logo.width, height: b.logo.height }
        : null,
    };
  };

  // One audited administrator write: authority now (system:admin still held),
  // the change and its admin_audit row in one transaction; a refusal recorded
  // on its own after the rollback.
  async function adminWrite<T>(
    c: Context<PrincipalEnv>,
    command: AuditedCommand,
    draft: AuditDraft,
    change: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    const p = caller(c);
    draft.detail.credentialKind = p.kind;
    const actor = apiActor(p);
    try {
      const done = await deps.db.transaction(
        async (tx) => {
          const current = await currentAuthority(tx, deps.builtin, p);
          assertStillHolds(current, SCOPE.systemAdmin, c.get("scopePrefix"));
          const out = await change(tx);
          await recordAudit(tx, command, draft, { result: "ok" }, actor);
          return out;
        },
        { isolationLevel: "read committed" },
      );
      forgetShown();
      return done;
    } catch (err) {
      if (err instanceof Problem) await recordRefusal(deps.db, command, draft, err.slug, actor);
      throw err;
    }
  }

  app.openapi(getEmail, async (c) => {
    caller(c);
    const own = cfg.tenantSmtp ? await getTenantSmtp(deps.db) : null;
    const brand = await getBrand(deps.db);
    return c.json(
      {
        available: await emailAvailable(deps.db, deps.config),
        server: { provider: cfg.provider, fromAddress: cfg.from },
        tenantSmtpAllowed: cfg.tenantSmtp,
        own: own ? presentTenantSmtp(own) : null,
        sendsAs: { name: brand.name, address: own?.fromAddress ?? cfg.from, replyTo: brand.replyTo },
      },
      200,
    );
  });

  app.openapi(putSmtp, async (c) => {
    const input = c.req.valid("json") as z.infer<typeof SmtpPut>;
    const host = input.host.toLowerCase();
    const draft: AuditDraft = {
      target: host,
      detail: {
        host,
        port: input.port,
        tls: input.tls,
        user: input.user,
        fromAddress: input.fromAddress,
        passwordChanged: input.password !== undefined,
      },
    };
    return c.json(
      await adminWrite(c, "email smtp set", draft, async (tx) => {
        if (!cfg.tenantSmtp)
          throw new Problem(
            409,
            "tenant-smtp-off",
            "Conflict",
            "This server sends only through its own relay (EMAIL_TENANT_SMTP=off)",
          );
        if (!HOST_NAME.test(host) && isIP(host) !== 4)
          throw badInput("host: must be a host name or an IPv4 address");
        if (!(TENANT_SMTP_PORTS as readonly number[]).includes(input.port))
          throw badInput(`port: must be one of ${TENANT_SMTP_PORTS.join(", ")}`);
        if (!isEmailAddress(input.fromAddress)) throw badInput("fromAddress: must be an email address");
        try {
          await resolveTenantSmtpHost(host);
        } catch (err) {
          if (err instanceof SmtpTargetError) throw badInput(`host: ${err.message}`);
          throw err;
        }
        try {
          const stored = await putTenantSmtp(tx, deps.config.modules.secretKey, {
            host,
            port: input.port,
            tls: input.tls,
            user: input.user,
            password: input.password,
            fromAddress: input.fromAddress.toLowerCase(),
          });
          return presentTenantSmtp(stored);
        } catch (err) {
          if (err instanceof SmtpPasswordNeeded)
            throw new Problem(
              409,
              "smtp-password-required",
              "Conflict",
              "The stored password is for another host or user; give the password again, or null for none",
            );
          if (err instanceof EmailKeyMissing)
            throw new Problem(
              409,
              "secret-key-missing",
              "Conflict",
              "This server cannot store an SMTP password: MODULES_SECRET_KEY is not set",
            );
          throw err;
        }
      }),
      200,
    );
  });

  app.openapi(deleteSmtp, async (c) => {
    const draft: AuditDraft = { target: null, detail: {} };
    await adminWrite(c, "email smtp unset", draft, async (tx) => {
      draft.detail.changed = await clearTenantSmtp(tx);
    });
    return c.body(null, 204);
  });

  app.openapi(testRoute, async (c) => {
    const p = caller(c);
    const { to } = c.req.valid("json") as { to: string };
    if (!isEmailAddress(to)) throw badInput("to: must be an email address");
    if (!(await emailAvailable(deps.db, deps.config)))
      throw new Problem(409, "email-off", "Conflict", "This tenant cannot send email: no SMTP server is set");
    const row = await deps.db.transaction(
      async (tx) => {
        const current = await currentAuthority(tx, deps.builtin, p);
        assertStillHolds(current, SCOPE.systemAdmin, c.get("scopePrefix"));
        const brand = await getBrand(tx);
        const r = renderEmail(brand, {
          heading: "Test message",
          paragraphs: [`This is a test message from ${brand.name}. Email from this account is working.`],
          footer: ["Sent because an administrator asked for a test message."],
        });
        return queueEmail(
          tx,
          {
            to,
            purpose: "test",
            subject: `Test message from ${brand.name}`,
            text: r.text,
            html: r.html,
            attachments: r.usesLogo ? [{ kind: "brand-logo", cid: "logo" }] : [],
            createdBy: p.principalId,
          },
          emailDomain(deps.config),
        );
      },
      { isolationLevel: "read committed" },
    );
    deps.jobs?.wake();
    return c.json(presentMessage(row), 202);
  });

  app.openapi(messagesRoute, async (c) => {
    caller(c);
    const { limit, cursor, status } = c.req.valid("query");
    const rows = await listMessages(deps.db, {
      limit,
      ...(cursor ? { before: decodeIdCursor(cursor).id } : {}),
      ...(status ? { status } : {}),
    });
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return c.json(
      {
        items: items.map(presentMessage),
        nextCursor: rows.length > limit && last ? encodeCursor({ id: last.id }) : null,
      },
      200,
    );
  });

  app.openapi(suppressionsRoute, async (c) => {
    caller(c);
    const { limit, cursor } = c.req.valid("query");
    const rows = await listSuppressions(deps.db, {
      limit,
      ...(cursor ? { after: String(decodeCursor<{ address: string }>(cursor).address) } : {}),
    });
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return c.json(
      {
        items: items.map(presentSuppression),
        nextCursor: rows.length > limit && last ? encodeCursor({ address: last.address }) : null,
      },
      200,
    );
  });

  app.openapi(unsuppressRoute, async (c) => {
    const address = c.req.valid("param").address.toLowerCase();
    const draft: AuditDraft = { target: address, detail: { address } };
    await adminWrite(c, "email suppression remove", draft, async (tx) => {
      const changed = await removeSuppression(tx, address);
      draft.detail.changed = changed;
      if (!changed) throw notFound("That address is not on the suppression list");
    });
    return c.body(null, 204);
  });

  app.openapi(getBrandRoute, async (c) => {
    caller(c);
    return c.json(await brandOut(), 200);
  });

  app.openapi(palettesRoute, (c) => {
    const { mainColor, menuColor } = c.req.valid("query") as { mainColor: string; menuColor?: string };
    const main = mainColor.toLowerCase();
    return c.json(
      {
        palette: paletteOf(main, menuColor?.toLowerCase() ?? null),
        schemes: schemesFor(main).map((s) => ({ ...s, palette: paletteOf(s.mainColor, s.menuColor) })),
      },
      200,
    );
  });

  app.openapi(patchBrand, async (c) => {
    const patch = c.req.valid("json") as z.infer<typeof BrandPatch>;
    const displayName = patch.displayName === undefined ? undefined : patch.displayName?.trim() || null;
    const replyTo = patch.replyTo === undefined ? undefined : patch.replyTo?.trim().toLowerCase() || null;
    const mainColor = patch.mainColor === undefined ? undefined : (patch.mainColor?.toLowerCase() ?? null);
    const menuColor = patch.menuColor === undefined ? undefined : (patch.menuColor?.toLowerCase() ?? null);
    if (displayName && /\p{Cc}/u.test(displayName))
      throw badInput("displayName: must not contain control characters");
    if (replyTo && !isEmailAddress(replyTo)) throw badInput("replyTo: must be an email address");
    const draft: AuditDraft = { target: null, detail: { displayName, replyTo, mainColor, menuColor } };
    const out = await adminWrite(c, "brand set", draft, async (tx) => {
      if (menuColor && !(mainColor === undefined ? await lockMainColor(tx) : mainColor))
        throw badInput("menuColor: needs a mainColor");
      await setBrandText(tx, { displayName, replyTo, mainColor, menuColor });
      return brandOut(tx);
    });
    return c.json(out, 200);
  });

  app.openapi(putLogo, async (c) => {
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    const draft: AuditDraft = { target: null, detail: { bytes: bytes.length } };
    const out = await adminWrite(c, "brand logo set", draft, async (tx) => {
      try {
        const info = await setLogo(tx, bytes);
        Object.assign(draft.detail, {
          mediaType: info.mediaType,
          width: info.width,
          height: info.height,
          sha256: info.sha256,
        });
      } catch (err) {
        if (err instanceof LogoRefused) throw badInput(err.message);
        throw err;
      }
      return brandOut(tx);
    });
    return c.json(out, 200);
  });

  app.openapi(deleteLogo, async (c) => {
    const draft: AuditDraft = { target: null, detail: {} };
    await adminWrite(c, "brand logo remove", draft, async (tx) => {
      draft.detail.changed = await clearLogo(tx);
    });
    return c.body(null, 204);
  });
}

const companyRoute = classifyRoute(
  createRoute({
    method: "get",
    path: BRAND_SHOWN_PATH,
    tags,
    operationId: "brand.shown",
    summary: "The company, as its sign-in page shows it",
    description:
      "Public, for an app's page before sign-in. brand is null until the company has a name of its own. " +
      "logoUrl is a path on this server.",
    responses: {
      200: json(
        z
          .object({
            brand: z
              .object({
                name: z.string(),
                mainColor: z.string().nullable(),
                menuColor: menuColorField,
                palette: paletteField,
                logoUrl: z.string().nullable(),
              })
              .nullable(),
            theme: CompanyTheme.nullable().openapi({
              description: "The company's own theme for its apps, whether or not it has a name. null: none",
            }),
            chrome: z
              .string()
              .nullable()
              .openapi({
                description:
                  "The path, on the office app's own host, of the description of the module that draws its menu and " +
                  "bars for this company. null: the app's own",
              }),
          })
          .openapi("ShownBrand"),
        "The company's name, colors, logo and theme, and what draws its menu",
      ),
    },
  }),
  { kind: "public" },
);

// Public, on the tenant's own host: what its sign-in page shows, and the logo
// (outside /v1). The hash in the logo's path makes it cacheable for ever.
export function mountBrandAssets(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  app.openapi(companyRoute, async (c) => {
    const [brand, theme, chrome] = await Promise.all([
      shownBrand(deps.db),
      deps.config.companyThemes ? shownTheme(deps.db) : null,
      // Without it the app draws its own menu, which is no reason to leave out the rest.
      shownChrome(deps.db).catch(() => null),
    ]);
    return c.json({ brand, theme, chrome }, 200, { "cache-control": "no-cache" });
  });
  const route = classifyRoute({ method: "get", path: "/brand/logo/{file}" }, { kind: "public" });
  app.get("/brand/logo/:file", async (c) => {
    const m = LOGO_FILE.exec(c.req.param("file"));
    const logo = m ? await logoBytes(deps.db, m[1]) : null;
    if (!logo) return c.body(null, 404);
    return c.body(new Uint8Array(logo.bytes), 200, {
      "content-type": logo.mediaType,
      "cache-control": "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'",
      "cross-origin-resource-policy": "cross-origin",
      // The office app, at whatever address, reads the logo's colors from its pixels.
      "access-control-allow-origin": "*",
    });
  });
  return route;
}
