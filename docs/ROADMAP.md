# Roadmap

What gets built next, in order, and where each open issue fits. The scope
catalog in `docs/adr/0001-auth.md` (section 4.2) names these items in its
"First enforced" column; this file is the plan, the ADR is the authority on
scopes. Update this file when an item merges or an issue is slotted.

Last updated 2026-12-22.

What is open core and what is a premium module is decided in
`docs/adr/0002-modules-and-tenancy.md`: the open core is a complete carrier
TMS with no integrations, and it owns every API route. Integrations with
other systems and enhanced versions of core features are premium modules
that swap the backend behind a route, never the route.

## Done

| Item | What | Merged |
|---|---|---|
| Platform | Scopes and principals, external OIDC and the built-in authorization server, admin CLI and API, truck devices, event journal and SSE, notification storage and SSE, per-network rate limiter, job runner | #21, #23 |
| R19 | Terminals and facilities, facility geocoding | #23, #24 |
| R20 | Drivers, trucks, trailers, seats and hitches, pay rates; driver declarations and self-service profile (#22) | #25 |
| R21 | Customers, loads, planned stops and revenue lines; #20's partial-update rule | #30 |
| R22 | Trips and trip stops (actuals, ETA, skips, labels), dispatch, TONU, completion, chained auto-dispatch and trip pay; freight loads invoiceable once every delivery stop is completed; `loads:read:self`; #20's stop editing; review D1 (pay frozen at dispatch) and D4 (stops before the appointment is booked); the trips review's detention, cancelled-trip and TONU pay rules | #32 |
| R23 | Positions in their own table (batches, repeats ignored, retention), check calls (a log, ETA written to the stop), automatic arrival and departure at a facility geofence where a person's time always wins, running-late on stops; review D7's geofence radius and provisional time zone from the state; #19's positions outside the journal | #37 |
| R24 | Documents and the blob store (local disk or S3-compatible), `document purge`; #5's driver resources library, access following the truck roster; review D3's documents a customer requires before an invoice is issued; the load list's pickup-date filter (a PR #32 follow-up); #26's passkey question (answered: no narrowed token or device can list passkeys) | #38 |
| R25 | Notifications that are raised and delivered (in-app, Web Push, each person's own webhooks); job queue lanes; event stream hardening (#12, #26's slow reader); payloads on stream frames (review D11); compliance expiry notifications and dispatch warnings (review D6, trips review). #4's webhooks. The per-customer invoice delivery method moved to settlements | #46, #48 |
| Expenses | One expense ledger for every cost (fuel, tolls, scales, lumpers, parking, repairs, parts, supplies, permits, washes), replacing the planned separate fuel and toll records (`fuel:*` and `tolls:*` scopes removed); who paid and who carries the cost, defaulting from driver classification; review with partial approval, rejection and resubmission, voids; reimbursements and deductions derived for settlements; receipts as R24 documents, required (or waived with a reason) before a review that changes pay; fuel detail for later IFTA and an import key for later fuel card feeds; totals by category, truck, trailer, trip, driver or load; `expense.reviewed` notification. Decisions E1 to E13 | #53 |
| Module host | ADR 0002 phase 1: `@olliefms/module-api` and its lint boundary, `defineModule` manifests loaded from `OLLIE_MODULES`, per-tenant enabling, the generic `/v1/modules` routes (list, settings, connect), catalogs open to registration (scopes, roles, notification types, event kinds, jobs, CLI), per-module migrations, a sample module. Two PRs (decisions M1 to M16): first the host (module API, loading, enabling, `/v1/modules` with settings and connect, event delivery, jobs, CLI, migrations, sample), then module scopes, roles, notification types and event kinds. Signed packages wait for phase 5 (M4) | #69, #72 |
| Tenant-aware core | ADR 0002 phase 2: `TenantProvider` with a single-tenant default, `tenant_id` and row-level security on every table, instance settings split from tenant settings, per-tenant locks, numbering and job fairness, stream filtering, shared rate-limit state, a per-tenant issuer in the built-in identity provider. Self-hosted installs migrate to one default tenant with no visible change. Three PRs (decisions T1 to T21): first the data layer (tenant table, context, row-level security, per-tenant locks, jobs, streams, blobs, CLI, migration 0046), then shared rate-limit state and tenant settings, then the per-tenant issuer. External OIDC per tenant waits for a tenant that needs it (T18) | #73, #74, #75 |
| R26 | Load tracking for brokers and customers (decisions B1 to B19, approved 2026-12-17). First, outbound email as a core service (SMTP, a server default each tenant may override) and the tenant's brand (name, Reply-To, logo). Then a per-load tracking link, switched on or off per load: a scoped, expiring, revocable token that opens a read-only live view of one load, with no sign-in. Then pushed tracking updates to the broker's or customer's own contacts (webhook or email) on dispatch, arrival, departure, check calls, ETA changes, delivery and an optional position interval, each carrying the link; timed positions only on request. Then sign-up on the tracking page: the shared link is the invite, for email (confirmed by its owner) or a webhook (signed check). See the notes below | #79, #80, #82, #83 |
| Maintenance and `me` | Work orders on trucks and trailers (open, in progress, completed, cancelled) that can hold a unit out of service and move its annual inspection on; costs from the expenses that name them; preventive maintenance programs shared by many units (miles, days, engine hours) with what is due, a daily `maintenance.due` notification and overdue dispatch warnings; drivers' defect reports with photos, unsafe defects out of service at once, acknowledgement by the next driver. The rest of `me`: preferences (time zone, distance unit, language), equipment, hooking and dropping trailers (adding a trailer the fleet never recorded), emergency contact and mailing address, sign out everywhere. Decisions MA1 to MA10 and ME1 to ME6 | #86, #87 |
| Settlements | Driver settlements and invoice delivery (decisions ST1 to ST16 and IV1 to IV6, approved 2026-12-19). First, pay methods: percent of the loads' revenue by line type (shared by loaded miles over relay trips), hourly (trip times or hours entered) and flat per trip, beside per-mile pay. Then statements per driver per pay period (terminal pay schedules), one-off adjustments and advances, recurring and balance deductions, escrow accounts, approval locking what they count, negative balances carried forward, the 15-day pay clock for leased owner-operators, and the driver's own view. Then the invoice PDF and delivery: per-customer method (email with the required documents in one PDF, portal, mail, none for record-only invoices), and a log of every send. Supplemental invoices, short pays and summary invoices move to a Receivables item with factoring (ST1) | #90, #91, #92 |
| Receivables and factoring | Decisions RC1 to RC14 and FC1 to FC9 (2026-12-21). Summary and supplemental invoices through an invoice-to-load link table (review D2); payments applied to one or many invoices, partial payments, short pays and write-offs with reason codes, on-account credit and refunds, remittance matching by any reference, aging as of any date, customer statements, collection notes and follow-ups; factors and their terms, notices of assignment, factored invoices printing the remit-to, schedules, funding with advance, fee and reserve, a ledger per factor and a recourse warning. Direct factor integrations are premium modules behind the same routes (module interface 0.3.0) | #93, #94, #95 |
| Permits and insurance | Decisions PI1 to PI19 (2026-12-21). One compliance record for every paper a carrier holds and renews: permits (oversize and overweight, trip and fuel permits, weight-distance and highway-use permits, TWIC), filings (UCR, IFTA licence, IRP cab card, 2290 Schedule 1, hazmat registration) and insurance policies, held by the company, a truck, a trailer or a driver. First, the records with coverages, renewals as new records, documents, the compliance scan, dispatch refusing on a blocking paper that ran out and warning of the rest (a stop in a weight-distance state with no permit, a trip permit whose dates miss the trip). Then insurance depth: scheduled units and drivers, owner-operator cover, cargo value and hazmat on loads, customer insurance requirements checked before booking and at dispatch, certificates sent to customers and asked of the agent. Then the driver's permit book at `/v1/me`, with what is missing and one PDF. FMCSA lookups and reading details off a scan are premium modules later | #96, #97, #98 |
| IFTA quarterly reports | Decisions IF1 to IF16 (2026-12-21). Miles per state and province from any position source (bundled public-domain boundaries, odometer totals with a GPS split, gaps counted and marked, glitches held and jumps flagged, border crossings), trip sheets with exempt miles, and positions kept for the IFTA record period (longer for a return filed late). The return: an instance-wide tax rate table loaded by CSV, fuel from the expense ledger checked against where the truck was, fleet MPG, tax and surcharge per jurisdiction, filing that freezes the figures, changed-since-filed and amendments, and a check of a carrier's fuel-tax charges (`fuel_tax` expenses) for owner-operators whose carrier files. CSV and PDF returns, the audit package (ZIP of CSV records), raw GPS per truck, and the `ifta.due` notice. Fuel card feeds, e-filing, automatic rates and Canadian base jurisdictions are later work | #99, #100, #101 |
| Hours of service, open core part | Decisions HS1 to HS13 (2026-12-21). Hours available entered by the driver, the truck's device or the office as a log, carried forward to now, never trusted once too old or contradicted by a trip stop. A planner for US property-carrier rules: breaks, 10-hour rests, hours back at midnight or a 34-hour restart, teams, trips after the one under way, the truck's own position, a facility's usual time, the latest time to leave, and on time, late or unknown; the same for a load not booked yet; a warning at dispatch. A planning aid, never the record of duty status. Live ELD clocks, predictive alerts and drive times with live traffic are premium modules feeding the same planner; their module contract waits for the first one | #102 |
| Scale tickets | Decisions SC1 to SC14 (2026-12-21). Weights off a scale ticket entered by the driver, the truck's device or the office, checked at once against the federal limits (axle groups, bridge formula, gross), with what to do when over: which way to slide the tandems, how many pounds and about how many holes, or take weight off or reload. Trip, truck and trailers fill in, a reweigh names what it replaces, an empty weighing gives the cargo's weight, the fee goes on the expense ledger and the photo with the trip's papers, and the office hears of a truck over. State limits, billing by measured weight, and feeds from scale companies or onboard sensors (premium modules) come later | #103 |
| Built-in accounting | Decisions AC1 to AC16, AP1 to AP5 and BK1 to BK6 (2026-12-21). First the general ledger: every money record posts by itself on the accrual and cash bases, months close with accruals for work not billed and pay not settled, financial reports with profit per truck, driver and mile, checks against the records, and journal CSV for books kept elsewhere. Then vendors, bills, payables aging and 1099 totals. Then bank and card accounts, statement CSV, suggested matches and reconciliations that stand when a record changes. All of it is open core. Live QuickBooks Online and Xero connections, vendor file formats and bank feeds are premium; the module contract for them waits for the first such module, settled with the owner then | #104, #105, #106 |
| Fixes for reported security problems | Ten problems a vulnerability scanner reported in December (#54 to #85), each checked against the code and fixed here. First, five in who may see and change what: alerts after a role is removed, archived documents, a driver's expense day, the consent page's Deny, papers behind an invoice. Then limits on floods of writes, positions and test pings. Then a proxy that proves itself before it names a client's address | #107, #108, #109 |
| Facility details | Decisions FD1 to FD11 (2026-12-22, review D7). Hours of operation with shipping and receiving apart, night shifts and dated exceptions; an appointment-only flag; and a drawn geofence in place of the circle, which works without coordinates. Stops booked for when a facility is closed are flagged on loads, trips and at dispatch; hours of service plans wait for a facility to open and stop learning a night at the gate as its usual time; a truck even a few minutes late for a gate that shuts is reported at once with when it opens. Everything warns, nothing refuses. Filling hours in from a places service is a premium module later | #110 |
| Company and operator administration | Decisions OP1 to OP9 (2026-12-22, #78, following R26's B19). `system:admin` keeps its name and is one company's administrator; `instance:read` and `instance:write` are the server operator's, held by no role, given only by the CLI to a service account of the default tenant, and with no reach into a company's records. The tenant list over the API (add, suspend, resume), and a company's fleet settings changed by its own owner. A tenancy provider from a module now loads (the definition check refused it), needs `OIDC_PROVISIONING=off`, and no two tenants share a host name. Record: https://claude.ai/artifact/5r91VXAug7pC1NyMLXJJ9q | #112 |
| Split sleeper planning and hours in a check call | Decisions SP1 to SP12 (2026-12-22), the last open-core parts of hours of service. A trip plan that full 10-hour rests make late says when a split sleeper berth would make every appointment, plans one when asked or when the driver is already splitting, and names the rest still owed; the dispatch warning says so too. The first rest of a split is entered with the hours, a truck says whether it has a berth, and `HOS_SPLIT_SLEEPER` turns suggestions off. A check call carries the driver's hours, kept with all the others. Record: https://claude.ai/artifact/DmTCVJmxGGuQPXrnJYXYH1 | #114 |
| What needs attention | Decisions NA1 to NA12 (2026-12-22), for the main app. One list of the work that needs a person now, for trips, loads, billing, maintenance and compliance, and its counts for a menu: worked out from the records at each call, shown by what the person's scopes let them put right, each item with the operations that do. Dismissing and snoozing an item, and items on loads for drivers, can come later. Record: https://claude.ai/artifact/RkSx6cBbCTmqLdaZKpmz7M | #116 |
| Computed miles | Decisions CM1 to CM26 (2026-12-22 and 23). Suggested loaded and deadhead miles by truck route from a Valhalla server the deployer runs (`VALHALLA_URL`, off unless set), split leg by leg by whether freight is aboard and routed as hazmat while it is, shown beside the miles people enter and never written over or paid until entered; hours of service plans use them. Suggested miles on loads (CM13 to CM17) followed, over the planned stops before any trip carries them. Per-trailer dimensions can come later; a commercial mileage service is the owner's decision. Record: docs/design/computed-miles.md | #118, #121 Since 2026-12-23 those of a routing service (not the built-in map) fill in the miles nobody entered on trips and loads, marked calculated, until the trip is completed or the load invoiced (`MILES_FILL`). |
| Place names on the tracking page | Decisions PN1 to PN8 (2026-12-22, #81), in [design/place-names.md](design/place-names.md). The tracking page, its JSON, webhooks and emails say the town a truck is near, from public domain data shipped with the server and worked out from the coordinates shown, so it reveals no more than they do | #117 |
| State lines for IFTA miles | Decisions BL1 to BL8 (2026-12-22), in [design/ifta-border-lines.md](design/ifta-border-lines.md). IFTA miles are split by the Census Bureau's state lines instead of Natural Earth's, which put part of Laredo in Mexico. Unfiled quarters are worked out again after the upgrade, filed ones only on request; crossings that were missing from the log are found. Exact lines between Canadian provinces may come as a premium module (below) | #120 |
| Pay corrections | Decisions PC1 to PC9 (2026-12-22, `docs/design/pay-corrections.md`). A completed or cancelled trip's miles, rates and hours corrected in one call without reopening it, each checked against the value the caller read; rates for one driver of a team; statements approved at the totals reviewed; escrow deposits stop at the account's target and withdrawals keep its minimum | #125 |
| Resubmitting expenses | Decisions RS1 to RS8 (2026-12-22, `docs/design/expense-resubmission.md`). A rejected expense goes back for review as it stands once its receipt is added, with a note; the reviewer sees the answer beside why it was rejected | #126 |
| Notifications in the app | Decisions NB1 to NB6 (2026-12-22, `docs/design/notifications-in-the-app.md`). The list newest first, every notification carrying the words its push has, all marked read up to one id, push ended by every sign-out everywhere, and a push dropped when it was read or turned off meanwhile. Migration 0081 | #130 |
| Truck routes on the map | Decisions TR1 to TR19 (2026-12-22, `docs/design/truck-routes.md`), asked for by the owner. Every trip and load has a route to draw: the road a truck takes, driven apart from ahead, straight and saying so where the road is not known. A built-in map of US main roads by default, or openrouteservice (recommended, with a free key), Valhalla or OSRM, with a truck profile for OSRM. Migration 0082 | #136, #139, #141 |
| What drivers see of a stop | Decisions DS1 to DS12 (2026-12-23, `docs/design/driver-stop-details.md`). Each stop of a driver's or truck device's own trip has its street address, coordinates, reference, appointment kind and service type, the facility's instructions for drivers and the contacts marked for them; a chained trip says where it starts. No new scope. Migration 0085 | #140 |
| A driver's own live position | Decisions LP1 to LP8 (2026-12-23, `docs/design/driver-live-position.md`), asked for by the owner. A driver or truck device sees where the truck is on its own trip under way, and the miles to the next stop; never history. New scope `positions:read:self` in the driver role; no tablet enrolls again. Migration 0086 | #140 |
| Tips from drivers about a stop | Decisions TP1 to TP15 (2026-12-23, `docs/design/stop-tips.md`), asked for by the owner. Drivers leave the gate, restrooms, overnight parking, hazards and more for the next driver, with a spot on the map and photos; others confirm or dispute; a hazard is pushed to crews on the way; the office corrects and hides. Never shared between companies. No new scope. Migration 0087 | #143 |
| Truck tablets | Decisions CT1 to CT13 (2026-12-23), in [design/truck-tablets.md](design/truck-tablets.md), asked for by the owner. The server side of OllieFMS Cab: the company chooses what its trucks' tablets do and how often they send their location, with a truck's own values over that, counted from the tablet's next request; tablets are paired with a one-time code and never again for an upgrade. A tablet is told when its trip, settings, crew, equipment or stops' tips change, reports its battery and app version, and shows the company's logo and main color. | #142, #146 |
| Moving from v2 | Decisions MV1 to MV23 (2026-12-23), in [design/v2-migration.md](design/v2-migration.md), asked for by the owner. An exporter that only reads a v2 data folder, and `olliefms v2 import`: a trial run, all or nothing, repeatable, money copied and added up on both sides, every original kept and readable. A company's owner, or an agent they allow, can do all of it through the API too (migration 0099) | #149 |
| Drivers confirming trip changes | Decisions TC1 to TC13 (2026-12-23), in [design/trip-changes.md](design/trip-changes.md), for the driver app the owner approved. A changed trip shows each driver old beside new, also when the change was made on the load or the facility; each confirms the version they saw, and the office sees who has not. The push says what changed. No new scope. Migration 0092 | #154 |
| Driver inspection reports | Decisions IR1 to IR16 (2026-12-23), in [design/inspection-reports.md](design/inspection-reports.md), asked for by the owner. A driver signs one pre-trip or post-trip report for the truck and its trailers, without signal if need be; its defects are the ones work orders repair, which certifies them on the report; the next driver reviews and signs. A company adds items of its own. A unit stays out of service until its last unsafe defect is dealt with. Migration 0093 | |
| A trip's trailers | Decisions TT1 to TT10 (2026-12-23), in [design/trip-trailers.md](design/trip-trailers.md), found while building the driver app. A picked trailer stays on the trip under way until it is hooked or replaced; trailers a trip only took from its truck follow the truck until dispatch. Migration 0094 | #162 |
| Closed companies and the full export | Decisions CC1 to CC11 and EX1 to EX10 (2026-12-23), in [design/closed-companies.md](design/closed-companies.md), asked for by the owner. An owner can download every record and document at any time. When a company's account ends, its people can only sign in, do that, and switch it back on; the operator sets the day ahead. Migration 0097. Then deleting one for good (DC1 to DC10): scheduled, its owners warned, a trial run, and a command only on the host. Migration 0098 | #168, #176 |
| Post-quantum encryption | Decisions PQ1 to PQ8 (2026-12-23), in [design/post-quantum.md](design/post-quantum.md), after the NSA's advisory: 3072-bit signing keys, post-quantum passkeys, `olliefms tls check`, a guide for deployers, and hybrid TLS in the tablet app. No migration | #169 |
| Drive time to the next stop | Decisions TR18, TR20 to TR23 (2026-12-23), in [design/truck-routes.md](design/truck-routes.md), for the ETA the owner asked for on the tablet's driving screen. A trip's route says how long the miles left take a truck to drive, by the routing service's own times, raised to US truck speeds where it assumes Europe's, with the slow last miles counted as such. Shown to the office, the trip's drivers and its tablet. A truck's first trip, with none before it, starts where the truck was seen setting off. While the routing service can't answer, the built-in map stands in on new lanes. Without traffic, which stays premium. Migration 0096 | #172, #182 |
| Demo companies | Decisions DM1 to DM10 (2026-12-23), in [design/demo-company.md](design/demo-company.md), so that Google Play can review OllieFMS Cab. A company made as a demo on the host, and never a real one, has made-up records, and one pairing code that works any number of times for up to a year, for five tablets at a time, each on a truck of its own with a trip under way, until it is revoked. | #183 |
| Demos for visitors | Decisions DM11 to DM19 (2026-12-24), in [design/demo-company.md](design/demo-company.md), asked for by the owner. One press on a demo's sign-in page, as owner, dispatcher or driver, gives a visitor a made-up company of their own whose trucks drive by themselves. Nothing leaves it, no real company can be entered this way, and it deletes itself a day after its last use. | #189 |
| Tablets gone quiet | Decisions ST1 to ST9 (2026-12-23), in [design/silent-tablets.md](design/silent-tablets.md), asked for by the owner. The office is told once, in the list and by push, when the tablet of a truck at work stops calling the server, with how it last was; parked trucks, resting drivers and the location settings cause no alarm. No new setting or migration | #181 |
| Breaks and rests from parked time | Decisions PB1 to PB15 (2026-12-24), in [design/parked-breaks.md](design/parked-breaks.md), asked for by the owner. Hours entered carry on by themselves from the truck's positions: the driving it was seen to do, a break after 30 minutes parked, and a full rest after 10 hours, marked as an estimate. Nobody is asked; a driver may correct it. No migration | #192, #193, #195 |
| Trips certain to be late | Decisions CL1 to CL9 (2026-12-24), in [design/certainly-late.md](design/certainly-late.md), asked for by the owner. A trip is in the needs-attention list when even a fully rested driver could not make it, also with no hours entered. Free; warnings of trips only likely to be late stay premium. No new setting or migration | #190 |
| Feature switches | Decisions FS1 to FS14 (2026-12-23), in [design/feature-switches.md](design/feature-switches.md), asked for by the owner. A company switches off the features it has no use for: writes to them are refused, their reminders and to-dos stop, the apps leave them out, and nothing is deleted. Its administrators, their agents and the operator's setup tool can do it. No migration | #185 |
| Company colors | Decisions CP1 to CP12 (2026-12-24), in [design/company-colors.md](design/company-colors.md), asked for by the owner. One or two colors become a palette, light and dark, worked out once on the server for every app, page and email. The designer screen is the office app's. Migration 0102 | #188 |
| Company themes | Decisions TH1 to TH10 (2026-12-24), in [design/company-themes.md](design/company-themes.md), asked for by the owner. A company's administrator uploads a codeless theme (name, menu logo, icon, font, corners, spacing, menu position); the server checks, keeps and serves it. The office app first; the driver app and the sign-in pages' font later. | #206 |
| Minimum pay | Decisions MP1 to MP13 (2026-12-26), in [design/minimum-pay.md](design/minimum-pay.md), asked for by the owner. A company or a driver is guaranteed a minimum in dollars or miles, for a week or a pay period; the statement makes up what is missing, less days not available, and a trip paid later gives back what was made up for its days | #213 |
| Per diem | Decisions PD1 to PD24 (2026-12-25), in [design/per-diem.md](design/per-diem.md), asked for by the owner. Company drivers are paid by the day or by the mile for days away overnight, with shares for the day out and the day home; the days are counted from truck locations and trips, what is over the IRS limit is split off as taxable pay, and owner-operators get a yearly report of their days. Per diem is paid on top of the pay, beside a lower rate or out of a fixed total, and drivers can be let to choose | #209, #212, #219 |
| Pay plans | Decisions PP1 to PP13 (2026-12-26), in [design/pay-plans.md](design/pay-plans.md), asked for by the owner. How drivers are paid leaves the terminal for a plan: rates, schedule, per diem and minimum pay, chosen by the driver, their fleet or the company. A change can be tried first, naming each driver whose pay it changes. A company moves over once, with every driver's pay compared before and after. Migration 0113 | #225 |
| Fleets | Decisions FL1 to FL9 (2026-12-26), in [design/fleets.md](design/fleets.md), asked for by the owner. A fleet is an optional group of drivers, trucks and trailers, apart from the terminal, which is a place. Lists and trips can be narrowed to one. The company has its own time zone. First half of taking pay off the terminal; pay plans are the second. Migration 0111 | #218 |
| Driver bonuses | Decisions BN1 to BN23 (2026-12-26), in [design/bonuses.md](design/bonuses.md), asked for by the owner. A company sets up programs from the same parts (who, period, musts, extras, pay); scores come from trips, a new driver safety record and monthly measures; drivers see what counted against them, late stops can be excused, and the office approves what goes on the pay statement | #221 |
| How the company did | Decisions HP1 to HP12 (2026-12-29), in [design/performance.md](design/performance.md), asked for by the owner. Trips, miles, on-time stops, revenue and spending over some days beside the days before, in one read for the office app's home page, each group shown to whoever may read its records. No setting or migration | #233 |
| Chrome modules | A company's own menu and bars in the office app, drawn by a reviewed module in sealed frames; asked for by the owner (2026-12-24). The module and its interface are the office app's ([guide](https://github.com/olliefms/olliefms-app/blob/main/docs/chrome.md)); the server says which one a company has ([chrome-modules.md](operations/chrome-modules.md)). No setting or migration | |
| A company's own sign-in server | Decisions CS1 to CS18 (2026-12-24), in [design/company-sign-in.md](design/company-sign-in.md), asked for by the owner and free in every plan. "Sign in with Acme" beside the password, at the company's OpenID Connect provider; it can be made the only way in for everyone but administrators, and then whoever the company takes off its server is out of OllieFMS within days. Migration 0103 | #199 |
| Statements from a carrier | Decisions CX1 to CX14 (2026-12-29), in [design/carrier-statements.md](design/carrier-statements.md), asked for by the owner. A company leased to a carrier records the statement it is sent: each load's pay beside what it was booked at, over every statement; invoices paid, costs entered as expenses or tied to those entered before, escrow, advances and loans kept apart, all undone by one void; delivered loads on no statement pointed out; old statements for comparison only | #234 |
| Tolls plaza by plaza | Decisions TL1 to TL12 (2026-12-29), in [design/tolls.md](design/tolls.md), asked for by the owner. A toll company's file is matched to trucks, drivers and trips, checked for duplicates and against the truck's own positions, and made into one toll expense a trip; what looks wrong waits for a person. Transponders remember which vehicle they were in when. Totals by plaza. A direct feed from a toll service is left for later. Migration 0117 | #235 |
| Leases to a carrier | Decisions LE1 to LE14 (2026-12-30), in [design/leases.md](design/leases.md), asked for by the owner. The carrier a company's trucks are leased to, with its address and MC and DOT numbers, the trucks on the lease with their dates, and the signed agreement. Its permits, filings and insurance are entered once and count for every truck leased to it: in the permit book, at dispatch, in insurance checks and reminders. Migration 0119 | #246 |
| Drivers paid back outside a statement | Decisions PO1 to PO12 (2026-12-31), in [design/paid-outside.md](design/paid-outside.md), asked for by the owner. One bank transfer, check or cash payment is recorded against the expenses it covered, so no settlement draft counts them again; undone with a reason; posted to the books only when asked. Migration 0120 | PRNUM |

## Next

Nothing is slotted. What is left, besides the later work noted below:

- No small open-core items. Work that needs the owner's direction first: the later phases of ADR 0002 and
  the first premium modules.

The previous version's backlog is all built: statements from a carrier #396, IFTA #397,
tolls #398 (an expense category, then plaza by plaza, #235), permits #399, insurance #400, hours of
service #401 and scale tickets #402. Those numbers are the old repository's
issues. Slotted with them, and later:

- **With settlements.** Percentage-of-linehaul, hourly and flat driver
  pay, common for owner-operators and local work (review D5), keyed off the
  driver classification and truck ownership already recorded (#35).
  Supplemental invoices for accessorials found after billing, pointing at the
  stable revenue line ids; partial payments and short pays. Summary invoices
  (one invoice for several released or TONU loads, payments applied to the
  invoice), through an invoice-to-load link table in place of
  `invoice.load_id` (review D2). How each customer wants invoices delivered
  (#50): email to the customer's invoice addresses with the invoice and
  the documents the customer requires attached (R24 and review D3), a portal
  upload recorded by hand with its date and confirmation number, or EDI 210
  through the premium EDI module; each send is recorded on the invoice. Moved here from R25 on
  2026-12-12; its email path uses R26's outbound email. Now the Settlements item under Next; supplemental
  invoices, partial payments, short pays and summary invoices became a
  Receivables item after it, with factoring (decision ST1, 2026-12-19).
- **Built-in accounting.** Built (Done, above). Its backend contract for
  premium accounting modules (ADR 0002 section 3) comes with the first of them.
- **Hours of service, later.** The module contract that lets an ELD feed the clocks
  (premium, with the first ELD module). The rest is built (Done, above).
- **Factoring.** Notice of assignment and the factoring company's remit-to on
  an invoice, chosen per invoice, and a customer's send-to-factor or no-buy
  setting (review D2 and D3), with settlements. Needs R24's documents.
- **EDI (premium module, not open core).** 204 load tenders in with 990
  replies, 214 status and 210 invoices out, built as a module on the backend
  contracts once a trading partner needs them (ADR 0002). R26's tracking
  updates and the invoice delivery method are built so EDI can be one more
  channel. Custom partner mapping may be offered as a service.
- **Computed miles.** Built (Done, above).
- **Exact Canadian provincial lines (premium module, not open core).** IFTA
  miles between provinces by Statistics Canada's boundaries, which need a
  credit. The open core keeps to public domain map data (decided 2026-12-22,
  [design/ifta-border-lines.md](design/ifta-border-lines.md)). It needs a
  contract in the module interface for supplying boundaries, which comes with
  the module.

## Review follow-ups on built features

The 2026-12-06 reviews of what had merged (auth to R21) and of PR #32 (R22),
approved by Jim the same day. These change features that already exist, so
they landed with R22 rather than waiting for a release.

| Item | What | Where |
|---|---|---|
| Fixes | Reinstating a load needs `rates:write` when it changes the lines; revenue lines keep stable ids; load numbers count by the fleet's year; trigram indexes for load search; driver date of birth and licence number shown only with `compliance:read`; archiving a driver says their account still signs in | #33 |
| D2, D3 | Invoice as its own record (unique number, due date, bill-to frozen at invoicing, voids kept); customer payment terms, credit limit shown and never enforced, MC and DOT numbers, invoice emails | #36 |
| D5, D6, D8, D9, D10 | Driver classification and truck ownership; inspection and registration dates on trucks and trailers, driver termination date; the facility a trailer was dropped at; roster changes backdated up to 7 days; billing and safety roles, with an option to disable a driver's account on archive | #35 |
| D7 | A provisional time zone for a new facility from its state when the state has one zone, so it can go on a load before geocoding answers (a third `timezone_source` value); the geofence radius | #37 |
| D11 | Old and new values in update event payloads, masked per field like the record | #34 |


## Notes on the slotted issues

- **#19, event write lock.** Decided 2026-12-04: keep the global
  `EVENTS_WRITE_LOCK` (ids stay the resume cursor and become visible in
  order), but buffer events and notifications and write them automatically at
  the end of the transaction, so the lock covers only those final inserts and
  the commit, and the "write the event last" deadlock cannot happen. The
  xid8 visibility horizon from the issue was rejected (a lower id can carry a
  higher xid, so it would need two-part cursors). Positions (R23) go in their
  own table rather than the journal, which keeps the journal's write rate low.
  Built in #29 and #31; R23 keeps positions out of the journal as planned.
- **#20, stops.** Built in R22: per-stop label override on load and trip
  stops, and in-place editing (add, remove, reorder, skip) of a trip's stops
  that keeps stops already reached as a fixed prefix and never breaks the
  trip's chain link.
- **#5, driver resources.** Built in R24 (#38) on the blob store; the
  "documents for whoever drives this truck" rule reads the R20 seat history.
- **#4, webhooks.** Jim (2026-12-04): R25 delivery must include registering
  and calling webhooks. Built in R25's delivery PR as decided in N1 to N12:
  each person's own webhooks, Standard Webhooks signatures, retries as jobs,
  a delivery log, auto-disable and an SSRF guard
  (docs/operations/notifications-and-webhooks.md).
- **#12 and #26, streams.** Heartbeat overlap, a cap on hidden-row paging per
  request, and a bound on queued live writes for a slow reader. R25 adds
  notification delivery on top of the same streams, so they are fixed there.
  #26's container-image items are done too
  ([design/container-image.md](design/container-image.md)).
- **Running on a Mac without Docker.** Done:
  [design/macos-containers.md](design/macos-containers.md).
- **Broker tracking (R26).** Jim (2026-12-12) wants both pushed updates and a
  link a broker or agent can open for live tracking. Slotted right after
  expenses because everything it needs has merged (customers and loads R21,
  trips and stop actuals R22, positions, check calls and ETAs R23, the
  delivery engine R25) and it is the most outward-facing gap a carrier has
  left. Rules for the build:
  - *The link.* One token per recipient, so one can be revoked alone. At
    least 128 bits of randomness, stored only as a hash, in the URL path
    (never a query string). Read-only and scoped to one load. It expires a
    set time after the load's last delivery (and has a hard cap), can be
    revoked at any time, and dies with the load's cancellation. Responses
    carry no-store, noindex and no-referrer; opens are rate-limited per
    token and counted (last opened, count) so the office sees use. The view
    shows the load's reference numbers, stops (city, state, appointment,
    arrived, departed), status, ETA and the last position, coarsened, only
    while the trip is under way. Never the driver's name or phone, rates,
    pay, documents or other loads. The server renders a small page so a
    broker needs no app, plus the same data as JSON. As built (2026-12-17,
    Jim's changes to B6 and B11): the token is kept as is so the office can
    copy the URL at any time, a per-load precise switch shows the exact
    position, the position window runs from dispatch until the final
    delivery is departed, and opens are limited per client network. An
    estimated ETA on the page is later work. A place name ("Near Jackson,
    TN") stands above the position since #81.
  - *Pushed updates.* Tracking contacts on the customer, with a per-load
    override (the broker's agent or a different tracking desk). Webhooks
    reuse R25's sender (signing, retries as jobs, SSRF guard, delivery log,
    auto-disable); email goes through the new outbound email. Payload is a
    stable, versioned shape built from the journal, with the same exclusions
    as the link. EDI 214 is a later channel (see EDI above). As built
    (B12 to B16): a once-a-minute job derives updates from the journal by
    comparing each tracked load's view with a snapshot; customer webhooks
    (up to 5, own table and log, R25 signing and SSRF guard) choose types
    and, if they want positions (off by default), an interval; email links get combined updates at most every
    10 minutes and may ask for a position every 2 or 4 hours. Jim
    (2026-12-18): timed positions are off unless a recipient asks; and the
    shared link is also the invite: its holder signs up on the page for
    email (confirmed by the address's owner) or a webhook (checked with a
    signed challenge), each for that load, ended by revoking the link.
  - *Outbound email* also lets R25's notifications add email as a channel,
    and is what settlements' invoice delivery sends with. It is a core
    service with its own log, not part of tracking, and keeps each message's
    subject and `Message-ID` so two-way email can be added later (B1).
  - *Who sets what* (B19). A tenant's administrator sets its own SMTP server,
    brand and tracking defaults; the operator keeps the default relay and can
    stop tenants bringing their own SMTP. Built further in #78:
    `system:admin` is the tenant's administrator, `instance:*` the operator's.
