import { createHash } from "node:crypto";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { isEmailAddress } from "../config.js";
import { type PrincipalEnv, requireScope } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { findCustomer } from "../customers/store.js";
import type { Db, Tx } from "../db/client.js";
import { TRACKING_LINK_KINDS } from "../db/schema/index.js";
import { getBrand } from "../email/brand.js";
import { renderEmail } from "../email/render.js";
import { presentMessage } from "../email/routes.js";
import { emailAvailable, emailDomain } from "../email/send.js";
import { queueEmail } from "../email/store.js";
import { authorityFor, caller, IDEMPOTENT, idOf, keyResponses } from "../fleet/http.js";
import { problemResponse } from "../http/fields.js";
import { replayOrRun } from "../http/idempotency.js";
import { notFound, Problem } from "../http/problems.js";
import { findLoad, lockLoad } from "../loads/store.js";
import { classifyRoute } from "../policy/credentials.js";
import { gonePage, pausedPage, STYLE_TEXT, trackingPage, unsubscribePage } from "./page.js";
import {
  addContact,
  addLink,
  archiveContact,
  type ContactRow,
  customerDefaults,
  findLink,
  LINK_STATES,
  type LinkRow,
  type LinkState,
  lifetime,
  linkByToken,
  linkExpiresAt,
  linkState,
  listContacts,
  listLinks,
  loadFacts,
  loadSwitches,
  noteOpen,
  noteSent,
  revokeLink,
  setCustomerDefaults,
  setLoadSwitches,
  unsubscribe,
} from "./store.js";
import { carrierOf, pausedView, trackingView } from "./view.js";

// Broker tracking over HTTP (R26, decisions B5 to B11, B17;
// docs/operations/tracking.md). The office manages a load's tracking with
// loads:write and sees it with loads:read; a customer's defaults need
// customers:write. The page and its JSON are public and answer only to a
// link's token, on the tenant's own host.

const Link = z
  .object({
    id: z.string(),
    kind: z.enum(TRACKING_LINK_KINDS).openapi({
      description: "email: the office sends it to an address. link: a URL the office shares itself",
    }),
    label: z.string(),
    email: z.string().nullable(),
    url: z.string().openapi({ description: "The public tracking page. Always shown: copy it at any time" }),
    state: z.enum(LINK_STATES).openapi({
      description:
        "active: shows the load. paused: the load's tracking is off; turning it on brings the link back. " +
        "revoked or expired: for good",
    }),
    expiresAt: z.string().datetime().nullable().openapi({
      description: "When it stops working unless revoked first: the cap, or the days after final delivery",
    }),
    fromContact: z.string().nullable().openapi({ description: "The customer contact it was copied from" }),
    createdAt: z.string().datetime(),
    revokedAt: z.string().datetime().nullable(),
    unsubscribedAt: z.string().datetime().nullable().openapi({
      description: "When its holder asked for no more email about this load",
    }),
    openCount: z.number().int().openapi({ description: "Opens, counted at most once a minute" }),
    lastOpenedAt: z.string().datetime().nullable(),
    lastSentAt: z.string().datetime().nullable(),
  })
  .openapi("TrackingLink");

const LoadTracking = z
  .object({
    enabled: z.boolean().openapi({ description: "Whether the load's links show it. Off: paused" }),
    precise: z.boolean().openapi({ description: "Exact position rather than one rounded to about 1 km" }),
    links: z.array(Link),
  })
  .openapi("LoadTracking");

const LoadTrackingPatch = z
  .object({ enabled: z.boolean().optional(), precise: z.boolean().optional() })
  .strict()
  .openapi("LoadTrackingPatch");

const label = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine((v) => !/\p{Cc}/u.test(v), "must not contain control characters");

const RecipientIn = z
  .object({
    kind: z.enum(TRACKING_LINK_KINDS),
    label: label.openapi({ description: "Who it is for, as the office knows them" }),
    email: z
      .string()
      .max(254)
      .nullable()
      .optional()
      .openapi({ description: "Needed exactly for kind email" }),
  })
  .strict()
  .openapi("TrackingRecipient");

const Contact = z
  .object({
    id: z.string(),
    kind: z.enum(TRACKING_LINK_KINDS),
    label: z.string(),
    email: z.string().nullable(),
    createdAt: z.string().datetime(),
  })
  .openapi("TrackingContact");

