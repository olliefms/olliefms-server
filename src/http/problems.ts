import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ZodIssue } from "zod";
import type { InvalidTokenReason } from "../core/auth/issuer.js";
import { toWire } from "../core/auth/prefix.js";
import type { Scope } from "../core/auth/scopes.js";
import { queryTimeLimit } from "../db/timeLimit.js";
import { bearerChallenge } from "./challenges.js";
import { pgErrorOf, QUERY_CANCELED } from "./fields.js";

const BASE = "https://olliefms.org/problems/";

// Slugs are kebab-case, except the identity-provider and RFC 6750 problem types
// (invalid_token, insufficient_scope, dependency_unavailable,
// principal_not_provisioned, principal_disabled, principal_ambiguous) and the
// principal admin refusals (cannot_disable_self, last_owner). Those are
// snake_case: they are the error contract, and the RFC 6750 codes also appear in
// WWW-Authenticate.

// resourceMetadata is the URL of the protected-resource document, set by the
// credential resolver while that document is served.
type ChallengeEnv = { Variables: { resourceMetadata?: string } };

// The one place a WWW-Authenticate header is made, chosen by problem type. A
// type not listed here has no challenge.
function challengeFor(problem: Problem, resourceMetadata: string | undefined): string | null {
  const metadata = ["resource_metadata", resourceMetadata] as const;
  switch (problem.slug) {
    // No error parameter: nothing usable was presented (RFC 6750 §3.1).
    case "unauthenticated":
      return bearerChallenge([metadata]);
    case "invalid_token":
      return bearerChallenge([["error", problem.slug], ["error_description", problem.detail], metadata]);
    case "insufficient_scope":
      return bearerChallenge([
        ["error", problem.slug],
        ["scope", String(problem.extra.requiredScope)],
        metadata,
      ]);
    default:
      return null;
  }
}

export class Problem extends Error {
  constructor(
    public readonly status: number,
    public readonly slug: string,
    public readonly title: string,
    public readonly detail?: string,
    public readonly extra: Record<string, unknown> = {},
    // Response headers that go with this problem, such as Retry-After.
    // WWW-Authenticate is not one: respond adds it.
    public readonly headers: Record<string, string> = {},
  ) {
    super(detail ?? title);
  }
  get type() {
    return BASE + this.slug;
  }
  toBody() {
    return {
      type: this.type,
      title: this.title,
      status: this.status,
      ...(this.detail ? { detail: this.detail } : {}),
      ...this.extra,
    };
  }
  // The problem as a response outside a handler, for a problem type that has
  // no challenge (the per-network limiter's refusal, before any resolver).
  toResponse(): Response {
    if (challengeFor(this, undefined) !== null) throw new Error(`${this.slug} needs respond(c)`);
    return new Response(JSON.stringify(this.toBody()), {
      status: this.status,
      headers: { ...this.headers, "content-type": "application/problem+json" },
    });
  }
  respond(c: Context) {
    const challenge = challengeFor(this, (c as Context<ChallengeEnv>).get("resourceMetadata"));
    return c.body(JSON.stringify(this.toBody()), this.status as 400, {
      ...this.headers,
      ...(challenge ? { "www-authenticate": challenge } : {}),
      "content-type": "application/problem+json",
    });
  }
}

export const notFound = (detail?: string) => new Problem(404, "not-found", "Not Found", detail);
// No credential, or none this server can use, on a route that needs a caller.
export const unauthenticated = (detail?: string) =>
  new Problem(401, "unauthenticated", "Unauthenticated", detail);
// A password or device secret that is wrong, on a route that takes one in its
// body. Not a bearer credential, so it has a type of its own and no challenge.
export const credentialsRejected = (detail: string) =>
  new Problem(401, "unauthorized", "Unauthorized", detail);
export const forbidden = (detail?: string) => new Problem(403, "forbidden", "Forbidden", detail);
// A presented access token that is not good. description is one of the
// verifier's fixed strings and never quotes the token. RFC 6750 §3.1.
export const invalidToken = (description: InvalidTokenReason) =>
  new Problem(401, "invalid_token", "Invalid Token", description);
// A good credential without a scope the request needs. alsoAccepted is the
// route's own list of other scopes that would do, never worked out from names.
export const insufficientScope = (required: Scope, prefix: string, alsoAccepted: readonly Scope[] = []) => {
  const requiredScope = toWire(required, prefix);
  return new Problem(403, "insufficient_scope", "Forbidden", `Requires scope ${requiredScope}`, {
    requiredScope,
    ...(alsoAccepted.length > 0 ? { alsoAccepted: alsoAccepted.map((s) => toWire(s, prefix)) } : {}),
  });
};
// The issuer's keys could not be had, so a token could not be judged. Clients
// keep their tokens and retry.
export const dependencyUnavailable = (retryAfterSeconds: number) =>
  new Problem(
    503,
    "dependency_unavailable",
    "Service Unavailable",
    "The identity provider's signing keys are unavailable",
    {},
    { "retry-after": String(retryAfterSeconds) },
  );
