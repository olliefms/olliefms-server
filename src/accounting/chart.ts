import {
  type AccountType,
  EXPENSE_CATEGORIES,
  type ExpenseCategory,
  RATE_ITEM_TYPES,
  type RateItemType,
} from "../db/schema/index.js";

// The chart of accounts a fleet starts with, and the posting rules: which
// account each kind of movement goes to (decision AC5). A fleet renames,
// renumbers and adds accounts, and points a rule at another account from a
// day on. A control rule's account is fixed: only the server posts to it, so
// it stays equal to the records behind it (AC6).

export type RuleDef = {
  label: string;
  // The number of the account it starts with.
  number: string;
  types: readonly AccountType[];
  control?: true;
  // Kept, not replaced by opening balance equity, for what happened before the
  // books start (AC7).
  opening?: true;
};

const REVENUE_LABEL: Record<RateItemType, [string, string]> = {
  linehaul: ["Linehaul revenue", "4000"],
  fuel_surcharge: ["Fuel surcharge revenue", "4010"],
  detention: ["Detention revenue", "4020"],
  layover: ["Layover revenue", "4020"],
  lumper: ["Lumpers billed to customers", "4040"],
  stop_off: ["Stop-off revenue", "4030"],
  tonu: ["TONU revenue", "4030"],
  accessorial: ["Accessorial revenue", "4030"],
  other: ["Other revenue on invoices", "4030"],
};
const EXPENSE_LABEL: Record<ExpenseCategory, [string, string]> = {
  fuel: ["Fuel", "5000"],
  toll: ["Tolls", "5100"],
  scale: ["Scales", "5110"],
  lumper: ["Lumpers", "5120"],
  parking: ["Parking", "5130"],
  repair: ["Repairs", "5200"],
  parts: ["Parts", "5210"],
  supplies: ["Supplies", "5220"],
  permit: ["Permits", "5600"],
  insurance: ["Insurance", "5500"],
  wash: ["Truck and trailer washes", "5220"],
  fuel_tax: ["Fuel tax", "5610"],
  other: ["Other operating costs", "5900"],
};
const revenueRules = Object.fromEntries(
  RATE_ITEM_TYPES.map((t) => {
    const [label, number] = REVENUE_LABEL[t];
    return [`revenue.${t}`, { label, number, types: ["income"] }];
  }),
) as unknown as Record<`revenue.${RateItemType}`, RuleDef>;
const expenseRules = Object.fromEntries(
  EXPENSE_CATEGORIES.map((c) => {
    const [label, number] = EXPENSE_LABEL[c];
    return [`expense.${c}`, { label, number, types: ["expense", "asset"] }];
  }),
) as unknown as Record<`expense.${ExpenseCategory}`, RuleDef>;

const deduction = (label: string): RuleDef => ({
  label,
  number: "4800",
  types: ["income", "expense", "liability"],
});
const control = (label: string, number: string, type: AccountType, opening = true): RuleDef => ({
  label,
  number,
  types: [type],
  control: true,
  ...(opening ? { opening: true } : {}),
});

