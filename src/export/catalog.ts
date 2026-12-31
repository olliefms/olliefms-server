// What an export of a company's records holds: every table of its data is
// named here, either with the words that explain it in the export's README or
// with why it is left out. A new table fails test/integration/export.test.ts
// until it is in one of the two.
//
// omit: columns never exported: secrets, their hashes, and links that open
// something for whoever has them. Files (bytea columns) are left out by their
// type and come with the documents (src/export/files.ts).
//
// only: the columns exported, when most are not. where: which rows, in SQL.
// replace: a column's value in SQL, for a secret inside one. The table is t.
export type ExportedTable = {
  about: string;
  omit?: readonly string[];
  only?: readonly string[];
  where?: string;
  replace?: Readonly<Record<string, string>>;
};

const HOOK_SECRETS = ["secret", "previous_secret", "previous_expires_at"];
// The address of a Slack, Teams or Zapier webhook is itself the key to it, so
// only its host is exported.
const HOST_ONLY = { url: "substring(t.url from '^[a-z]+://[^/?#]*')" };
// What a receiver answered is its text, not the company's record.
const RECEIVERS_WORDS = ["response_snippet"];

export const SETTINGS_KEPT = [
  "company.time_zone",
  "settlements.pay_schedule",
  "documents.required_default",
  "inspection_checklist",
  "truckTablets",
  "features",
  "chrome",
];

