import { asc, desc, eq, sql } from "drizzle-orm";
import { setCompanyTimeZone } from "../company/timeZone.js";
import type { SignedIn } from "../core/auth/principal.js";
import type { Tx } from "../db/client.js";
import {
  driver,
  getTenantSetting,
  PAY_RATE_FIELDS,
  payPlan,
  perDiemTerms,
  terminal,
} from "../db/schema/index.js";
import { changePayload } from "../events/changes.js";
import { COMPANY_TIME_ZONE_SETTING, fleetEvent, lockFleet } from "../fleet/common.js";
import { DRIVER_KIND } from "../fleet/kinds.js";
import { conflict } from "../http/problems.js";
import { fieldsOf, isSet } from "../perDiem/terms.js";
import { lockTerminals } from "../terminals/store.js";
import { differences, payOfDrivers } from "./pay.js";
import { companyPlan, type PayPlanRow, ratesIn, scheduleIn } from "./resolve.js";
import { planEvent, scheduleColumns } from "./store.js";

// Takes a company from paying by terminal to paying by plan (PP8): each
// different set of terminal pay settings becomes a plan, the main terminal's
// the company's, and every driver is put on the plan with the pay they have.
// Nobody's pay changes: every driver's is compared before and after, and the
// whole move is undone on any difference. Trips already sent and statements
// keep what they have. The terminals' own columns stay as they were, unread.

const unique = (names: Set<string>, wanted: string) => {
  let name = wanted;
  for (let n = 2; names.has(name.toLowerCase()); n++) name = `${wanted.slice(0, 190)} (${n})`;
  names.add(name.toLowerCase());
  return name;
};

export type Moved = {
  // False: the company had plans already, and nothing was done.
  moved: boolean;
  plans: Array<{ id: string; name: string; terminals: string[] }>;
  // Drivers with no terminal, who have no rates but their own.
  withoutTerminal: Array<{ id: string; name: string }>;
};

export async function moveToPlans(tx: Tx, actor: SignedIn, now = new Date()): Promise<Moved> {
  // Terminals and who is based at them stay as they are until commit.
  await lockFleet(tx);
  if (await companyPlan(tx)) return { moved: false, plans: [], withoutTerminal: [] };
  await lockTerminals(tx);
  const terminals = await tx
    .select()
    .from(terminal)
    .orderBy(desc(terminal.isDefault), sql`${terminal.archivedAt} asc nulls first`, asc(terminal.id));
  const crew = await tx.select().from(driver).orderBy(asc(driver.id));
  const ids = crew.map((d) => d.id);
  const before = await payOfDrivers(tx, ids);
  const daily = new Map(
    (await tx.select().from(perDiemTerms)).flatMap((r) =>
      r.terminalId ? [[r.terminalId, fieldsOf(r)] as const] : [],
    ),
  );

  const settingsOf = (t: (typeof terminals)[number]) => {
    const terms = daily.get(t.id);
    return { rates: ratesIn(t), schedule: scheduleIn(t), perDiem: terms && isSet(terms) ? terms : null };
  };
  type Settings = ReturnType<typeof settingsOf>;
  const blank = (s: Settings) =>
    s.perDiem === null && s.schedule === null && PAY_RATE_FIELDS.every((f) => s.rates[f] === null);
  const names = new Set<string>();
  const made = new Map<string, PayPlanRow>();
  const add = async (name: string, s: Settings, more: { isDefault: boolean; archivedAt: Date | null }) => {
    const key = JSON.stringify(s);
    const has = made.get(key);
    if (has) return has;
    const [row] = await tx
      .insert(payPlan)
      .values({
        name: unique(names, name),
        ...s.rates,
        ...scheduleColumns(s.schedule),
        perDiem: s.perDiem,
        ...more,
        createdBy: actor.principalId,
      })
      .returning();
    if (!row) throw new Error("moveToPlans: insert returned no row");
    made.set(key, row);
    planEvent(tx, actor, "created", row.id, { name: row.name, isDefault: row.isDefault });
    return row;
  };

  // The main terminal's settings become the company's plan. With no terminal
  // the company's plan sets nothing.
  const main = terminals.find((t) => t.isDefault);
  const none: Settings = {
    rates: Object.fromEntries(PAY_RATE_FIELDS.map((f) => [f, null])) as Settings["rates"],
    schedule: null,
    perDiem: null,
  };
  const mains = main ? settingsOf(main) : none;
  const company = await add(main && !blank(mains) ? main.name : "Company", mains, {
    isDefault: true,
    archivedAt: null,
  });
  const at = new Map<string, PayPlanRow>();
  const becomes = async (t: (typeof terminals)[number]) => {
    const plan = await add(t.name, settingsOf(t), {
      isDefault: false,
      archivedAt: t.archivedAt === null ? null : now,
    });
    at.set(t.id, plan);
    await tx.update(terminal).set({ payPlanId: plan.id }).where(eq(terminal.id, t.id));
  };
  // Those in use first, so an archived plan is only ever one nobody active needs.
  for (const t of terminals.filter((t) => t.archivedAt === null)) await becomes(t);

  // With no terminal a driver had no rates but their own, and per diem as at
  // the main terminal.
  const loose = crew.filter((d) => d.terminalId === null);
  const forLoose = loose.length
    ? await add("No terminal", { ...none, perDiem: mains.perDiem }, { isDefault: false, archivedAt: null })
    : company;
  for (const t of terminals.filter((t) => t.archivedAt !== null)) await becomes(t);
  for (const d of crew) {
    const plan = d.terminalId ? at.get(d.terminalId) : forLoose;
    if (!plan || plan.id === company.id) continue;
    const [row] = await tx.update(driver).set({ payPlanId: plan.id }).where(eq(driver.id, d.id)).returning();
    if (row)
      fleetEvent(tx, actor, DRIVER_KIND, "updated", d.id, changePayload(DRIVER_KIND, d, row, ["payPlanId"]));
  }

  // Its days stay counted in the main terminal's zone, whichever terminal is
  // the main one later.
  if (main && !(await getTenantSetting<string>(tx, COMPANY_TIME_ZONE_SETTING)))
    await setCompanyTimeZone(tx, actor, main.timezone);

  const after = await payOfDrivers(tx, ids);
  for (const id of ids) {
    const differs = differences(before.get(id), after.get(id));
    if (differs.length)
      throw conflict(`Nothing was moved: ${differs.join(", ")} of driver ${id} would have changed`);
  }
  return {
    moved: true,
    plans: [...made.values()].map((p) => ({
      id: p.id,
      name: p.name,
      terminals: terminals.filter((t) => at.get(t.id)?.id === p.id).map((t) => t.name),
    })),
    withoutTerminal: loose.filter((d) => d.archivedAt === null).map((d) => ({ id: d.id, name: d.name })),
  };
}
