import { SCOPE, type Scope } from "../core/auth/scopes.js";

// Scopes that guard fields rather than routes: one unmasks fields in a
// response (through scopeMask), or lets a write set them. No route declares
// them, so the route walk counts these as in use. A policy or route that
// starts using a field scope adds it here.
export const FIELD_SCOPES_IN_USE: ReadonlySet<Scope> = new Set([
  // Pay rates on drivers and terminals (src/policy/drivers.ts, src/policy/terminals.ts).
  SCOPE.payRead,
  SCOPE.payWrite,
  // Revenue lines on loads and invoices, customer credit exposure (src/policy/loads.ts,
  // src/policy/invoices.ts, src/policy/customers.ts, src/loads/routes.ts).
  SCOPE.ratesRead,
  SCOPE.ratesWrite,
  // A driver's date of birth and licence number (src/policy/drivers.ts).
  SCOPE.complianceRead,
]);
