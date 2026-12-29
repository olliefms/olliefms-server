import type { SignedIn } from "../core/auth/principal.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import type { FeaturesOff } from "../features/catalog.js";
import type { Wanted } from "../performance/store.js";

// Which of the company's figures a caller is given: those they could add up
// themselves from the records they may read. The :self scopes give none, since
// every figure is about the whole company.
// - work (trips, miles, on time): trips:read and stops:read; by truck,
//   assets:read as well.
// - revenue, and by customer: loads:read and rates:read, which show a load's
//   customer and its revenue.
// - spending: expenses:read, while the company uses expenses.

export function figuresFor(p: SignedIn, off: FeaturesOff): Wanted {
  const may = (...scopes: Parameters<typeof hasScope>[1][]) => scopes.every((s) => hasScope(p.scopes, s));
  const work = may(SCOPE.tripsRead, SCOPE.stopsRead);
  return {
    work,
    trucks: work && may(SCOPE.assetsRead),
    revenue: may(SCOPE.loadsRead, SCOPE.ratesRead),
    spending: may(SCOPE.expensesRead) && !off.has("expenses"),
  };
}