export const RULES = {
  // Balance-sheet accounts the server keeps equal to its records.
  ar: control("Accounts receivable", "1100", "asset"),
  unbilled: control("Delivered, not billed", "1150", "asset", false),
  driver_clearing: control("Driver expenses to settle", "1200", "asset"),
  driver_advances: control("Driver advances", "1210", "asset"),
  // What carriers owe by the statements they sent, less what they paid.
  carrier_clearing: control("Carrier statements", "1240", "asset"),
  ap: control("Accounts payable", "2000", "liability"),
  customer_credit: control("Customer payments on account", "2100", "liability"),
  driver_payable: control("Driver pay payable", "2200", "liability"),
  accrued_pay: control("Driver pay earned, not on a statement", "2250", "liability", false),
  escrow: control("Driver escrow", "2300", "liability"),
  factor: control("Owed to factors, net of reserves", "2400", "liability"),
  // Where money moves.
  bank: { label: "Deposits and payments", number: "1000", types: ["asset"] },
  company_paid: {
    label: "Costs the company paid (cards, checks, shop bills)",
    number: "2050",
    types: ["liability", "asset"],
  },
  // Taken off a carrier's statement, and still the company's, or its debt.
  carrier_escrow: { label: "Escrow held by carriers", number: "1250", types: ["asset"], opening: true },
  carrier_loan: { label: "Loans from carriers", number: "2510", types: ["liability"], opening: true },
  driver_loans: { label: "Driver loans repaid", number: "1220", types: ["asset"] },
  opening_equity: { label: "Opening balances", number: "3900", types: ["equity"] },
  retained_earnings: { label: "Prior years' profit", number: "3200", types: ["equity"] },
  ...revenueRules,
  short_pay: { label: "Short pays", number: "4900", types: ["income", "expense"] },
  discount: { label: "Quick-pay discounts given", number: "4900", types: ["income", "expense"] },
  write_off: { label: "Invoice write-offs", number: "4900", types: ["income", "expense"] },
  bad_debt: { label: "Bad debt", number: "6200", types: ["expense"] },
  ...expenseRules,
  "driver_pay.company": { label: "Pay, company drivers", number: "5300", types: ["expense"] },
  "driver_pay.owner_operator": { label: "Pay, owner-operators", number: "5310", types: ["expense"] },
  "driver_pay.lease_purchase": { label: "Pay, lease-purchase drivers", number: "5310", types: ["expense"] },
  // Not one of driver_pay's: it is no wage, and 1099 totals leave it out.
  driver_per_diem: { label: "Driver per diem, up to the IRS limit", number: "5320", types: ["expense"] },
  "driver_deduction.insurance": deduction("Deducted from drivers: insurance"),
  "driver_deduction.eld": deduction("Deducted from drivers: ELD"),
  "driver_deduction.truck_lease": deduction("Deducted from drivers: truck lease"),
  "driver_deduction.trailer_rent": deduction("Deducted from drivers: trailer rent"),
  "driver_deduction.plates_permits": deduction("Deducted from drivers: plates and permits"),
  "driver_deduction.chargeback": deduction("Deducted from drivers: chargebacks"),
  "driver_deduction.other": deduction("Deducted from drivers: other"),
  factoring_fee: { label: "Factoring fees", number: "6100", types: ["expense"] },
  escrow_interest: { label: "Interest paid on driver escrow", number: "6300", types: ["expense"] },
} as const satisfies Record<string, RuleDef>;

export type RuleKey =
  | Exclude<keyof typeof RULES, `revenue.${string}` | `expense.${string}`>
  | `revenue.${RateItemType}`
  | `expense.${ExpenseCategory}`;
export const RULE_KEYS = Object.keys(RULES) as RuleKey[];
export const ruleDef = (key: RuleKey): RuleDef => RULES[key];
export const isRuleKey = (key: string): key is RuleKey => Object.hasOwn(RULES, key);

export type StarterAccount = { number: string; name: string; type: AccountType; description?: string };

