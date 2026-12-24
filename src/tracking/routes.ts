import { createHash } from "node:crypto";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { isEmailAddress } from "../config.js";
import { type PrincipalEnv, requireScope } from "../core/auth/principal.js";
import { SCOPE } from "../core/auth/scopes.js";
import type { AppDeps } from "../core/http/deps.js";
import { findCustomer } from "../customers/store.js";
import type { Db, Tx } from "../db/client.js";
import { POSITION_MINUTES, TRACKING_LINK_KINDS, TRACKING_UPDATE_TYPES } from "../db/schema/index.js";
import { type Brand, getBrand } from "../email/brand.js";
import { colorsOf, renderEmail } from "../email/render.js";
import { presentMessage } from "../email/routes.js";
import { emailAvailable, emailDomain } from "../email/send.js";
import { queueEmail } from "../email/store.js";
import { authorityFor, caller, IDEMPOTENT, idOf, keyResponses } from "../fleet/http.js";
import { foreignOrigin } from "../http/cors.js";
import { problemResponse } from "../http/fields.js";
import { refuseIdempotencyKey, replayOrRun } from "../http/idempotency.js";
import { decodeIdCursor, encodeCursor, listParamsSchema } from "../http/pagination.js";
import { notFound, Problem } from "../http/problems.js";
import { findLoad, lockLoad } from "../loads/store.js";
import { classifyRoute } from "../policy/credentials.js";
import { demoNow } from "../tenancy/service.js";
import { resolveTarget, WebhookTargetError } from "../webhooks/ssrf.js";
import {
  checkEmailPage,
  confirmFailedPage,
  confirmPage,
  gonePage,
  pausedPage,
  styleText,
  trackingPage,
  unsubscribePage,
  updatesPage,
  webhookPendingPage,
} from "./page.js";
import { CODE_PATTERN, confirmEmail, SIGNUP_EMAILS_PER_LINK, signUpEmail, signUpWebhook } from "./signup.js";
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
  setLinkPreferences,
  setLoadSwitches,
  unsubscribe,
} from "./store.js";
import { carrierOf, pausedView, trackingView } from "./view.js";
import {
  createTrackingWebhook,
  deleteTrackingWebhook,
  findTrackingWebhook,
  listLoadWebhooks,
  listTrackingDeliveries,
  listTrackingWebhooks,
  MAX_SIGNUP_WEBHOOKS,
  rotateTrackingSecret,
  type TrackingDeliveryRow,
  type TrackingWebhookRow,
  updateTrackingWebhook,
} from "./webhooks.js";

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
    updateTypes: z.array(z.enum(TRACKING_UPDATE_TYPES)).nullable().openapi({
      description: "Email links: the update types emailed. Null: every type but position",
    }),
    signedUpFrom: z.string().nullable().openapi({
      description:
        "Signed up on the page of this link (decided by its holder, not the office). Revoking that link revokes this one",
    }),
    confirmed: z.boolean().openapi({
      description:
        "False while a page sign-up waits for its holder to confirm by email: nothing is sent until then",
    }),
    positionMinutes: z.number().int().nullable().openapi({
      description: "Email links: a position every 120 or 240 minutes while under way. Null: none",
    }),
  })
  .openapi("TrackingLink");

const LinkPatch = z
  .object({
    updateTypes: z.array(z.enum(TRACKING_UPDATE_TYPES)).max(8).nullable().optional(),
    positionMinutes: z
      .union([z.literal(120), z.literal(240)])
      .nullable()
      .optional(),
  })
  .strict()
  .openapi("TrackingLinkPatch");

const WebhookOut = z
  .object({
    id: z.string(),
    url: z.string(),
    description: z.string().nullable(),
    types: z.array(z.enum(TRACKING_UPDATE_TYPES)).nullable().openapi({ description: "Null: every type" }),
    positionMinutes: z.number().int().nullable().openapi({ description: "Null: no position updates" }),
    status: z.enum(["pending", "active", "disabled"]).openapi({
      description: "pending: signed up on a tracking page, waiting for its receiver to pass the check",
    }),
    disabledReason: z.string().nullable(),
    lastSuccessAt: z.string().datetime().nullable(),
    failedInRow: z.number().int(),
    createdAt: z.string().datetime(),
  })
  .openapi("TrackingWebhook");

