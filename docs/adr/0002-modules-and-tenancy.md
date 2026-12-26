# ADR-0002: Modules, Tenancy and the Open Core

- **Status:** Accepted (approved by Jim, 2026-12-14)
- **Date:** 2026-12-14
- **Scope:** how OllieFMS is split into an open core and premium modules, how modules plug in, how one server serves many tenants, and the licence that allows it.

## 1. Context

OllieFMS is to be sold as a hosted service (OllieFMS.com) while the server stays open source and self-hostable. The plan is an open core that a carrier can run on its own, plus modules, some proprietary, that replace or extend what the core does, sold by OG Holdings US, Inc. and by other publishers through a marketplace.

The server today is one process for one fleet: every scope, role, notification type, route, job and migration is listed in the core by hand, and `Config`, the database pool, the event LISTEN connection, the job runner and the rate limiter are process-wide. Some pieces are already swappable: the identity provider (built-in or external OIDC, ADR-0001), the blob store (filesystem or S3) and the geocoder providers.

## 2. Decision

1. **The core owns the whole API.** Every feature route is defined in the open core, so any client (the SDK, the tablet app, a partner app) works against any OllieFMS server whatever modules it runs. A module changes what happens behind a route, never the route or its shapes. One SDK serves every server.
2. **The open core is a complete carrier TMS with no integrations.** Integrations with other systems, and enhanced versions of core features, are premium modules (section 6).
3. **Modules are backends behind domain contracts.** Each feature area has a backend interface in the core with a complete built-in implementation. A module may provide a backend, jobs, event subscriptions, its own tables, settings and a connect flow; it adds no feature routes (section 4).
4. **The core keeps the canonical record.** A swapped backend never answers reads live from an outside system; the core stores every record, enforces policy, writes events and serves reads, and the module syncs with the outside system through the outbox (section 4).
5. **One horizontally scaled process serves many tenants.** Tenant data shares a database, separated by `tenant_id` and Postgres row-level security; a dedicated database per tenant is a premium tier. A self-hosted server is the same code with one fixed tenant (section 5).
6. **Postgres only.** No SQLite and no database abstraction beyond Drizzle: the server depends on LISTEN/NOTIFY, `SKIP LOCKED`, advisory locks, pg_trgm, pgvector, append-only triggers and, now, row-level security.
7. **Licence: AGPL-3.0 with the OllieFMS Module Exception**, owned by OG Holdings US, Inc., with a contributor licence agreement (`COPYRIGHT`, `LICENSE-MODULE-EXCEPTION.md`, `docs/legal/`). Proprietary modules use the OllieFMS Proprietary License.

## 3. Extension tiers

| Tier | What | Examples | Runs |
|---|---|---|---|
| 1. Providers | Infrastructure behind an interface, chosen by setting | Blob store, geocoder, identity provider, outbound email, push | In process |
| 2. Modules | Backends for a feature area, loaded from `OLLIE_MODULES`, enabled per tenant | QuickBooks Online as the accounting backend, Motive positions, EDI tenders and invoices | In process |
| 3. External apps | API clients: a service principal or an OAuth app a tenant installs | A seller's hosted module, a custom PWA, customer scripts | Out of process |

## 4. Modules and backend contracts

**Module.** An npm package exporting `defineModule({...})` against `@olliefms/module-api` (Apache-2.0), the only part of the server a module may import, enforced by lint as `src/idp` is today. Its manifest names the module, publisher, version, licence, the `coreApi` range it supports (a module API version separate from the app version), the backends it provides, and the scopes it adds or needs; it is signed so the loader can refuse a tampered package. A module may also declare jobs, event subscriptions, notification types and event kinds, its own tables in its own Postgres schema with its own migrations (foreign keys into core tables, never the reverse), a settings schema (JSON Schema) and a connect flow (OAuth to the outside system). Boot fails when two modules enabled for one tenant claim the same backend, or when a name collides.

**Generic module routes.** Settings, connection status and connect flows are served by core routes (`/v1/modules`, `/v1/modules/{name}/settings`, `/v1/modules/{name}/connect`), so configuration looks the same from every client too. `/v1/system` lists, per tenant, each feature area's backend and the optional behaviours it supports.

**Backend contracts.** Feature areas get backend interfaces as they are built or touched, starting with position sources, pay calculation, invoice delivery, expenses and accounting. For every contract:

1. the core stores the canonical record in Postgres and serves every read from it;
2. on a write the core calls the backend inside the transaction to validate and compute, then records the result and the event;
3. anything that talks to the outside world runs after commit as a job from the outbox, with retries, and its status (`synced`, `pending`, `failed` with a reason) is a field on the record;
4. changes made on the other side come back through the backend's sync job as ordinary core writes, with events.

Each contract ships a conformance suite: the core's API tests for that feature, run against a backend. A module must pass it to be certified.

**Consequence.** A feature a premium backend offers must first exist as a core route with a working built-in backend. Accounting is the main case: the core needs its own accounts, payments, receivables and payables before QuickBooks can be a drop-in backend.

## 5. Tenancy

The hosted service is a pool of identical, stateless instances behind a load balancer; any request for any tenant can reach any instance.

| Layout | Use |
|---|---|
| Shared database, `tenant_id` on every row, row-level security | Default for hosted tenants; tenants spread over a few database clusters as they grow |
| Dedicated database for one tenant | Premium tier: large fleets, compliance asks, modules not certified for the shared pool |
| Self-hosted | One database, one fixed tenant |