const CustomerTracking = z
  .object({
    share: z.boolean().openapi({ description: "Whether a new load of the customer shares tracking" }),
    precise: z.boolean().openapi({ description: "Whether a new load shows the exact position" }),
    contacts: z.array(Contact).openapi({ description: "Copied onto each new load as one link each" }),
  })
  .openapi("CustomerTracking");

const CustomerTrackingPatch = z
  .object({ share: z.boolean().optional(), precise: z.boolean().optional() })
  .strict()
  .openapi("CustomerTrackingPatch");

const Message = z.object({ id: z.string(), status: z.string(), to: z.string() }).passthrough();

const json = (schema: z.ZodTypeAny) => ({ "application/json": { schema } });
const loadRead = { kind: "scoped", scopes: [SCOPE.loadsRead] } as const;
const loadWrite = { kind: "scoped", scopes: [SCOPE.loadsWrite] } as const;
const custRead = { kind: "scoped", scopes: [SCOPE.customersRead] } as const;
const custWrite = { kind: "scoped", scopes: [SCOPE.customersWrite] } as const;
const tags = ["tracking"];
const noLoad = problemResponse("No such load (not-found)");
const idParams = z.object({ id: z.string() });
const linkParams = z.object({ id: z.string(), linkId: z.string() });

const getLoadRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/loads/{id}/tracking",
    tags,
    operationId: "tracking.get",
    summary: "A load's tracking: its switches and links",
    middleware: [requireScope(SCOPE.loadsRead)],
    request: { params: idParams },
    responses: { 200: { description: "The tracking", content: json(LoadTracking) }, 404: noLoad },
  }),
  loadRead,
);
const patchLoadRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/loads/{id}/tracking",
    tags,
    operationId: "tracking.update",
    summary: "Turn a load's tracking on or off, or precise position",
    description: `Off pauses every link of the load; on brings back those not revoked or expired. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.loadsWrite)],
    request: { params: idParams, body: { content: json(LoadTrackingPatch), required: true } },
    responses: {
      200: { description: "The tracking", content: json(LoadTracking) },
      404: noLoad,
      ...keyResponses,
    },
  }),
  loadWrite,
);
const addLinkRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/loads/{id}/tracking/links",
    tags,
    operationId: "tracking.linkCreate",
    summary: "Share the load's tracking with one more recipient",
    description: `A new link of its own. Sends nothing: see send. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.loadsWrite)],
    request: { params: idParams, body: { content: json(RecipientIn), required: true } },
    responses: {
      201: { description: "The link", content: json(Link) },
      400: problemResponse("An invalid field (validation)"),
      404: noLoad,
      ...keyResponses,
    },
  }),
  loadWrite,
);
const revokeLinkRoute = classifyRoute(
  createRoute({
    method: "delete",
    path: "/v1/loads/{id}/tracking/links/{linkId}",
    tags,
    operationId: "tracking.linkRevoke",
    summary: "Revoke a link",
    description: "For good: its page answers 410 from now on. Revoking a revoked link changes nothing.",
    middleware: [requireScope(SCOPE.loadsWrite)],
    request: { params: linkParams },
    responses: {
      200: { description: "The link, revoked", content: json(Link) },
      404: problemResponse("No such load or link (not-found)"),
    },
  }),
  loadWrite,
);
const sendLinkRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/loads/{id}/tracking/links/{linkId}/send",
    tags,
    operationId: "tracking.linkSend",
    summary: "Email the link to its recipient",
    description:
      "Queues one message with the tracking URL and a one-click unsubscribe. Only an email link of a load " +
      `whose tracking is on, not revoked, expired or unsubscribed. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.loadsWrite)],
    request: { params: linkParams },
    responses: {
      202: { description: "Queued (or suppressed)", content: json(Message) },
      404: problemResponse("No such load or link (not-found)"),
      409: problemResponse(
        "Not an email link (link-not-email), tracking is off or the link is not active (link-inactive), its " +
          "holder unsubscribed (link-unsubscribed), or this tenant cannot send email (email-off)",
      ),
      ...keyResponses,
    },
  }),
  loadWrite,
);
const getCustomerRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/customers/{id}/tracking",
    tags,
    operationId: "tracking.customerGet",
    summary: "A customer's tracking defaults and contacts",
    middleware: [requireScope(SCOPE.customersRead)],
    request: { params: idParams },
    responses: {
      200: { description: "The defaults", content: json(CustomerTracking) },
      404: problemResponse("No such customer (not-found)"),
    },
  }),
  custRead,
);
const patchCustomerRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/customers/{id}/tracking",
    tags,
    operationId: "tracking.customerUpdate",
    summary: "Change a customer's tracking defaults",
    description: `Only new loads take them; loads already made keep their own. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.customersWrite)],
    request: { params: idParams, body: { content: json(CustomerTrackingPatch), required: true } },
    responses: {
      200: { description: "The defaults", content: json(CustomerTracking) },
      404: problemResponse("No such customer (not-found)"),
      ...keyResponses,
    },
  }),
  custWrite,
);
const addContactRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/customers/{id}/tracking/contacts",
    tags,
    operationId: "tracking.contactCreate",
    summary: "Add a default tracking recipient for the customer's new loads",
    description: IDEMPOTENT,
    middleware: [requireScope(SCOPE.customersWrite)],
    request: { params: idParams, body: { content: json(RecipientIn), required: true } },
    responses: {
      201: { description: "The contact", content: json(Contact) },
      400: problemResponse("An invalid field (validation)"),
      404: problemResponse("No such customer (not-found)"),
      ...keyResponses,
    },
  }),
  custWrite,
);
const archiveContactRoute = classifyRoute(
  createRoute({
    method: "delete",
    path: "/v1/customers/{id}/tracking/contacts/{contactId}",
    tags,
    operationId: "tracking.contactArchive",
    summary: "Stop copying a contact onto new loads",
    description: "Links already on loads are kept.",
    middleware: [requireScope(SCOPE.customersWrite)],
    request: { params: z.object({ id: z.string(), contactId: z.string() }) },
    responses: {
      204: { description: "Archived" },
      404: problemResponse("No such customer or contact (not-found)"),
    },
  }),
  custWrite,
);