// A good token for an identity with no principal here.
export const principalNotProvisioned = () =>
  new Problem(403, "principal_not_provisioned", "Forbidden", "No principal is registered for this identity");
// A good token for an identity with no principal here, which linking by
// verified email could not judge: the provider's userinfo endpoint answered 401
// or 403. Nothing was written.
export const userinfoRefused = () =>
  new Problem(
    403,
    "principal_not_provisioned",
    "Forbidden",
    "No principal is registered for this identity, and the identity provider refused to describe the user " +
      "with this token",
  );
// The identity provider's userinfo endpoint did not answer, and linking a new
// subject by verified email needed it. Nothing was written.
export const USERINFO_RETRY_AFTER_SECONDS = 10;
export const userinfoUnavailable = () =>
  new Problem(
    503,
    "dependency_unavailable",
    "Service Unavailable",
    "The identity provider's userinfo endpoint is unavailable",
    {},
    { "retry-after": String(USERINFO_RETRY_AFTER_SECONDS) },
  );
// A good token for a new identity whose verified email matches more than one
// principal here, so none was linked. An operator links it with the CLI.
export const principalAmbiguous = () =>
  new Problem(
    403,
    "principal_ambiguous",
    "Forbidden",
    "More than one principal matches this identity's verified email; an administrator must link it",
  );
// A good token for a principal that is disabled here.
export const principalDisabled = () =>
  new Problem(403, "principal_disabled", "Forbidden", "This principal is disabled");
export const cannotDisableSelf = () =>
  new Problem(409, "cannot_disable_self", "Conflict", "A principal cannot disable itself");
export const lastOwner = () =>
  new Problem(
    409,
    "last_owner",
    "Conflict",
    "That would disable the last active owner. First give another user the owner role with the " +
      "olliefms CLI on the server host: `olliefms user role add <user> owner`",
  );
// A revoked device stays revoked: its secret cannot be rotated and its
// principal cannot be enabled. Enrol a new device instead.
export const deviceRevoked = () =>
  new Problem(409, "device-revoked", "Conflict", "The device is revoked; enrol a new one");
// A truck's tablet asked for something its company's choices leave off (any one
// of features would allow it). Not insufficient_scope: the tablet's bearer is
// good, and what it was refused can be switched on without pairing it again.
export const tabletFeatureOff = (features: readonly string[]) =>
  new Problem(
    403,
    "tablet-feature-off",
    "Forbidden",
    "Your company has switched this off for this truck's tablet",
    { features },
  );
// A write to a feature the company switched off (src/features/). An owner can
// switch it on again, and nothing was lost meanwhile.
export const featureOff = (feature: string) =>
  new Problem(
    403,
    "feature-off",
    "Feature Off",
    `Your company has switched ${feature} off. Its records can still be read; an administrator can switch it on again.`,
    { feature },
  );
// A list's query reached LIST_TIMEOUT_SECONDS. Not a 503 or 504, which clients
// send again by themselves: the same request would only take as long again.
export const listTooSlow = () =>
  new Problem(
    422,
    "list-too-slow",
    "List Too Slow",
    "This list took too long to read. Narrow it with a filter or a shorter time span, or leave out total or sort.",
  );
export const internalError = () => new Problem(500, "internal", "Internal Server Error");
export const conflict = (detail: string, extra?: Record<string, unknown>) =>
  new Problem(409, "conflict", "Conflict", detail, extra);
// Domain conflicts, each with a type of its own so a client can tell them apart.
export const nameTaken = (detail: string) => new Problem(409, "name-taken", "Conflict", detail);
export const defaultTerminal = (detail: string) => new Problem(409, "default-terminal", "Conflict", detail);
export const facilityInUse = (detail = "Something still refers to this facility; archive it instead") =>
  new Problem(409, "facility-in-use", "Conflict", detail);
export const timezoneMismatch = (detail: string) => new Problem(409, "timezone-mismatch", "Conflict", detail);
export const facilityUnavailable = (detail: string) =>
  new Problem(409, "facility-unavailable", "Conflict", detail);
