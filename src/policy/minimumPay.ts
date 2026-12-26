import { hasScope, SCOPE } from "../core/auth/scopes.js";
import { registerChangeView } from "../events/changes.js";
import { registerEventVisibility } from "../events/policy.js";
import { MINIMUM_PAY_TERMS_KIND, TERMS_FIELDS, type TermsFields } from "../minimumPay/terms.js";

// Who sees minimum pay terms: they are pay rates, so pay:read reads them and
// pay:write sets them. What they came to is on the driver's statement.

registerEventVisibility(
  MINIMUM_PAY_TERMS_KIND,
  (p) => p.kind !== "anonymous" && hasScope(p.scopes, SCOPE.payRead),
);
registerChangeView<TermsFields>(MINIMUM_PAY_TERMS_KIND, {
  view: (t) => ({ ...t }),
  mask: () => TERMS_FIELDS,
});