A database per tenant was rejected for the shared pool: every instance would hold a pool, a LISTEN connection and a job poller per tenant, and every migration would run once per tenant.

The core gets, in the open: a `TenantProvider` resolved before authentication (the open default returns the one tenant; the hosted one resolves the host name, answers an unknown host with a 404 that reveals nothing, and sends the bare domain to the marketing site); `tenant_id` in every table and every per-tenant unique constraint, with RLS policies and `SET LOCAL app.tenant_id` at the start of every transaction, and a check that new tables have both; instance settings (environment) split from tenant settings (stored); per-tenant advisory locks in place of global ones such as `EVENTS_WRITE_LOCK`; `tenant_id` on jobs with fair claiming across tenants; tenant filtering on the event and notification streams over one LISTEN per instance; rate-limit state shared between instances; one issuer and signing key per tenant in the built-in identity provider, and external OIDC as a per-tenant setting. Process-wide registries stay process-wide; which modules a tenant may use is checked per request. (Phase 2 decisions, 2026-12-16: the built-in identity provider is one issuer per tenant, at the tenant's base URL; an external OIDC issuer stays per instance until a tenant needs its own; the tenant is set per connection checkout rather than per transaction, since not every query runs in one.)

## 6. Open core and premium modules

| Area | Open core | Premium modules |
|---|---|---|
| Settlements | Driver settlements, percentage, hourly and flat pay, supplemental invoices, short pays, summary invoices | Payroll exports; an advanced pay-rule engine |
| Driver bonuses | Bonus programs, scores, approval, the driver safety record, and measures typed in or sent through the API (owner's decision, 2026-12-26) | Automatic feeds from cameras, ELDs and fuel cards |
| Factoring | Notice of assignment, remit-to, send-to-factor and no-buy flags, factored payments | Schedule submission to factoring companies |
| Invoice delivery | Email with required documents; portal uploads recorded by hand | EDI 210; accounting sync |
| EDI | Only the contracts it plugs into | 204 and 990, 214, 210, 997, partner mappings, VAN connections; custom mapping as a service |
| Tracking | Positions from the OllieFMS tablet app and devices; broker tracking links, email and webhook updates | ELD and telematics pulls; visibility networks |
| Expenses | Ledger, receipts, review, pay effects | Fuel card imports |
| Accounting | Built-in accounting behind the same API | QuickBooks Online, Xero and others as the backend |
| Hours of service | Hours entered by hand, carried on by breaks and rests estimated from the truck's positions (2026-12-24); trip planning of breaks, resets and hours left on arrival | Live ELD clocks into the same planner; violation alerts; reassignment suggestions |
| Geocoding | US Census, Nominatim | Commercial providers |
| Drive times | The routing service's own time to the next stop, without traffic (owner's decision, 2026-12-23) | Live traffic; predictive alerts |
| Sign-in | A company's own OpenID Connect server, in every plan (owner's decision, 2026-12-24) | |
| Late trips | Trips that are certain to be late: past due, by the ETA or the hours entered, or out of reach even for a fully rested driver (owner's decision, 2026-12-24) | Trips likely to be late, by live traffic, live ELD hours or prediction |
| IFTA boundaries | Public domain lines (US Census, Natural Earth) | Exact Canadian provincial lines (Statistics Canada, 2026-12-22) |
| Hosting | Single tenant, self-hosted | Multi-tenant hosting, dedicated databases, custom domains, support |

## 7. Licensing

Under plain AGPL a third-party proprietary module that loads into the server process would be a work based on the server (the FSF's reading of plugins), so the core carries an additional permission under AGPL section 7, the OllieFMS Module Exception: modules that use only the designated module interface may carry any licence, while the server and every change to it stay AGPL, network clause included. LGPL, as Odoo chose, was rejected because it would let a host keep changes to the core private. A contributor licence agreement keeps OG Holdings US, Inc. able to maintain the exception and offer commercial terms; no outside contribution merges without it. `docs/legal/MODULE-INTERFACE.md` designates the interface; it designates nothing until the module host ships.

## 8. Marketplace and module trust

This is a deployment policy for OllieFMS.com rather than a rule the code enforces: in a shared process every module can read every tenant's data, so only certified modules (reviewed, signed, publisher agreement) run in the shared pool. Uncertified modules run on a dedicated instance or a self-hosted server; hosted modules are Tier 3 apps. The core supports this with per-tenant enabling and signed manifests.

## 9. Plan

0. Licence and decisions (this ADR, the module exception, the CLA).
1. Module host (ROADMAP "Module host"). Signed manifests move to phase 5 (decision M4, 2026-12-15): until then the deployer's `OLLIE_MODULES` list is the trust decision.
2. Tenant-aware core (ROADMAP "Tenant-aware core"), before more domain tables are added.
3. Backend contracts, one feature area at a time as each is built or touched.
4. Integration surface: system-level event subscriptions, `external_refs` on core records, encrypted per-tenant integration credentials, per-tenant OAuth app install.
5. Release engineering and the marketplace: module API semver, signed packages, a private CI job building the commercial composition against each core release candidate, a security backport policy, certification and the publisher agreement.
6. The hosted service, in private repositories: the multi-tenant `TenantProvider`, control plane, billing, edge TLS, the dedicated-database tier, and an importer from self-hosted installs.
7. The first premium modules.

Expenses (PR #53) merges before phase 1; accounting later adds posting to it rather than replacing it. The downstream Oberon fork is retired once Oberon runs on the hosted service.