const WebhookWithSecret = WebhookOut.extend({
  secret: z
    .string()
    .openapi({ description: "whsec_…: shown only now. Verify the webhook-signature header with it" }),
}).openapi("TrackingWebhookWithSecret");

const WebhookIn = z
  .object({
    url: z.string().max(2000),
    description: z.string().max(200).nullable().optional(),
    types: z.array(z.enum(TRACKING_UPDATE_TYPES)).min(1).max(8).nullable().optional(),
    positionMinutes: z
      .number()
      .int()
      .refine((n) => (POSITION_MINUTES as readonly number[]).includes(n), "must be 15, 30, 60, 120 or 240")
      .nullable()
      .optional()
      .openapi({ description: "Left out or null: no timed position updates (the default)" }),
  })
  .strict()
  .openapi("TrackingWebhookCreate");

const WebhookPatch = WebhookIn.partial()
  .extend({ enabled: z.boolean().optional().openapi({ description: "On again resets its failure count" }) })
  .strict()
  .openapi("TrackingWebhookPatch");

const Delivery = z
  .object({
    id: z.string(),
    type: z.enum(TRACKING_UPDATE_TYPES),
    loadId: z.string(),
    status: z.enum(["pending", "succeeded", "failed", "skipped"]),
    attempts: z.number().int(),
    lastStatusCode: z.number().int().nullable(),
    lastError: z.string().nullable(),
    createdAt: z.string().datetime(),
    finishedAt: z.string().datetime().nullable(),
  })
  .openapi("TrackingWebhookDelivery");

const LoadWebhook = WebhookOut.extend({
  signedUpFrom: z.string().nullable().openapi({ description: "The link whose page it was signed up on" }),
}).openapi("LoadTrackingWebhook");