export const EXPORTED: Readonly<Record<string, ExportedTable>> = {
  // Loads and trips
  load: { about: "Loads" },
  load_stop: { about: "The pickups and deliveries planned on a load" },
  load_rate_item: { about: "What a load pays: its revenue lines" },
  load_booked_rate_item: { about: "What a cancelled load was booked at" },
  trip: { about: "Trips" },
  trip_stop: { about: "A trip's stops, with actual times and ETAs" },
  trip_trailer: { about: "The trailers on a trip" },
  trip_driver_rates: { about: "Pay rates set for one driver on one trip" },
  trip_paid_hours: { about: "Hours paid to a driver on a trip" },
  trip_pay_snapshot: { about: "The pay rates a trip was completed with" },
  trip_plan: { about: "Each version of what a trip's drivers were told" },
  trip_plan_driver: { about: "Which version a driver confirmed" },
  check_call: { about: "Check calls" },
  position: { about: "Where trucks were (GPS)" },
  load_tracking: { about: "Whether a load is shared with its customer" },
  tracking_link: {
    about: "Tracking links given to customers, without the link itself",
    omit: ["token", "confirm_hash", "confirm_expires_at"],
  },
  tracking_update: { about: "Updates about loads for customers" },
  tracking_webhook: {
    about: "Customers' webhooks for load updates; only the host of their address",
    omit: HOOK_SECRETS,
    replace: HOST_ONLY,
  },
  tracking_webhook_delivery: {
    about: "What was sent to customers' webhooks, without the tracking link",
    omit: RECEIVERS_WORDS,
    replace: { body: "t.body - 'link'" },
  },

  // Customers, invoices and payments
  customer: { about: "Customers" },
  customer_tracking: { about: "A customer's tracking defaults" },
  customer_tracking_contact: { about: "Who gets a customer's tracking links" },
  customer_insurance_requirement: { about: "Insurance a customer asks for" },
  customer_statement: { about: "Account statements made for customers" },
  invoice: { about: "Invoices" },
  invoice_line: { about: "What an invoice bills" },
  invoice_load: { about: "The loads an invoice bills" },
  invoice_rendition: { about: "Each PDF made of an invoice" },
  invoice_delivery: { about: "How and when invoices were sent" },
  invoice_adjustment: { about: "Changes to what an invoice still owes" },
  invoice_collection_note: { about: "Collection notes" },
  payment: { about: "Payments received" },
  payment_application: { about: "Which invoices a payment paid" },
  payment_refund: { about: "Refunds of payments received" },
  carrier_statement: { about: "Statements from carriers the company is leased to" },
  carrier_statement_line: { about: "What each statement paid and took off" },
  carrier_statement_load: { about: "What was done with the money for each load on a statement" },
  carrier_statement_expense: { about: "The expenses behind what a statement took off" },
  factor: { about: "Factoring companies" },
  factor_entry: { about: "What a factor advanced, kept and charged back" },
  factor_notice: { about: "Notices of assignment sent to customers" },
  customer_factoring: { about: "Which customers' invoices are factored" },
  factoring_schedule: { about: "Schedules of invoices sent to a factor" },
  factoring_schedule_invoice: { about: "The invoices on a schedule" },

  // Drivers and their pay
  driver: { about: "Drivers, with licences, medical cards and pay rates" },
  driver_hours: { about: "Hours available, as they were entered" },
  settlement: { about: "Driver pay statements" },
  bonus_program: { about: "Driver bonus programs" },
  bonus_program_version: { about: "What each bonus program asks and pays, from a day on" },
  bonus_award: { about: "Bonuses approved or declined, and how they were worked out" },
  bonus_excuse: { about: "Late stops and paperwork not held against the drivers" },
  driver_referral: { about: "Which driver referred which" },
  driver_safety_record: { about: "Accidents, roadside inspections, violations and complaints" },
  driver_measure: { about: "Fuel economy, idling and safety scores by driver and month" },
  settlement_line: { about: "The lines of an approved statement" },
  per_diem_counted: { about: "The days for which each driver's time away was counted" },
  per_diem_terms: { about: "What per diem pays: the company's terms, a terminal's and a driver's own" },
  driver_away_day: {
    about: "Drivers' days away from home, where they rested, and what the office corrected",
  },
  minimum_pay_terms: {
    about: "What pay is guaranteed: the company's terms and a driver's own",
  },
  pay_plan: { about: "Pay plans: rates, pay schedule, per diem and minimum pay for a group of drivers" },
  settlement_hold: { about: "Items held back from a statement" },
  pay_adjustment: { about: "Pay adjustments" },
  pay_deduction: { about: "Recurring deductions" },
  escrow_account: { about: "Drivers' escrow accounts" },
  escrow_entry: { about: "Money in and out of escrow" },

  // Fleet
  fleet: { about: "Fleets: groups of drivers, trucks and trailers" },
  truck: { about: "Trucks" },
  trailer: { about: "Trailers" },
  truck_seat: { about: "Which driver was in which truck, and when" },
  trailer_hitch: { about: "Which trailer was on which truck, and when" },
  device: { about: "Truck tablets", omit: ["secret_hash"] },
  device_health: { about: "A tablet's last reported battery and app version" },
  truck_tablet: { about: "What a truck's tablet may do" },
  terminal: { about: "Terminals" },
  facility: { about: "Facilities: shippers, receivers, shops" },
  facility_tip: { about: "Drivers' tips about facilities" },
  facility_tip_vote: { about: "Whether other drivers agreed" },
  maintenance_program: { about: "Maintenance programs" },
  maintenance_service: { about: "The services in a program" },
  maintenance_assignment: { about: "Which trucks and trailers follow a program" },
  maintenance_record: { about: "Maintenance done and planned" },
  maintenance_defect: { about: "Defects reported, and their repair" },
  maintenance_defect_ack: { about: "Drivers who saw a repair" },
  inspection_report: { about: "Driver inspection reports (DVIR)" },
  inspection_unit: { about: "The truck and trailers of a report" },
  inspection_defect: { about: "The defects on a report" },
  inspection_review: { about: "The next driver's review of a report" },
  scale_ticket: { about: "Scale tickets" },
  scale_ticket_axle_group: { about: "The weights on a ticket" },
  scale_ticket_trailer: { about: "The trailers weighed" },

  // Compliance and fuel tax
  compliance_record: { about: "Permits, filings and insurance policies" },
  compliance_coverage: { about: "What an insurance policy covers" },
  carrier_lease: { about: "Leases of the company's trucks to a carrier" },
  carrier_lease_truck: { about: "The trucks on a lease, and when" },
  compliance_schedule: { about: "Units and drivers listed on a policy" },
  ifta_profile: { about: "The fleet's IFTA licence" },
  ifta_trip_sheet: { about: "Trip sheets kept by hand" },
  ifta_trip_sheet_line: { about: "Miles by state on a trip sheet" },
  ifta_gps_day: { about: "A truck's day, measured by GPS" },
  ifta_gps_miles: { about: "Miles by state measured by GPS" },
  ifta_crossing: { about: "State line crossings" },
  ifta_return: { about: "Filed IFTA returns" },

  // Expenses and books
  expense: { about: "Expenses" },
  driver_reimbursement: { about: "Payments to drivers for expenses, outside their statements" },
  reimbursed_expense: { about: "The expenses each of those payments covered" },
  toll_account: { about: "Accounts with toll companies" },
  toll_tag: { about: "Transponders" },
  toll_tag_span: { about: "Which truck or trailer a transponder was in, and when" },
  toll_import: { about: "Toll files and statements taken in" },
  toll_charge: { about: "Tolls, plaza by plaza; expense_id is the expense that counts one" },
  toll_payment: { about: "Money paid into prepaid toll accounts" },
  vendor: { about: "Vendors" },
  bill: { about: "Bills to pay" },
  bill_line: { about: "The lines of a bill" },
  bill_payment: { about: "Payments of bills" },
  bill_payment_application: { about: "Which bills a payment paid" },
  accounting_book: { about: "How the books are kept" },
  accounting_close: { about: "Months closed and reopened" },
  ledger_account: { about: "The chart of accounts" },
  ledger_entry: { about: "Journal entries" },
  ledger_line: { about: "The debits and credits of an entry" },
  ledger_export: { about: "Exports of the journal" },
  ledger_export_entry: { about: "The entries in such an export" },
  posting_rule: { about: "Which account each kind of money posts to" },
  bank_account: { about: "Bank and card accounts" },
  bank_import: { about: "Bank files imported" },
  bank_line: { about: "Transactions from the bank" },
  bank_match: { about: "Bank transactions matched to the books" },
  bank_match_item: { about: "What a match covers" },
  bank_reconciliation: { about: "Bank reconciliations" },

  // Documents: the files themselves come apart from these
  document: { about: "Documents" },
  document_page: { about: "A document's pages; sha256 names the file" },
  document_link: { about: "The records a document is about" },
  document_audience: { about: "Which drivers may see a document" },
  document_access: { about: "Who opened which document, and when" },
  blob: { about: "The size and kind of each stored file" },

  // People and history
  user: { about: "Accounts and their roles; no password or passkey" },
  principal: { about: "Everyone and everything that acts: the ids in created_by and the like" },
  events: { about: "The history: what happened to every record" },
  admin_audit: { about: "What administrators did", replace: { detail: "t.detail - 'url'" } },
  oauth_client: {
    about: "Apps and programs: the names behind client_id",
    only: ["client_id", "name", "kind", "description", "disabled", "created_at"],
  },
  notification: { about: "Notifications", replace: { payload: "t.payload - 'url'" } },
  notification_setting: { about: "What each person chose to be told" },
  webhook: {
    about: "People's webhooks; only the host of their address",
    omit: HOOK_SECRETS,
    replace: HOST_ONLY,
  },
  webhook_delivery: { about: "What was sent to them", omit: RECEIVERS_WORDS },
  email_message: {
    about: "Emails sent: to whom, about what, and whether they arrived",
    // The words hold links that open something for whoever has them.
    omit: ["body_text", "body_html", "headers"],
  },
  email_suppression: { about: "Addresses that refuse the company's email" },
  tenant_setting: {
    about:
      "The company's settings: time zone, pay schedule, required documents, tablets, inspections, features switched off, its own menu and bars, fleet settings",
    // By name: others are the SMTP server's password and the server's own marks.
    where: `t.key in (${SETTINGS_KEPT.map((k) => `'${k}'`).join(", ")}) or t.key like 'tunable:%'`,
  },
  tenant_brand: { about: "The company's name, color and logo in its emails and apps" },
  tenant_theme: { about: "The look the company gave its apps" },
  tenant_theme_file: { about: "The images and fonts of that look" },
  module_state: {
    about: "Add-on modules: which are on, and their settings",
    omit: ["secrets", "credentials"],
  },
  v2_import_run: {
    about: "Trial runs and imports from OllieFMS v2, and what each reported",
  },
  v2_import_record: { about: "The records brought from OllieFMS v2, as they were there" },
};

