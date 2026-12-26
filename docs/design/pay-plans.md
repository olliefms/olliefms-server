# Pay plans: decisions

A record of what was chosen on 2026-12-26, and why. How to use them:
[pay plans](../operations/pay-plans.md). The rules are in docs/STATE_MACHINES.md section 63.

The second half of taking pay off the terminal ([fleets.md](fleets.md) has the first, with the
products compared). The owner chose **pay plans, with optional fleets**: a terminal is a place, a
fleet a group, and a pay plan how someone is paid.

## What others do

[Alvys](https://docs.alvys.com/en/help/accounting-settlements/driver-rates-rules-plans-the-complete-guidex)
comes closest: reusable plans matched to drivers by fleet, type or tenure. Several can match one driver,
and its guide warns that they then stack. [LoadOps](https://help.loadops.com/driver-and-tractor-payment-terms) sets
terms on each driver or tractor; Trimble's TMW.Suite matches rate schedules to drivers through an index.

**Where we go further:**

- One plan per driver, always, so pay never stacks, and `GET /v1/drivers/{id}/pay` says which plan it is, who
  chose it, and where each rate comes from.
- Any change can be tried first: the answer names every driver whose pay would change, before and after.
- The move from the old way proves itself. Every driver's pay is compared before and after, and one difference undoes it all.

## Decisions

- **PP1. A plan holds everything about pay that a group shares:** rates, pay schedule, per diem and minimum pay. Under
  the driver's own and over the company's settings, which stay as they are for what a plan leaves out. Home for per
  diem stays with the terminal, because it is a place.
- **PP2. One plan per driver: their own, else their fleet's, else the company's.** Decided in one function
  (`payBases`, src/payPlans/resolve.ts). A list of rules by type or tenure would be shorter to set up for a large
  carrier and hard to foresee for everyone.
- **PP3. Rates don't fall through to another plan.** A rate a plan leaves out is not set. A plan reads as what it pays;
  `copyFrom` saves the typing.
- **PP4. Minimum pay counts whole, per diem field by field,** as they did between the driver and the company.
- **PP5. `pay:read` and `pay:write`, no new scope.** Which plan a driver or fleet has is shown and set with them too. So
  a dispatcher can't change pay by moving a driver to another fleet: that is 403 when the fleet pays by another plan.
  Creating a driver asks for no more than it did: one put in a fleet is paid as the fleet is.
- **PP6. Joining a plan with per diem starts that day,** and someone already on per diem keeps their first day, so no
  change of plan makes past days payable. Otherwise it is like a change of terms (PD11): what is on no approved
  statement yet is paid as the new plan has it, per diem and minimum pay alike. Someone put on a plan without per diem
  loses the days still open, so the guide says to approve first, and a preview shows it.
- **PP7. A trip keeps the rates it was sent with,** and now the plan's name as it was too.
- **PP8. A company moves once, when an administrator asks or makes its first plan.** Not in the upgrade: an older
  server may still run beside the new one, and wouldn't know plans. Each different set of terminal settings becomes one
  plan, the main terminal's the company's. Drivers with no terminal had no rates but their own, and get a plan that
  says so, rather than a raise nobody decided. No fleets are made up.
- **PP9. Programs from before plans keep working.** A terminal answers with the pay of the plan it became, and a change
  sent to it goes to that plan while nobody elsewhere is on it (else 409 `pay-plans-in-use`). A driver hired at it, in no
  fleet, gets its plan. A terminal given pay settings later gets a plan of its name, unless drivers are based there
  already. An import from v2 comes before the move: v2 keeps pay on terminals, so with plans it is refused.
- **PP10. A plan's per diem and minimum pay are kept on the plan's own row.** In the terms tables, an older server
  would take a row naming neither a terminal nor a driver for the company's.
- **PP11. A preview is the change itself, undone.** Computing it apart could disagree with what then happens.
- **PP12. Archive, never delete,** and not while active drivers or fleets name it. The company always has one plan that
  pays whoever has no other.
- **PP13. A bonus program can be for the drivers of a plan,** beside those of a fleet. It asks who the plan pays now.