const LoadTracking = z
  .object({
    enabled: z.boolean().openapi({ description: "Whether the load's links show it. Off: paused" }),
    precise: z.boolean().openapi({ description: "Exact position rather than one rounded to about 1 km" }),
    links: z.array(Link),
    webhooks: z.array(LoadWebhook).openapi({
      description:
        "Webhooks signed up on this load's tracking pages (the customer's own are on the customer)",
    }),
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
          "holder unsubscribed (link-unsubscribed), a page sign-up not yet confirmed (link-unconfirmed), or " +
          "this tenant cannot send email (email-off)",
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

const patchLinkRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/loads/{id}/tracking/links/{linkId}",
    tags,
    operationId: "tracking.linkUpdate",
    summary: "Choose what an email link is sent",
    description: `Which update types it is emailed, and a position every 120 or 240 minutes. ${IDEMPOTENT}`,
    middleware: [requireScope(SCOPE.loadsWrite)],
    request: { params: linkParams, body: { content: json(LinkPatch), required: true } },
    responses: {
      200: { description: "The link", content: json(Link) },
      404: problemResponse("No such load or link (not-found)"),
      409: problemResponse("Not an email link (link-not-email)"),
      ...keyResponses,
    },
  }),
  loadWrite,
);
const hookParams = z.object({ id: z.string(), webhookId: z.string() });
const listHooksRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/customers/{id}/tracking/webhooks",
    tags,
    operationId: "tracking.webhooks",
    summary: "A customer's tracking webhooks",
    middleware: [requireScope(SCOPE.customersRead)],
    request: { params: idParams },
    responses: {
      200: { description: "Oldest first", content: json(z.object({ items: z.array(WebhookOut) })) },
      404: problemResponse("No such customer (not-found)"),
    },
  }),
  custRead,
);
const createHookRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/customers/{id}/tracking/webhooks",
    tags,
    operationId: "tracking.webhookCreate",
    summary: "Send the customer's tracking updates to its own system",
    description:
      "Every update to the customer's loads whose tracking is on, signed with Standard Webhooks. The URL must " +
      "be https on a public address. The secret is shown only in this answer. Refuses Idempotency-Key.",
    middleware: [requireScope(SCOPE.customersWrite), refuseIdempotencyKey("The answer carries a secret.")],
    request: { params: idParams, body: { content: json(WebhookIn), required: true } },
    responses: {
      201: { description: "The webhook and its secret", content: json(WebhookWithSecret) },
      400: problemResponse("A URL that is not allowed, or another invalid field (validation)"),
      404: problemResponse("No such customer (not-found)"),
      409: problemResponse("At most 5 per customer (too-many-webhooks)"),
    },
  }),
  custWrite,
);
const patchHookRoute = classifyRoute(
  createRoute({
    method: "patch",
    path: "/v1/customers/{id}/tracking/webhooks/{webhookId}",
    tags,
    operationId: "tracking.webhookUpdate",
    summary: "Change or switch a tracking webhook on or off",
    middleware: [requireScope(SCOPE.customersWrite)],
    request: { params: hookParams, body: { content: json(WebhookPatch), required: true } },
    responses: {
      200: { description: "The webhook", content: json(WebhookOut) },
      400: problemResponse("A URL that is not allowed, or another invalid field (validation)"),
      404: problemResponse("No such customer or webhook (not-found)"),
    },
  }),
  custWrite,
);
const deleteHookRoute = classifyRoute(
  createRoute({
    method: "delete",
    path: "/v1/customers/{id}/tracking/webhooks/{webhookId}",
    tags,
    operationId: "tracking.webhookDelete",
    summary: "Remove a tracking webhook",
    description: "Nothing more is sent; its log stays until pruned.",
    middleware: [requireScope(SCOPE.customersWrite)],
    request: { params: hookParams },
    responses: {
      204: { description: "Removed" },
      404: problemResponse("No such customer or webhook (not-found)"),
    },
  }),
  custWrite,
);
const rotateHookRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/customers/{id}/tracking/webhooks/{webhookId}/rotate-secret",
    tags,
    operationId: "tracking.webhookRotate",
    summary: "Give a tracking webhook a new secret",
    description: "The old secret also signs for 24 hours. Refuses Idempotency-Key.",
    middleware: [requireScope(SCOPE.customersWrite), refuseIdempotencyKey("The answer carries a secret.")],
    request: { params: hookParams },
    responses: {
      200: { description: "The webhook and its new secret", content: json(WebhookWithSecret) },
      404: problemResponse("No such customer or webhook (not-found)"),
    },
  }),
  custWrite,
);
const hookDeliveriesRoute = classifyRoute(
  createRoute({
    method: "get",
    path: "/v1/customers/{id}/tracking/webhooks/{webhookId}/deliveries",
    tags,
    operationId: "tracking.webhookDeliveries",
    summary: "A tracking webhook's delivery log",
    middleware: [requireScope(SCOPE.customersRead)],
    request: { params: hookParams, query: listParamsSchema },
    responses: {
      200: {
        description: "Newest first",
        content: json(z.object({ items: z.array(Delivery), nextCursor: z.string().nullable() })),
      },
      404: problemResponse("No such customer or webhook (not-found)"),
    },
  }),
  custRead,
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
      .object({
        lat: z.number(),
        lng: z.number(),
        precise: z.boolean(),
        near: z
          .string()
          .nullable()
          .openapi({
            description:
              "The town the point shown is near, such as Jackson, TN: worked out from this lat and lng, never from " +
              "a finer point. Null when no town in the bundled data is near",
            example: "Jackson, TN",
          }),
        recordedAt: z.string().datetime(),
        timezone: z.string().nullable().openapi({ description: "The IANA time zone the point lies in" }),
      })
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

const deleteLoadHookRoute = classifyRoute(
  createRoute({
    method: "delete",
    path: "/v1/loads/{id}/tracking/webhooks/{webhookId}",
    tags,
    operationId: "tracking.loadWebhookDelete",
    summary: "Remove a webhook signed up on one of the load's tracking pages",
    description: "Nothing more is sent to it. Revoking the link it was signed up from does the same.",
    middleware: [requireScope(SCOPE.loadsWrite)],
    request: { params: z.object({ id: z.string(), webhookId: z.string() }) },
    responses: {
      204: { description: "Removed" },
      404: problemResponse("No such load or webhook (not-found)"),
    },
  }),
  loadWrite,
);

const tokenParams = z.object({ token: z.string() });
const signupRefusals = {
  400: problemResponse("An invalid field (validation)"),
  403: problemResponse("A browser page on another site (forbidden)"),
  404: problemResponse("No such link (not-found)"),
  409: problemResponse(
    "Tracking is paused (link-paused), too many sign-ups from this link (too-many-signups, " +
      "too-many-webhooks), or the carrier does not offer it (email-off, webhooks-off)",
  ),
  410: problemResponse("Revoked or expired (link-gone)"),
  429: problemResponse("Too many sign-ups from this client network (too-many-requests)"),
};

const SubscriptionIn = z
  .object({ email: z.string().max(254).openapi({ description: "Where to send this load's updates" }) })
  .strict()
  .openapi("TrackingSubscriptionCreate");

const publicSubscribeRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/tracking/{token}/subscriptions",
    tags,
    operationId: "tracking.subscribe",
    summary: "Ask for this load's updates by email",
    description:
      "Public: the token is the credential. A confirmation email goes to the address; updates start only once " +
      "its owner follows it (48 hours). The answer is the same whether or not a message was sent. At most " +
      `${SIGNUP_EMAILS_PER_LINK} addresses per link.`,
    request: { params: tokenParams, body: { content: json(SubscriptionIn), required: true } },
    responses: {
      202: { description: "Asked", content: json(z.object({ status: z.literal("confirmation-sent") })) },
      ...signupRefusals,
    },
  }),
  { kind: "public" },
);