// Trucking accounts most fleets' accountants ask for. Those the rules above
// name must be here; the rest take manual entries.
export const STARTER_ACCOUNTS: readonly StarterAccount[] = [
  { number: "1000", name: "Operating bank account", type: "asset" },
  { number: "1100", name: "Accounts receivable", type: "asset" },
  { number: "1150", name: "Delivered, not billed", type: "asset" },
  {
    number: "1200",
    name: "Driver expenses to settle",
    type: "asset",
    description:
      "Costs drivers are charged for, less what they paid for the fleet, until a statement counts them",
  },
  { number: "1210", name: "Driver advances", type: "asset" },
  { number: "1220", name: "Driver loans", type: "asset" },
  {
    number: "1240",
    name: "Carrier statements",
    type: "asset",
    description: "What carriers you are leased to owe you by their statements, until they pay",
  },
  {
    number: "1250",
    name: "Escrow held by carriers",
    type: "asset",
    description: "Money a carrier you are leased to holds for you",
  },
  { number: "1300", name: "Prepaid expenses", type: "asset" },
  { number: "1500", name: "Trucks", type: "asset" },
  { number: "1510", name: "Trailers", type: "asset" },
  { number: "1520", name: "Other equipment", type: "asset" },
  { number: "1590", name: "Accumulated depreciation", type: "asset" },
  { number: "2000", name: "Accounts payable", type: "liability", description: "Vendor bills not paid yet" },
  {
    number: "2050",
    name: "Cards and unpaid purchases",
    type: "liability",
    description: "Costs the company paid by card or on account, until the card or bill is paid",
  },
  { number: "2100", name: "Customer payments on account", type: "liability" },
  { number: "2200", name: "Driver pay payable", type: "liability" },
  { number: "2250", name: "Accrued driver pay", type: "liability" },
  { number: "2300", name: "Driver escrow", type: "liability" },
  { number: "2400", name: "Factor advances, net of reserves", type: "liability" },
  { number: "2500", name: "Equipment loans", type: "liability" },
  {
    number: "2510",
    name: "Loans from carriers",
    type: "liability",
    description: "Loans a carrier you are leased to takes payments for",
  },
  { number: "2600", name: "Payroll taxes payable", type: "liability" },
  { number: "2700", name: "Fuel tax payable", type: "liability" },
  { number: "3000", name: "Owner's capital", type: "equity" },
  { number: "3100", name: "Owner's draws", type: "equity" },
  { number: "3200", name: "Retained earnings", type: "equity" },
  { number: "3900", name: "Opening balance equity", type: "equity" },
  { number: "4000", name: "Linehaul revenue", type: "income" },
  { number: "4010", name: "Fuel surcharge revenue", type: "income" },
  { number: "4020", name: "Detention and layover revenue", type: "income" },
  { number: "4030", name: "Accessorial revenue", type: "income" },
  { number: "4040", name: "Lumper reimbursements", type: "income" },
  { number: "4800", name: "Driver deductions", type: "income" },
  { number: "4900", name: "Short pays and discounts", type: "income" },
  { number: "5000", name: "Fuel", type: "expense" },
  { number: "5100", name: "Tolls", type: "expense" },
  { number: "5110", name: "Scales", type: "expense" },
  { number: "5120", name: "Lumpers", type: "expense" },
  { number: "5130", name: "Parking", type: "expense" },
  { number: "5200", name: "Repairs", type: "expense" },
  { number: "5210", name: "Parts", type: "expense" },
  { number: "5220", name: "Supplies and washes", type: "expense" },
  { number: "5300", name: "Company driver pay", type: "expense" },
  { number: "5310", name: "Owner-operator pay", type: "expense" },
  {
    number: "5320",
    name: "Driver per diem",
    type: "expense",
    description:
      "Meal money for days away, up to the IRS limit; kept apart because only part of it is deductible",
  },
  { number: "5400", name: "Payroll taxes and benefits", type: "expense" },
  { number: "5500", name: "Insurance", type: "expense" },
  { number: "5600", name: "Permits and licenses", type: "expense" },
  { number: "5610", name: "Fuel tax", type: "expense" },
  { number: "5700", name: "Truck and trailer lease payments", type: "expense" },
  { number: "5900", name: "Other operating costs", type: "expense" },
  { number: "6000", name: "Office and administration", type: "expense" },
  { number: "6100", name: "Factoring fees", type: "expense" },
  { number: "6200", name: "Bad debt", type: "expense" },
  { number: "6300", name: "Interest", type: "expense" },
  { number: "6400", name: "Depreciation", type: "expense" },
];
