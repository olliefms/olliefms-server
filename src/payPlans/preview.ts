import { isNull } from "drizzle-orm";
import type { SignedIn } from "../core/auth/principal.js";
import type { Db, Tx } from "../db/client.js";
import { driver } from "../db/schema/index.js";
import { updateDriver } from "../drivers/store.js";
import { lockFleet } from "../fleet/common.js";
import { updateFleet } from "../fleets/store.js";
import { type TermsInput as MinimumInput, putTerms as putMinimum } from "../minimumPay/terms.js";
import { type TermsInput as PerDiemInput, putTerms as putPerDiem } from "../perDiem/terms.js";
import { moveToPlans } from "./move.js";
import { type DriverPay, differences, type PayPart, payOfDrivers } from "./pay.js";
import { type PayPlanPatch, updatePlan } from "./store.js";

// What a change would do to each driver's pay, without doing it: the change
// is made for real in a transaction that is then undone, so a preview can't
// differ from the change. Its events are never written.

export type PreviewInput =
  | { kind: "drivers"; driverIds: string[]; payPlanId: string | null }
  | { kind: "fleet"; fleetId: string; payPlanId: string | null }
  | {
      kind: "plan";
      planId: string;
      patch: PayPlanPatch;
      perDiem?: PerDiemInput | undefined;
      minimumPay?: MinimumInput | null | undefined;
    }
  | { kind: "move" };

export type Preview = {
  // Active drivers whose pay, or whose plan, would change.
  drivers: Array<{ driverId: string; name: string; changed: PayPart[]; before: DriverPay; after: DriverPay }>;
  unchanged: number;
};

class Undo extends Error {
  constructor(readonly found: Preview | undefined) {
    super("preview undone");
  }
}

// False: no such driver, fleet or plan.
async function make(tx: Tx, actor: SignedIn, input: PreviewInput): Promise<boolean> {
  if (input.kind === "move") {
    await moveToPlans(tx, actor);
    return true;
  }
  if (input.kind === "drivers") {
    for (const id of new Set(input.driverIds))
      if (!(await updateDriver(tx, actor, id, { payPlanId: input.payPlanId }))) return false;
    return true;
  }
  if (input.kind === "fleet")
    return (await updateFleet(tx, actor, input.fleetId, { payPlanId: input.payPlanId })) !== undefined;
  const { planId, patch, perDiem, minimumPay } = input;
  if (!(await updatePlan(tx, actor, planId, patch))) return false;
  if (perDiem) await putPerDiem(tx, actor, { kind: "plan", id: planId }, perDiem);
  if (minimumPay !== undefined) await putMinimum(tx, actor, { kind: "plan", id: planId }, minimumPay);
  return true;
}

export async function previewChange(
  db: Db,
  authority: (tx: Tx) => Promise<SignedIn>,
  input: PreviewInput,
): Promise<Preview | undefined> {
  try {
    return await db.transaction(async (tx): Promise<never> => {
      const actor = await authority(tx);
      // First, so nobody else's change shows as this one's.
      await lockFleet(tx);
      const ids = (await tx.select({ id: driver.id }).from(driver).where(isNull(driver.archivedAt))).map(
        (d) => d.id,
      );
      const before = await payOfDrivers(tx, ids);
      if (!(await make(tx, actor, input))) throw new Undo(undefined);
      const after = await payOfDrivers(tx, ids);
      const drivers: Preview["drivers"] = [];
      for (const [id, was] of before) {
        const now = after.get(id);
        if (!now) continue;
        const changed = differences(was, now);
        if (changed.length || was.payPlan?.id !== now.payPlan?.id)
          drivers.push({ driverId: id, name: was.name, changed, before: was, after: now });
      }
      throw new Undo({ drivers, unchanged: before.size - drivers.length });
    });
  } catch (err) {
    if (err instanceof Undo) return err.found;
    throw err;
  }
}