const SignupWebhookIn = z
  .object({
    url: z.string().max(2048).openapi({ description: "HTTPS, on a public address" }),
    types: z.array(z.enum(TRACKING_UPDATE_TYPES)).min(1).max(8).nullable().optional(),
    positionMinutes: z
      .number()
      .int()
      .refine((n) => (POSITION_MINUTES as readonly number[]).includes(n), "must be 15, 30, 60, 120 or 240")
      .nullable()
      .optional()
      .openapi({ description: "Left out or null: no timed positions" }),
  })
  .strict()
  .openapi("TrackingSignupWebhookCreate");

const SignupWebhookOut = z
  .object({
    id: z.string(),
    url: z.string(),
    types: z.array(z.enum(TRACKING_UPDATE_TYPES)).nullable(),
    positionMinutes: z.number().int().nullable(),
    status: z.literal("pending"),
    secret: z
      .string()
      .openapi({ description: "whsec_…: shown only now. Verify the webhook-signature header with it" }),
  })
  .openapi("TrackingSignupWebhook");

const publicWebhookRoute = classifyRoute(
  createRoute({
    method: "post",
    path: "/v1/tracking/{token}/webhooks",
    tags,
    operationId: "tracking.signupWebhook",
    summary: "Send this load's updates to a webhook",
    description:
      "Public: the token is the credential. The webhook starts pending; the server POSTs it a signed " +
      '`{"type": "tracking.verify", "challenge": "..."}`, and updates start once it answers with a 2xx and the ' +
      "challenge in its body (tried 4 times over about half an hour). The secret is shown only here; an " +
      `Idempotency-Key is refused. At most ${MAX_SIGNUP_WEBHOOKS} per link.`,
    middleware: [refuseIdempotencyKey("The answer carries a secret, so it is never replayed")],
    request: { params: tokenParams, body: { content: json(SignupWebhookIn), required: true } },
    responses: {
      201: { description: "Pending its check", content: json(SignupWebhookOut) },
      ...signupRefusals,
    },
  }),
  { kind: "public" },
);

export const TRACKING_PAGE_PATH = "/track/:token";
export const TRACKING_JSON_PATH = "/v1/tracking/:token";
// Sign-up writes: limited per client network (tracking-signup).
export const TRACKING_SIGNUP_PATHS = [
  "/track/:token/updates/email",
  "/track/:token/updates/webhook",
  "/track/:token/confirm/:code",
  "/v1/tracking/:token/subscriptions",
  "/v1/tracking/:token/webhooks",
] as const;

export const linkGone = () =>
  new Problem(410, "link-gone", "Gone", "This tracking link was revoked or has expired");