export const terminalInUse = (detail: string) => new Problem(409, "terminal-in-use", "Conflict", detail);
export const fleetInUse = (detail: string) => new Problem(409, "fleet-in-use", "Conflict", detail);
export const fleetUnavailable = (detail: string) => new Problem(409, "fleet-unavailable", "Conflict", detail);
export const payPlanInUse = (detail: string) => new Problem(409, "pay-plan-in-use", "Conflict", detail);
export const payPlanUnavailable = (detail: string) =>
  new Problem(409, "pay-plan-unavailable", "Conflict", detail);
// A program from before pay plans sets pay on a terminal whose plan others are on.
export const payPlansInUse = (detail: string) => new Problem(409, "pay-plans-in-use", "Conflict", detail);
export const terminalUnavailable = (detail: string) =>
  new Problem(409, "terminal-unavailable", "Conflict", detail);
// A driver, truck or trailer that has history (a seat, a hitch, later a trip)
// or is in use now. Archive it instead, or end what it is in first.
export const driverInUse = (detail: string) => new Problem(409, "driver-in-use", "Conflict", detail);
export const assetInUse = (detail: string) => new Problem(409, "asset-in-use", "Conflict", detail);
// A driver, truck or trailer that is missing or archived, named by a write.
export const driverUnavailable = (detail: string) =>
  new Problem(409, "driver-unavailable", "Conflict", detail);
export const assetUnavailable = (detail: string) => new Problem(409, "asset-unavailable", "Conflict", detail);
// Dispatch with a driver licence or medical card, or a truck or trailer
// inspection or registration, already run out (R25, decision N7).
export const complianceExpired = (detail: string, expired: unknown[]) =>
  new Problem(409, "compliance-expired", "Conflict", detail, { expired });
// A backdated seat or hitch change whose effective time is before a change
// already recorded for the truck, a driver or a trailer it names.
export const rosterHistoryConflict = (detail: string) =>
  new Problem(409, "roster-history-conflict", "Conflict", detail);
// A principal that cannot be linked to a driver: missing, a device, or linked
// to another driver.
export const principalUnavailable = (detail: string) =>
  new Problem(409, "principal-unavailable", "Conflict", detail);
// A customer that is missing or archived, named by a load write.
export const customerUnavailable = (detail: string) =>
  new Problem(409, "customer-unavailable", "Conflict", detail);
// Another load of the same customer that is not cancelled has this number.
export const loadNumberTaken = (detail: string) => new Problem(409, "load-number-taken", "Conflict", detail);
// An invoiced load is closed: void the invoice first.
export const loadInvoiced = (detail: string) => new Problem(409, "load-invoiced", "Conflict", detail);
// A cancelled load cannot have this done: reinstate it first.
export const loadCancelled = (detail: string) => new Problem(409, "load-cancelled", "Conflict", detail);
// A freight load is invoiced only once every delivery stop is completed on a
// trip that is not cancelled.
export const loadNotDelivered = (detail: string) =>
  new Problem(409, "load-not-delivered", "Conflict", detail);
// A load's kind is set when it is created and never changes.
export const loadKindFixed = (detail: string) => new Problem(409, "load-kind-fixed", "Conflict", detail);
// A load is invoiced only with revenue: at least one line and a total above zero.
export const loadNoRevenue = (detail: string) => new Problem(409, "load-no-revenue", "Conflict", detail);
// A TONU invoice bills the TONU fee: a tonu line, and no linehaul or fuel surcharge.
export const loadTonuLines = (detail: string) => new Problem(409, "load-tonu-lines", "Conflict", detail);
// An administrative load has no stops.
export const loadHasStops = (detail: string) => new Problem(409, "load-has-stops", "Conflict", detail);
// Another invoice, voided ones included, has this number.
export const invoiceNumberTaken = (detail: string) =>
  new Problem(409, "invoice-number-taken", "Conflict", detail);