const PublicView = z
  .object({
    version: z.literal("tracking.v1"),
    state: z.enum(["active", "paused"]),
    carrier: z.object({ name: z.string(), logoUrl: z.string().nullable() }),
    load: z.object({ number: z.string(), customerRef: z.string().nullable() }).optional(),
    status: z.enum(["booked", "dispatched", "in_transit", "delivered", "cancelled"]).optional(),
    stops: z
      .array(
        z.object({
          position: z.number().int(),
          type: z.enum(["pickup", "delivery"]),
          name: z.string(),
          city: z.string(),
          state: z.string(),
          timezone: z.string(),
          appointment: z.object({
            kind: z.string(),
            start: z.string().nullable(),
            end: z.string().nullable(),
          }),
          eta: z.string().nullable(),
          arrivedAt: z.string().nullable(),
          departedAt: z.string().nullable(),
        }),
      )
      .optional(),
    position: z
      .object({ lat: z.number(), lng: z.number(), precise: z.boolean(), recordedAt: z.string().datetime() })
      .nullable()
      .optional()
      .openapi({
        description:
          "Only from dispatch until the final delivery is departed, and only a point under two hours old. " +
          "Rounded to 0.01 degree unless the load's precise switch is on",
      }),
    generatedAt: z.string().datetime(),
  })
  .openapi("TrackingView");

const publicJsonRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/tracking/{token}",
    tags,
    operationId: "tracking.view",
    summary: "What a tracking link shows, as JSON",
    description:
      "Public: the token is the credential. A paused link shows only the carrier. Limited per client network.",
    request: { params: z.object({ token: z.string() }) },
    responses: {
      200: { description: "The shipment", content: json(PublicView) },
      404: problemResponse("No such link (not-found)"),
      410: problemResponse("Revoked or expired (link-gone)"),
      429: problemResponse("Too many requests from this client network (too-many-requests)"),
    },
  }),
  { kind: "public" },
);

export const TRACKING_PAGE_PATH = "/track/:token";
export const TRACKING_JSON_PATH = "/v1/tracking/:token";

const STYLE_HASH = `sha256-${createHash("sha256").update(STYLE_TEXT).digest("base64")}`;
const PAGE_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-robots-tag": "noindex, nofollow",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "content-security-policy": `default-src 'none'; img-src 'self'; style-src '${STYLE_HASH}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
};

const badInput = (detail: string) => new Problem(400, "validation", "Bad Request", detail);
const conflict = (slug: string, detail: string) => new Problem(409, slug, "Conflict", detail);
const iso = (d: Date | null) => (d ? d.toISOString() : null);