// brand: the one the page was drawn for, whose colors its stylesheet is in.
export const pageHeaders = (brand: Brand | null) => {
  const style = createHash("sha256")
    .update(styleText(brand ? colorsOf(brand) : undefined))
    .digest("base64");
  return {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-robots-tag": "noindex, nofollow",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "content-security-policy": `default-src 'none'; img-src 'self'; style-src 'sha256-${style}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
  };
};
const pageCarrier = (brand: Brand) => ({ ...carrierOf(brand), colors: colorsOf(brand) });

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
      updateTypes: l.kind === "email" ? ((l.updateTypes as LinkRow["updateTypes"]) ?? null) : null,
      signedUpFrom: l.sourceLinkId,
      confirmed: l.confirmHash === null,
      positionMinutes: l.positionMinutes,
    }));
  }

  async function loadTrackingOf(db: Pick<Db, "select">, loadId: string) {
    const s = await loadSwitches(db, loadId);
    return {
      enabled: s.enabled,
      precise: s.precise,
      links: await presentLinks(db, loadId, await listLinks(db, loadId)),
      webhooks: (await listLoadWebhooks(db, loadId)).map((h) => ({
        ...presentHook(h),
        signedUpFrom: h.sourceLinkId,
      })),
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
      if (link.confirmHash !== null)
        throw conflict("link-unconfirmed", "A page sign-up is sent nothing until its holder confirms");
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

  app.openapi(patchLinkRoute, async (c) => {
    const params = c.req.valid("param");
    const patch = c.req.valid("json") as z.infer<typeof LinkPatch>;
    const { body } = await write(c, SCOPE.loadsWrite, "PATCH", 200, async (tx) => {
      const row = await lockedLoad(tx, params.id);
      const linkId = idOf(params.linkId);
      const link = linkId ? await findLink(tx, row.id, linkId) : undefined;
      if (!link) throw notFound("No such link on this load");
      if (link.kind !== "email") throw conflict("link-not-email", "Only an email link has email choices");
      const updated = await setLinkPreferences(tx, link.id, {
        updateTypes:
          patch.updateTypes === undefined
            ? undefined
            : patch.updateTypes
              ? [...new Set(patch.updateTypes)]
              : null,
        positionMinutes: patch.positionMinutes,
      });
      return (await presentLinks(tx, row.id, [updated]))[0];
    });
    return c.json(body as z.infer<typeof Link>, 200);
  });

  const allow = () => ({
    allowHttp: deps.config.notifications.webhookAllowHttp,
    allowedCidrs: deps.config.notifications.webhookAllowedCidrs,
  });
  const checkUrl = async (url: string) => {
    try {
      await resolveTarget(url, allow());
    } catch (err) {
      if (err instanceof WebhookTargetError) throw badInput(`url: ${err.message}`);
      throw err;
    }
  };
  const presentHook = (h: TrackingWebhookRow) => ({
    id: h.id,
    url: h.url,
    description: h.description,
    types: (h.types as z.infer<typeof WebhookOut>["types"]) ?? null,
    positionMinutes: h.positionMinutes,
    status: h.status,
    disabledReason: h.disabledReason,
    lastSuccessAt: iso(h.lastSuccessAt),
    failedInRow: h.failedInRow,
    createdAt: h.createdAt.toISOString(),
  });
  const presentDelivery = (d: TrackingDeliveryRow) => ({
    id: d.id,
    type: d.type,
    loadId: d.loadId,
    status: d.status as "pending" | "succeeded" | "failed" | "skipped",
    attempts: d.attempts,
    lastStatusCode: d.lastStatusCode,
    lastError: d.lastError,
    createdAt: d.createdAt.toISOString(),
    finishedAt: iso(d.finishedAt),
  });
  const hookOf = async (db: Pick<Db, "select">, params: { id: string; webhookId: string }) => {
    const row = await customerOf(db, params.id);
    const hookId = idOf(params.webhookId);
    const hook = hookId ? await findTrackingWebhook(db, row.id, hookId) : undefined;
    if (!hook) throw notFound("No such webhook on this customer");
    return hook;
  };
  // A secret-bearing write: no Idempotency-Key, the caller's authority now.
  async function secretWrite<T>(
    c: Context<PrincipalEnv>,
    run: (tx: Tx, actor: ReturnType<typeof caller>) => Promise<T>,
  ) {
    const p = caller(c);
    const authority = authorityFor(deps, c, p, SCOPE.customersWrite);
    return deps.db.transaction(async (tx) => run(tx, await authority.current(tx)), authority.config);
  }

  app.openapi(listHooksRoute, async (c) => {
    caller(c);
    const row = await customerOf(deps.db, c.req.valid("param").id);
    return c.json({ items: (await listTrackingWebhooks(deps.db, row.id)).map(presentHook) }, 200);
  });

  app.openapi(createHookRoute, async (c) => {
    const input = c.req.valid("json") as z.infer<typeof WebhookIn>;
    await checkUrl(input.url);
    const out = await secretWrite(c, async (tx, actor) => {
      const row = await customerOf(tx, c.req.valid("param").id);
      const hook = await createTrackingWebhook(tx, actor, row.id, {
        url: input.url,
        description: input.description?.trim() || null,
        types: input.types ? [...new Set(input.types)] : null,
        positionMinutes: input.positionMinutes ?? null,
      });
      return { ...presentHook(hook), secret: hook.secret };
    });
    return c.json(out, 201);
  });

  app.openapi(patchHookRoute, async (c) => {
    const patch = c.req.valid("json") as z.infer<typeof WebhookPatch>;
    if (patch.url !== undefined) await checkUrl(patch.url);
    const out = await secretWrite(c, async (tx) => {
      const hook = await hookOf(tx, c.req.valid("param"));
      const updated = await updateTrackingWebhook(tx, hook, {
        url: patch.url,
        description: patch.description === undefined ? undefined : patch.description?.trim() || null,
        types: patch.types === undefined ? undefined : patch.types ? [...new Set(patch.types)] : null,
        positionMinutes: patch.positionMinutes,
        enabled: patch.enabled,
      });
      return presentHook(updated);
    });
    return c.json(out, 200);
  });

  app.openapi(deleteHookRoute, async (c) => {
    await secretWrite(c, async (tx) => deleteTrackingWebhook(tx, await hookOf(tx, c.req.valid("param"))));
    return c.body(null, 204);
  });

  app.openapi(rotateHookRoute, async (c) => {
    const out = await secretWrite(c, async (tx) => {
      const hook = await rotateTrackingSecret(tx, await hookOf(tx, c.req.valid("param")));
      return { ...presentHook(hook), secret: hook.secret };
    });
    return c.json(out, 200);
  });

  app.openapi(hookDeliveriesRoute, async (c) => {
    caller(c);
    const hook = await hookOf(deps.db, c.req.valid("param"));
    const { limit, cursor } = c.req.valid("query");
    const rows = await listTrackingDeliveries(
      deps.db,
      hook.id,
      limit,
      cursor ? decodeIdCursor(cursor).id : undefined,
    );
    const items = rows.slice(0, limit);
    const last = items.at(-1);
    return c.json(
      {
        items: items.map(presentDelivery),
        nextCursor: rows.length > limit && last ? encodeCursor({ id: last.id }) : null,
      },
      200,
    );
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
    if (r.kind === "gone") throw linkGone();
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
    if (r.kind === "unknown") return c.body(gonePage(null, "unknown"), 404, pageHeaders(null));
    if (r.kind === "gone") return c.body(gonePage(pageCarrier(brand), "gone"), 410, pageHeaders(brand));
    await noteOpen(deps.db, r.link.id);
    if (r.kind === "paused")
      return c.body(pausedPage({ carrier: pageCarrier(brand) }), 200, pageHeaders(brand));
    const view = await trackingView(deps.db, r.link.loadId, brand, r.precise);
    if (!view) return c.body(gonePage(null, "unknown"), 404, pageHeaders(null));
    return c.body(
      trackingPage({ ...view, carrier: pageCarrier(brand) }, `/track/${c.req.param("token")}/updates`),
      200,
      pageHeaders(brand),
    );
  });

  // One-click unsubscribe (RFC 8058): a mail app POSTs
  // List-Unsubscribe=One-Click; a person gets a page with a button. Works for
  // a revoked or expired link too.
  classifyRoute({ method: "get", path: "/track/{token}/unsubscribe" }, { kind: "public" });
  classifyRoute({ method: "post", path: "/track/{token}/unsubscribe" }, { kind: "public" });
  app.get(`${TRACKING_PAGE_PATH}/unsubscribe`, async (c) => {
    const token = c.req.param("token");
    const link = await linkByToken(deps.db, token);
    if (link?.kind !== "email") return c.body(gonePage(null, "unknown"), 404, pageHeaders(null));
    const brand = await getBrand(deps.db);
    return c.body(
      unsubscribePage(pageCarrier(brand), link.unsubscribedAt !== null, `/track/${token}/unsubscribe`),
      200,
      pageHeaders(brand),
    );
  });
  app.post(`${TRACKING_PAGE_PATH}/unsubscribe`, async (c) => {
    const link = await linkByToken(deps.db, c.req.param("token"));
    if (link?.kind !== "email") return c.body(gonePage(null, "unknown"), 404, pageHeaders(null));
    await unsubscribe(deps.db, link.id);
    const brand = await getBrand(deps.db);
    return c.body(unsubscribePage(pageCarrier(brand), true, ""), 200, pageHeaders(brand));
  });

  // ---- sign-up on the page (src/tracking/signup.ts) ----

  const pageOrigin = () => new URL(deps.config.publicBaseUrl).origin;
  const refuseForeign = (c: Context) => {
    if (foreignOrigin(c.req.raw.headers, [pageOrigin()]))
      throw new Problem(403, "forbidden", "Forbidden", "A page on another site may not sign up for updates");
  };
  // The link a sign-up is made from: active only.
  async function activeSource(token: string): Promise<LinkRow> {
    const r = await resolve(token);
    if (r.kind === "unknown") throw notFound("No such tracking link");
    if (r.kind === "gone") throw linkGone();
    if (r.kind === "paused") throw conflict("link-paused", "Tracking is paused for this load");
    return r.link;
  }
  const offers = async () => ({
    email: await emailAvailable(deps.db, deps.config),
    // A demo sends none (src/demo/gate.ts).
    webhook: deps.config.notifications.webhooks && !(await demoNow(deps.db)),
  });
  const presentSignupHook = (h: TrackingWebhookRow) => ({
    id: h.id,
    url: h.url,
    types: (h.types as z.infer<typeof SignupWebhookOut>["types"]) ?? null,
    positionMinutes: h.positionMinutes,
    status: "pending" as const,
    secret: h.secret,
  });
  const hookInput = (input: z.infer<typeof SignupWebhookIn>) => ({
    url: input.url.trim(),
    types: input.types ? [...new Set(input.types)] : null,
    positionMinutes: input.positionMinutes ?? null,
  });

  app.openapi(deleteLoadHookRoute, async (c) => {
    const { body } = await write(c, SCOPE.loadsWrite, "DELETE", 204, async (tx) => {
      const params = c.req.valid("param");
      const row = await lockedLoad(tx, params.id);
      const id = idOf(params.webhookId);
      const hook = id ? (await listLoadWebhooks(tx, row.id)).find((h) => h.id === id) : undefined;
      if (!hook) throw notFound("No such webhook on this load");
      await deleteTrackingWebhook(tx, hook);
      return null;
    });
    void body;
    return c.body(null, 204);
  });

  app.openapi(publicSubscribeRoute, async (c) => {
    refuseForeign(c);
    const source = await activeSource(c.req.valid("param").token);
    await signUpEmail(deps, source, (c.req.valid("json") as z.infer<typeof SubscriptionIn>).email);
    deps.jobs?.wake();
    return c.json({ status: "confirmation-sent" as const }, 202);
  });

  app.openapi(publicWebhookRoute, async (c) => {
    refuseForeign(c);
    const source = await activeSource(c.req.valid("param").token);
    const hook = await signUpWebhook(
      deps,
      source,
      hookInput(c.req.valid("json") as z.infer<typeof SignupWebhookIn>),
    );
    return c.json(presentSignupHook(hook), 201);
  });

  // The page versions: the same, as forms.
  const page = (
    c: Context,
    body: string,
    brand: Brand | null,
    status: 200 | 400 | 403 | 404 | 409 | 410 = 200,
  ) => c.body(body, status, pageHeaders(brand));
  async function updatesFor(c: Context, token: string, error?: string, status: 200 | 400 | 409 = 200) {
    const r = await resolve(token);
    const brand = await getBrand(deps.db);
    if (r.kind === "unknown") return page(c, gonePage(null, "unknown"), null, 404);
    if (r.kind === "gone") return page(c, gonePage(pageCarrier(brand), "gone"), brand, 410);
    if (r.kind === "paused") return page(c, pausedPage({ carrier: pageCarrier(brand) }), brand);
    const record = await findLoad(deps.db, r.link.loadId);
    if (!record) return page(c, gonePage(null, "unknown"), null, 404);
    const o = await offers();
    return page(
      c,
      updatesPage(pageCarrier(brand), record.loadNumber, {
        email: o.email ? `/track/${token}/updates/email` : null,
        webhook: o.webhook ? `/track/${token}/updates/webhook` : null,
        back: `/track/${token}`,
        ...(error ? { error } : {}),
      }),
      brand,
      status,
    );
  }
  // A refusal on a form post: the form again with the reason.
  async function formPost(c: Context, run: (token: string) => Promise<Response>) {
    const token = c.req.param("token") as string;
    try {
      refuseForeign(c);
      return await run(token);
    } catch (err) {
      if (!(err instanceof Problem)) throw err;
      if (err.status === 403) return page(c, gonePage(null, "unknown"), null, 403);
      if (err.status === 404 || err.status === 410) return updatesFor(c, token);
      return updatesFor(c, token, err.detail ?? err.title, err.status === 400 ? 400 : 409);
    }
  }
  const field = async (c: Context, name: string) => {
    const form = await c.req.parseBody();
    const v = form[name];
    return typeof v === "string" ? v : "";
  };

  classifyRoute({ method: "get", path: "/track/{token}/updates" }, { kind: "public" });
  app.get(`${TRACKING_PAGE_PATH}/updates`, (c) => updatesFor(c, c.req.param("token")));

  classifyRoute({ method: "post", path: "/track/{token}/updates/email" }, { kind: "public" });
  app.post(`${TRACKING_PAGE_PATH}/updates/email`, (c) =>
    formPost(c, async (token) => {
      const source = await activeSource(token);
      await signUpEmail(deps, source, await field(c, "email"));
      deps.jobs?.wake();
      const brand = await getBrand(deps.db);
      return page(c, checkEmailPage(pageCarrier(brand), `/track/${token}`), brand);
    }),
  );

  classifyRoute({ method: "post", path: "/track/{token}/updates/webhook" }, { kind: "public" });
  app.post(`${TRACKING_PAGE_PATH}/updates/webhook`, (c) =>
    formPost(c, async (token) => {
      const source = await activeSource(token);
      const hook = await signUpWebhook(deps, source, hookInput({ url: await field(c, "url") }));
      const brand = await getBrand(deps.db);
      return page(c, webhookPendingPage(pageCarrier(brand), hook.secret, `/track/${token}`), brand);
    }),
  );

  // Confirming takes a POST, so a mail scanner that opens the link confirms nothing.
  classifyRoute({ method: "get", path: "/track/{token}/confirm/{code}" }, { kind: "public" });
  classifyRoute({ method: "post", path: "/track/{token}/confirm/{code}" }, { kind: "public" });
  app.get(`${TRACKING_PAGE_PATH}/confirm/:code`, async (c) => {
    const brand = await getBrand(deps.db);
    const link = await linkByToken(deps.db, c.req.param("token"));
    if (!link || link.confirmHash === null || !CODE_PATTERN.test(c.req.param("code")))
      return page(c, confirmFailedPage(pageCarrier(brand)), brand, 404);
    return page(c, confirmPage(pageCarrier(brand), c.req.path), brand);
  });
  app.post(`${TRACKING_PAGE_PATH}/confirm/:code`, async (c) => {
    if (foreignOrigin(c.req.raw.headers, [pageOrigin()]))
      return page(c, gonePage(null, "unknown"), null, 403);
    const brand = await getBrand(deps.db);
    const link = await linkByToken(deps.db, c.req.param("token"));
    if (!link || !(await confirmEmail(deps.db, link, c.req.param("code"))))
      return page(c, confirmFailedPage(pageCarrier(brand)), brand, 404);
    return page(c, confirmPage(pageCarrier(brand), null), brand);
  });
}