// A void invoice is a record: it takes notes only.
export const invoiceVoid = (detail: string) => new Problem(409, "invoice-void", "Conflict", detail);
// A paid invoice is not voided: take the payment off first.
export const invoicePaid = (detail: string) => new Problem(409, "invoice-paid", "Conflict", detail);
// A trip uses the load (or this stop of it): its trip stops come off first.
export const loadOnTrip = (detail: string) => new Problem(409, "load-on-trip", "Conflict", detail);
// Another trip that is not cancelled already carries this load stop.
export const loadStopOnTrip = (detail: string) => new Problem(409, "load-stop-on-trip", "Conflict", detail);
// Another trip has this number.
export const tripNumberTaken = (detail: string) => new Problem(409, "trip-number-taken", "Conflict", detail);
// The trip is not in a state that allows this (dispatching a planned trip,
// cancelling one with freight aboard, changing a completed one).
// A trip or list of stops an hours of service plan can't be worked out for.
export const hoursPlan = (detail: string) => new Problem(409, "hours-plan", "Conflict", detail);
export const tripState = (detail: string) => new Problem(409, "trip-state", "Conflict", detail);
// Another trip follows this one, or it has history: it is kept.
export const tripInUse = (detail: string) => new Problem(409, "trip-in-use", "Conflict", detail);
// The previous trip named would make the chain loop, or is cancelled.
export const tripChain = (detail: string) => new Problem(409, "trip-chain", "Conflict", detail);
// A driver, truck or trailer is already on another dispatched or moving trip.
export const onAnotherTrip = (detail: string) => new Problem(409, "on-another-trip", "Conflict", detail);
// Stops are worked in order: an arrival waits for every earlier stop to be
// departed or skipped, and a reached stop keeps its place.
export const stopOrder = (detail: string) => new Problem(409, "stop-order", "Conflict", detail);
// A trip whose first stop has no booked appointment yet is not dispatched (R22, D4).
export const stopUnscheduled = (detail: string) => new Problem(409, "stop-unscheduled", "Conflict", detail);
// The maintenance record is not in a state that allows this (completing a
// cancelled one, putting a completed one's unit out of service).
export const maintenanceState = (detail: string) => new Problem(409, "maintenance-state", "Conflict", detail);
// Expenses or documents name the maintenance record: cancel it instead.
export const maintenanceInUse = (detail: string) =>
  new Problem(409, "maintenance-in-use", "Conflict", detail);
// A unit already in the program, or one of the wrong kind for it.
export const maintenanceUnit = (detail: string) => new Problem(409, "maintenance-unit", "Conflict", detail);
// A defect a maintenance record repairs is not closed by hand (MA6).
export const defectState = (detail: string) => new Problem(409, "defect-state", "Conflict", detail);
// A compliance record that is archived, or already renewed, takes no renewal (PI5).
export const complianceState = (detail: string) => new Problem(409, "compliance-state", "Conflict", detail);
// A lease that is archived or over, or a truck on another one those days.
export const leaseState = (detail: string) => new Problem(409, "lease-state", "Conflict", detail);
// A tip on a trip not dispatched, a stop skipped, or a visit too long ago.
export const tipState = (detail: string) => new Problem(409, "tip-state", "Conflict", detail);
// A scale ticket that is voided, weighed again already, or entered before (SC6, SC9, SC10).
export const scaleTicketState = (detail: string) =>
  new Problem(409, "scale-ticket-state", "Conflict", detail);
export const scaleTicketExists = (detail: string) =>
  new Problem(409, "scale-ticket-exists", "Conflict", detail);
export const iftaState = (detail: string) => new Problem(409, "ifta-state", "Conflict", detail);
// The books are not open yet (AC1); a closed month, a control account and the like (AC6, AC9).
export const booksNotOpen = () =>
  new Problem(409, "books-not-open", "Conflict", "Open the books first (POST /v1/accounting/books)");
export const accountingState = (detail: string, extra?: Record<string, unknown>) =>
  new Problem(409, "accounting-state", "Conflict", detail, extra);
// With Retry-After when the wait is known (the per-network limiter's refusal).
export const tooManyRequests = (detail?: string, retryAfterSeconds?: number) =>
  new Problem(
    429,
    "too-many-requests",
    "Too Many Requests",
    detail,
    {},
    retryAfterSeconds === undefined ? {} : { "retry-after": String(retryAfterSeconds) },
  );
export const idempotencyMismatch = (detail?: string) =>
  new Problem(
    422,
    "idempotency-mismatch",
    "Idempotency Key Reused",
    detail ?? "This key was used for a different request",
  );
export const idempotencyInProgress = (detail?: string) =>
  new Problem(
    409,
    "idempotency-in-progress",
    "Idempotency Key In Progress",
    detail ?? "A request with this key is still running",
  );
export const validation = (issues: ZodIssue[]) =>
  new Problem(400, "validation", "Validation Failed", "One or more fields are invalid", {
    errors: issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  });

export function problemHandler(err: unknown, c: Context) {
  if (err instanceof Problem) return err.respond(c);
  if (err instanceof HTTPException) {
    if (err.status === 400) {
      const detail = err.message.trim() === "" ? undefined : err.message;
      return new Problem(400, "bad-request", "Bad Request", detail).respond(c);
    }
    return new Problem(err.status, "request-error", "Request Error").respond(c);
  }
  if (queryTimeLimit() !== undefined && pgErrorOf(err).code === QUERY_CANCELED)
    return listTooSlow().respond(c);
  console.error(err);
  return new Problem(500, "internal", "Internal Server Error").respond(c);
}