function checkRecipient(input: z.infer<typeof RecipientIn>) {
  if (input.kind === "email") {
    if (!input.email || !isEmailAddress(input.email.trim()))
      throw badInput("email: must be an email address");
  } else if (input.email) {
    throw badInput("email: only for kind email");
  }
}

const presentContact = (c: ContactRow) => ({
  id: c.id,
  kind: c.kind,
  label: c.label,
  email: c.email,
  createdAt: c.createdAt.toISOString(),
});

export function mountTrackingRoutes(app: OpenAPIHono<PrincipalEnv>, deps: AppDeps) {
  const urlOf = (token: string) => `${deps.config.publicBaseUrl}/track/${token}`;

  async function presentLinks(db: Pick<Db, "select">, loadId: string, rows: LinkRow[]) {
    const facts = await loadFacts(db, loadId);
    const life = await lifetime(db);
    return rows.map((l) => ({
      id: l.id,
      kind: l.kind,
      label: l.label,
      email: l.email,
      url: urlOf(l.token),
      state: facts ? linkState(l, facts, life) : ("expired" as LinkState),
      expiresAt: facts ? iso(linkExpiresAt(l, facts, life)) : null,
      fromContact: l.contactId,
      createdAt: l.createdAt.toISOString(),
      revokedAt: iso(l.revokedAt),
      unsubscribedAt: iso(l.unsubscribedAt),
      openCount: l.openCount,
      lastOpenedAt: iso(l.lastOpenedAt),
      lastSentAt: iso(l.lastSentAt),
    }));
  }

  async function loadTrackingOf(db: Pick<Db, "select">, loadId: string) {
    const s = await loadSwitches(db, loadId);
    return {
      enabled: s.enabled,
      precise: s.precise,
      links: await presentLinks(db, loadId, await listLinks(db, loadId)),
    };
  }

  async function customerTrackingOf(db: Pick<Db, "select">, customerId: string) {
    const d = await customerDefaults(db, customerId);
    return { ...d, contacts: (await listContacts(db, customerId)).map(presentContact) };
  }

  const lockedLoad = async (tx: Tx, given: string) => {
    const id = idOf(given);
    const row = id ? await lockLoad(tx, id) : undefined;
    if (!row) throw notFound("No such load");
    return row;
  };
  const customerOf = async (db: Pick<Db, "select">, given: string) => {
    const id = idOf(given);
    const row = id ? await findCustomer(db, id) : undefined;
    if (!row) throw notFound("No such customer");
    return row;
  };

  // One office write in its own transaction, with the caller's authority now
  // and an optional Idempotency-Key.
  async function write<T>(
    c: Context<PrincipalEnv>,
    scope: typeof SCOPE.loadsWrite | typeof SCOPE.customersWrite,
    method: string,
    status: number,
    run: (tx: Tx, actor: ReturnType<typeof caller>) => Promise<T>,
  ) {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, scope);
    return replayOrRun(
      deps.db,
      c.req.header("idempotency-key"),
      p,
      method,
      c.req.path,
      async (tx, current) => ({ status, body: await run(tx, current) }),
      authority.config,
      authority.current,
    );
  }

  app.openapi(getLoadRoute, async (c) => {
    caller(c);
    const id = idOf(c.req.valid("param").id);
    const record = id ? await findLoad(deps.db, id) : undefined;
    if (!record) throw notFound("No such load");
    return c.json(await loadTrackingOf(deps.db, record.id), 200);
  });

  app.openapi(patchLoadRoute, async (c) => {
    const patch = c.req.valid("json") as z.infer<typeof LoadTrackingPatch>;
    const { body } = await write(c, SCOPE.loadsWrite, "PATCH", 200, async (tx, actor) => {
      const row = await lockedLoad(tx, c.req.valid("param").id);
      await setLoadSwitches(tx, actor, row.id, patch);
      return loadTrackingOf(tx, row.id);
    });
    return c.json(body as z.infer<typeof LoadTracking>, 200);
  });

  app.openapi(addLinkRoute, async (c) => {
    const input = c.req.valid("json") as z.infer<typeof RecipientIn>;
    checkRecipient(input);
    const { body } = await write(c, SCOPE.loadsWrite, "POST", 201, async (tx, actor) => {
      const row = await lockedLoad(tx, c.req.valid("param").id);
      const link = await addLink(tx, actor, row.id, input);
      return (await presentLinks(tx, row.id, [link]))[0];
    });
    return c.json(body as z.infer<typeof Link>, 201);
  });

  app.openapi(revokeLinkRoute, async (c) => {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, SCOPE.loadsWrite);
    const params = c.req.valid("param");
    const out = await deps.db.transaction(async (tx) => {
      const actor = await authority.current(tx);
      const row = await lockedLoad(tx, params.id);
      const linkId = idOf(params.linkId);
      const link = linkId ? await revokeLink(tx, actor, row.id, linkId) : undefined;
      if (!link) throw notFound("No such link on this load");
      return (await presentLinks(tx, row.id, [link]))[0];
    }, authority.config);
    return c.json(out as z.infer<typeof Link>, 200);
  });

  app.openapi(sendLinkRoute, async (c) => {
    const params = c.req.valid("param");
    if (!(await emailAvailable(deps.db, deps.config)))
      throw conflict("email-off", "This tenant cannot send email: no SMTP server is set");
    const { body } = await write(c, SCOPE.loadsWrite, "POST", 202, async (tx, actor) => {
      const row = await lockedLoad(tx, params.id);
      const linkId = idOf(params.linkId);
      const link = linkId ? await findLink(tx, row.id, linkId) : undefined;
      if (!link) throw notFound("No such link on this load");
      if (link.kind !== "email" || !link.email)
        throw conflict("link-not-email", "Only an email link is sent");
      if (link.unsubscribedAt)
        throw conflict("link-unsubscribed", "Its holder asked for no more email about this load");
      const facts = await loadFacts(tx, row.id);
      const state = facts ? linkState(link, facts, await lifetime(tx)) : "expired";
      if (state !== "active")
        throw conflict(
          "link-inactive",
          `The link is ${state}; turn the load's tracking on or add a new link`,
        );
      const brand = await getBrand(tx);
      const url = urlOf(link.token);
      const r = renderEmail(brand, {
        preheader: `Follow load ${row.loadNumber} as it moves.`,
        heading: `Track load ${row.loadNumber}`,
        paragraphs: [
          `${brand.name} is sharing the progress of load ${row.loadNumber}${row.customerRef ? ` (your reference ${row.customerRef})` : ""} with you.`,
          "The page shows each stop's appointment, arrival and departure, and where the truck is while the load is under way.",
        ],
        action: { label: "Track this load", url },
        footer: [
          `Sent by ${brand.name} to ${link.email}.`,
          `To stop email about this load: ${url}/unsubscribe`,
        ],
      });
      const message = await queueEmail(
        tx,
        {
          to: link.email,
          purpose: "tracking.link",
          subject: `Track load ${row.loadNumber} from ${brand.name}`,
          text: r.text,
          html: r.html,
          attachments: r.usesLogo ? [{ kind: "brand-logo", cid: "logo" }] : [],
          headers: {
            "List-Unsubscribe": `<${url}/unsubscribe>`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          },
          related: { kind: "load", id: row.id },
          createdBy: actor.principalId,
        },
        emailDomain(deps.config),
      );
      if (message.status !== "suppressed") await noteSent(tx, link.id);
      return presentMessage(message);
    });
    deps.jobs?.wake();
    return c.json(body as z.infer<typeof Message>, 202);
  });

  app.openapi(getCustomerRoute, async (c) => {
    caller(c);
    const row = await customerOf(deps.db, c.req.valid("param").id);
    return c.json(await customerTrackingOf(deps.db, row.id), 200);
  });

  app.openapi(patchCustomerRoute, async (c) => {
    const patch = c.req.valid("json") as z.infer<typeof CustomerTrackingPatch>;
    const { body } = await write(c, SCOPE.customersWrite, "PATCH", 200, async (tx) => {
      const row = await customerOf(tx, c.req.valid("param").id);
      await setCustomerDefaults(tx, row.id, patch);
      return customerTrackingOf(tx, row.id);
    });
    return c.json(body as z.infer<typeof CustomerTracking>, 200);
  });

  app.openapi(addContactRoute, async (c) => {
    const input = c.req.valid("json") as z.infer<typeof RecipientIn>;
    checkRecipient(input);
    const { body } = await write(c, SCOPE.customersWrite, "POST", 201, async (tx, actor) => {
      const row = await customerOf(tx, c.req.valid("param").id);
      return presentContact(await addContact(tx, actor, row.id, input));
    });
    return c.json(body as z.infer<typeof Contact>, 201);
  });

  app.openapi(archiveContactRoute, async (c) => {
    const params = c.req.valid("param");
    await write(c, SCOPE.customersWrite, "DELETE", 204, async (tx) => {
      const row = await customerOf(tx, params.id);
      const contactId = idOf(params.contactId);
      if (!contactId || !(await archiveContact(tx, row.id, contactId)))
        throw notFound("No such contact of this customer");
      return null;
    });
    return c.body(null, 204);
  });

  // ---- public ----

  type Resolved =
    | { kind: "unknown" }
    | { kind: "gone"; link: LinkRow }
    | { kind: "paused"; link: LinkRow }
    | { kind: "active"; link: LinkRow; precise: boolean };

  async function resolve(token: string): Promise<Resolved> {
    const link = await linkByToken(deps.db, token);
    if (!link) return { kind: "unknown" };
    const facts = await loadFacts(deps.db, link.loadId);
    if (!facts) return { kind: "unknown" };
    const state = linkState(link, facts, await lifetime(deps.db));
    if (state === "revoked" || state === "expired") return { kind: "gone", link };
    if (state === "paused") return { kind: "paused", link };
    return { kind: "active", link, precise: (await loadSwitches(deps.db, link.loadId)).precise };
  }

  app.openapi(publicJsonRoute, async (c) => {
    const r = await resolve(c.req.valid("param").token);
    c.header("cache-control", "no-store");
    c.header("x-robots-tag", "noindex, nofollow");
    c.header("referrer-policy", "no-referrer");
    if (r.kind === "unknown") throw notFound("No such tracking link");
    if (r.kind === "gone")
      throw new Problem(410, "link-gone", "Gone", "This tracking link was revoked or has expired");
    const brand = await getBrand(deps.db);
    await noteOpen(deps.db, r.link.id);
    if (r.kind === "paused") return c.json(pausedView(brand), 200);
    const view = await trackingView(deps.db, r.link.loadId, brand, r.precise);
    if (!view) throw notFound("No such tracking link");
    return c.json(view, 200);
  });

  classifyRoute({ method: "get", path: "/track/{token}" }, { kind: "public" });
  app.get(TRACKING_PAGE_PATH, async (c) => {
    const r = await resolve(c.req.param("token"));
    const brand = await getBrand(deps.db);
    if (r.kind === "unknown") return c.body(gonePage(null, "unknown"), 404, PAGE_HEADERS);
    if (r.kind === "gone") return c.body(gonePage(carrierOf(brand), "gone"), 410, PAGE_HEADERS);
    await noteOpen(deps.db, r.link.id);
    if (r.kind === "paused") return c.body(pausedPage(pausedView(brand)), 200, PAGE_HEADERS);
    const view = await trackingView(deps.db, r.link.loadId, brand, r.precise);
    if (!view) return c.body(gonePage(null, "unknown"), 404, PAGE_HEADERS);
    return c.body(trackingPage(view), 200, PAGE_HEADERS);
  });

  // One-click unsubscribe (RFC 8058): a mail app POSTs
  // List-Unsubscribe=One-Click; a person gets a page with a button. Works for
  // a revoked or expired link too.
  classifyRoute({ method: "get", path: "/track/{token}/unsubscribe" }, { kind: "public" });
  classifyRoute({ method: "post", path: "/track/{token}/unsubscribe" }, { kind: "public" });
  app.get(`${TRACKING_PAGE_PATH}/unsubscribe`, async (c) => {
    const token = c.req.param("token");
    const link = await linkByToken(deps.db, token);
    if (link?.kind !== "email") return c.body(gonePage(null, "unknown"), 404, PAGE_HEADERS);
    const brand = await getBrand(deps.db);
    return c.body(
      unsubscribePage(carrierOf(brand), link.unsubscribedAt !== null, `/track/${token}/unsubscribe`),
      200,
      PAGE_HEADERS,
    );
  });
  app.post(`${TRACKING_PAGE_PATH}/unsubscribe`, async (c) => {
    const link = await linkByToken(deps.db, c.req.param("token"));
    if (link?.kind !== "email") return c.body(gonePage(null, "unknown"), 404, PAGE_HEADERS);
    await unsubscribe(deps.db, link.id);
    const brand = await getBrand(deps.db);
    return c.body(unsubscribePage(carrierOf(brand), true, ""), 200, PAGE_HEADERS);
  });
}