const CREDENTIALS = "how people, programs and tablets prove who they are";
const WORKING = "the server's own working data, not a record of the company's";

export const LEFT_OUT: Readonly<Record<string, string>> = {
  account: CREDENTIALS,
  account_link: CREDENTIALS,
  agent_link: CREDENTIALS,
  auth_failure: CREDENTIALS,
  auth_known_network: CREDENTIALS,
  company_identity: CREDENTIALS,
  company_session_apps: CREDENTIALS,
  company_sign_in: CREDENTIALS,
  company_sign_in_attempt: CREDENTIALS,
  device_credential: CREDENTIALS,
  device_pairing: CREDENTIALS,
  demo_code: CREDENTIALS,
  jwks: CREDENTIALS,
  module_connect_state: CREDENTIALS,
  oauth_access_token: CREDENTIALS,
  oauth_client_assertion: CREDENTIALS,
  oauth_client_resource: CREDENTIALS,
  oauth_consent: CREDENTIALS,
  oauth_refresh_token: CREDENTIALS,
  oauth_resource: CREDENTIALS,
  passkey: CREDENTIALS,
  push_subscription: CREDENTIALS,
  session: CREDENTIALS,
  verification: CREDENTIALS,
  demo_truck: WORKING,
  idempotency_keys: WORKING,
  invoice_number_counter: WORKING,
  job: WORKING,
  ledger_dirty: WORKING,
  load_number_counter: WORKING,
  notification_audience: WORKING,
  route_leg: WORKING,
  settlement_number_counter: WORKING,
  tenant_usage: WORKING,
  tracking_snapshot: WORKING,
  trip_number_counter: WORKING,
  v2_upload: WORKING,
  v2_upload_part: WORKING,
};
