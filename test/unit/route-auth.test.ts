import { beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { registerAction, resetRegistry } from "../../src/actions/registry.js";
import { DEFAULT_SCOPE_PREFIX, fromWire, toWire } from "../../src/core/auth/prefix.js";
import { ALL_SCOPES, SCOPE, SCOPE_CATALOG, type Scope, scopeDef } from "../../src/core/auth/scopes.js";
import { AUTHORIZATION_SERVER_ROUTES } from "../../src/idp/oauthRoutes.js";
import { declareRoute, honoPath, type RouteAuth, routeAuthOf } from "../../src/policy/credentials.js";
import { FIELD_SCOPES_IN_USE } from "../../src/policy/fieldScopes.js";
import { fields, internal } from "../../src/policy/present.js";
import { ALLOW } from "../../src/policy/types.js";
import { stubApp } from "../helpers/stubApp.js";

const PROBE = "POST /v1/probes/{id}/probe";

// Operations in the document.
const PUBLIC_OPERATIONS = [
  "GET /v1/system/health",
  "GET /v1/system/version",
  // What the sign-in page shows of the company, for an app's own page before it.
  "GET /v1/brand",
  "POST /v1/devices/pair",
  "POST /v1/devices/{id}/unlock",
  "GET /v1/document-links/{id}/{page}",
  // Only the link behind the name opens the answer (src/agentLinks/routes.ts).
  "GET /v1/agent-links/{name}",
  // The single-use state is the credential (src/modules/routes.ts).
  "GET /v1/modules/{name}/connect/callback",
  // The link's token is the credential (src/tracking/routes.ts).
  "GET /v1/tracking/{token}",
  "POST /v1/tracking/{token}/subscriptions",
  "POST /v1/tracking/{token}/webhooks",
];

const AUTHENTICATED_OPERATIONS = [
  "PUT /v1/agent-links/{name}",
  "DELETE /v1/agent-links/{name}",
  "GET /v1/attention",
  "GET /v1/attention/counts",
  "GET /v1/me",
  "GET /v1/system/actions",
];

type Published = { scopes: string[] };
const wire = (scope: Scope) => toWire(scope, DEFAULT_SCOPE_PREFIX);
const any = (...scopes: Scope[]): Published => ({ scopes: scopes.map(wire) });

const SCOPED_OPERATIONS: Record<string, Published> = {
  "GET /v1/events": any(SCOPE.eventsRead),
  "GET /v1/events/stream": any(SCOPE.eventsRead),
  "GET /v1/notifications": any(SCOPE.notificationsRead),
  "GET /v1/notifications/stream": any(SCOPE.notificationsRead),
  "POST /v1/notifications/read": any(SCOPE.notificationsWrite),
  "POST /v1/notifications/{id}/read": any(SCOPE.notificationsWrite),
  "GET /v1/me/notification-settings": any(SCOPE.notificationsRead),
  "PUT /v1/me/notification-settings": any(SCOPE.notificationsWrite),
  "GET /v1/system/email": any(SCOPE.systemAdmin),
  "PUT /v1/system/email/smtp": any(SCOPE.systemAdmin),
  "DELETE /v1/system/email/smtp": any(SCOPE.systemAdmin),
  "POST /v1/system/email/test": any(SCOPE.systemAdmin),
  "GET /v1/system/email/messages": any(SCOPE.systemAdmin),
  "GET /v1/system/email/suppressions": any(SCOPE.systemAdmin),
  "DELETE /v1/system/email/suppressions/{address}": any(SCOPE.systemAdmin),
  "GET /v1/system/brand": any(SCOPE.systemAdmin),
  "GET /v1/system/brand/palettes": any(SCOPE.systemAdmin),
  "PATCH /v1/system/brand": any(SCOPE.systemAdmin),
  "PUT /v1/system/brand/logo": any(SCOPE.systemAdmin),
  "DELETE /v1/system/brand/logo": any(SCOPE.systemAdmin),
  "GET /v1/system/brand/theme": any(SCOPE.systemAdmin),
  "PUT /v1/system/brand/theme": any(SCOPE.systemAdmin),
  "DELETE /v1/system/brand/theme": any(SCOPE.systemAdmin),
  "GET /v1/loads/{id}/tracking": any(SCOPE.loadsRead),
  "PATCH /v1/loads/{id}/tracking": any(SCOPE.loadsWrite),
  "POST /v1/loads/{id}/tracking/links": any(SCOPE.loadsWrite),
  "DELETE /v1/loads/{id}/tracking/links/{linkId}": any(SCOPE.loadsWrite),
  "POST /v1/loads/{id}/tracking/links/{linkId}/send": any(SCOPE.loadsWrite),
  "PATCH /v1/loads/{id}/tracking/links/{linkId}": any(SCOPE.loadsWrite),
  "DELETE /v1/loads/{id}/tracking/webhooks/{webhookId}": any(SCOPE.loadsWrite),
  "GET /v1/customers/{id}/tracking": any(SCOPE.customersRead),
  "PATCH /v1/customers/{id}/tracking": any(SCOPE.customersWrite),
  "POST /v1/customers/{id}/tracking/contacts": any(SCOPE.customersWrite),
  "DELETE /v1/customers/{id}/tracking/contacts/{contactId}": any(SCOPE.customersWrite),
  "GET /v1/customers/{id}/tracking/webhooks": any(SCOPE.customersRead),
  "POST /v1/customers/{id}/tracking/webhooks": any(SCOPE.customersWrite),
  "PATCH /v1/customers/{id}/tracking/webhooks/{webhookId}": any(SCOPE.customersWrite),
  "DELETE /v1/customers/{id}/tracking/webhooks/{webhookId}": any(SCOPE.customersWrite),
  "POST /v1/customers/{id}/tracking/webhooks/{webhookId}/rotate-secret": any(SCOPE.customersWrite),
  "GET /v1/customers/{id}/tracking/webhooks/{webhookId}/deliveries": any(SCOPE.customersRead),
  "GET /v1/settings/fleet": any(SCOPE.systemAdmin),
  "PATCH /v1/settings/fleet": any(SCOPE.systemAdmin),
  "GET /v1/settings/features": any(SCOPE.systemAdmin),
  "PATCH /v1/settings/features": any(SCOPE.systemAdmin),
  "GET /v1/settings/chrome": any(SCOPE.systemAdmin),
  "PATCH /v1/settings/chrome": any(SCOPE.systemAdmin),
  "GET /v1/settings/support-access": any(SCOPE.systemAdmin),
  "POST /v1/instance/tenants/{slug}/support-look": any(SCOPE.instanceSupport),
  "GET /v1/instance/usage": any(SCOPE.instanceRead),
  "GET /v1/instance/tenants": any(SCOPE.instanceRead),
  "POST /v1/instance/tenants": any(SCOPE.instanceProvision, SCOPE.instanceWrite),
  "GET /v1/instance/tenants/{slug}": any(SCOPE.instanceRead),
  "GET /v1/instance/tenants/{slug}/truck-activity": any(SCOPE.instanceRead),
  "POST /v1/instance/tenants/{slug}/owner-invitation": any(SCOPE.instanceProvision, SCOPE.instanceWrite),
  "PUT /v1/instance/tenants/{slug}/suspension": any(SCOPE.instanceWrite),
  "DELETE /v1/instance/tenants/{slug}/suspension": any(SCOPE.instanceWrite),
  "PUT /v1/instance/tenants/{slug}/closure": any(SCOPE.instanceWrite),
  "DELETE /v1/instance/tenants/{slug}/closure": any(SCOPE.instanceWrite),
  "PUT /v1/instance/tenants/{slug}/deletion": any(SCOPE.instanceWrite),
  "DELETE /v1/instance/tenants/{slug}/deletion": any(SCOPE.instanceWrite),
  "GET /v1/export": any(SCOPE.companyExport),
  "GET /v1/export/records": any(SCOPE.companyExport),
  "GET /v1/export/files": any(SCOPE.companyExport),
  "GET /v1/imports/v2": any(SCOPE.companyImport),
  "PUT /v1/imports/v2/export": any(SCOPE.companyImport),
  "DELETE /v1/imports/v2/export": any(SCOPE.companyImport),
  "PUT /v1/imports/v2/parts/{sha256}": any(SCOPE.companyImport),
  "POST /v1/imports/v2/trials": any(SCOPE.companyImport),
  "POST /v1/imports/v2/trials/{id}/import": any(SCOPE.companyImport),
  "GET /v1/imports/v2/runs/{id}": any(SCOPE.companyImport),
  "GET /v1/imports/v2/runs/{id}/report": any(SCOPE.companyImport),
  "GET /v1/modules": any(SCOPE.systemAdmin),
  "GET /v1/modules/{name}": any(SCOPE.systemAdmin),
  "PATCH /v1/modules/{name}": any(SCOPE.systemAdmin),
  "GET /v1/modules/{name}/settings": any(SCOPE.systemAdmin),
  "PUT /v1/modules/{name}/settings": any(SCOPE.systemAdmin),
  "POST /v1/modules/{name}/connect": any(SCOPE.systemAdmin),
  "DELETE /v1/modules/{name}/connect": any(SCOPE.systemAdmin),
  "GET /v1/push/key": any(SCOPE.notificationsRead),
  "GET /v1/push/subscriptions": any(SCOPE.notificationsRead),
  "POST /v1/push/subscriptions": any(SCOPE.notificationsWrite),
  "DELETE /v1/push/subscriptions/{id}": any(SCOPE.notificationsWrite),
  "GET /v1/webhooks": any(SCOPE.webhooksRead),
  "POST /v1/webhooks": any(SCOPE.webhooksWrite),
  "GET /v1/webhooks/{id}": any(SCOPE.webhooksRead),
  "PATCH /v1/webhooks/{id}": any(SCOPE.webhooksWrite),
  "DELETE /v1/webhooks/{id}": any(SCOPE.webhooksWrite),
  "POST /v1/webhooks/{id}/rotate-secret": any(SCOPE.webhooksWrite),
  "POST /v1/webhooks/{id}/ping": any(SCOPE.webhooksWrite),
  "GET /v1/webhooks/{id}/deliveries": any(SCOPE.webhooksRead),
  "POST /v1/webhooks/{id}/deliveries/{deliveryId}/retry": any(SCOPE.webhooksWrite),
  "GET /v1/admin/webhooks": any(SCOPE.systemAdmin),
  "PUT /v1/admin/webhooks/{id}/disabled": any(SCOPE.systemAdmin),
  "GET /v1/principals": any(SCOPE.usersRead),
  "GET /v1/principals/{id}": any(SCOPE.usersRead),
  "POST /v1/principals/{id}/disable": any(SCOPE.usersWrite),
  "POST /v1/principals/{id}/enable": any(SCOPE.usersWrite),
  "GET /v1/terminals": any(SCOPE.terminalsRead),
  "POST /v1/terminals": any(SCOPE.terminalsWrite),
  "GET /v1/terminals/{id}": any(SCOPE.terminalsRead),
  "PATCH /v1/terminals/{id}": any(SCOPE.terminalsWrite),
  "GET /v1/facilities": any(SCOPE.facilitiesRead),
  "POST /v1/facilities": any(SCOPE.facilitiesWrite),
  "GET /v1/facilities/{id}": any(SCOPE.facilitiesRead),
  "PATCH /v1/facilities/{id}": any(SCOPE.facilitiesWrite),
  "DELETE /v1/facilities/{id}": any(SCOPE.facilitiesDelete),
  "POST /v1/facilities/{id}/geocode": any(SCOPE.facilitiesWrite),
  "GET /v1/me/driver": any(SCOPE.meRead),
  "PATCH /v1/me/driver": any(SCOPE.meWrite),
  "GET /v1/drivers": any(SCOPE.driversRead),
  "POST /v1/drivers": any(SCOPE.driversWrite),
  "GET /v1/drivers/{id}": any(SCOPE.driversRead),
  "PATCH /v1/drivers/{id}": any(SCOPE.driversWrite),
  "DELETE /v1/drivers/{id}": any(SCOPE.driversDelete),
  "GET /v1/trucks": any(SCOPE.assetsRead),
  "POST /v1/trucks": any(SCOPE.assetsWrite),
  "GET /v1/trucks/{id}": any(SCOPE.assetsRead),
  "PATCH /v1/trucks/{id}": any(SCOPE.assetsWrite),
  "DELETE /v1/trucks/{id}": any(SCOPE.assetsDelete),
  "GET /v1/trailers": any(SCOPE.assetsRead),
  "POST /v1/trailers": any(SCOPE.assetsWrite),
  "GET /v1/trailers/{id}": any(SCOPE.assetsRead),
  "PATCH /v1/trailers/{id}": any(SCOPE.assetsWrite),
  "DELETE /v1/trailers/{id}": any(SCOPE.assetsDelete),
  "PUT /v1/trucks/{id}/roster": any(SCOPE.assetsWrite),
  "PUT /v1/trucks/{id}/trailers": any(SCOPE.assetsWrite),
  "GET /v1/customers": any(SCOPE.customersRead),
  "POST /v1/customers": any(SCOPE.customersWrite),
  "GET /v1/customers/{id}": any(SCOPE.customersRead),
  "PATCH /v1/customers/{id}": any(SCOPE.customersWrite),
  "GET /v1/loads": any(SCOPE.loadsRead, SCOPE.loadsReadSelf),
  "POST /v1/loads": any(SCOPE.loadsWrite),
  "GET /v1/loads/{id}": any(SCOPE.loadsRead, SCOPE.loadsReadSelf),
  "GET /v1/loads/{id}/route": any(SCOPE.loadsRead),
  "PATCH /v1/loads/{id}": any(SCOPE.loadsWrite),
  "DELETE /v1/loads/{id}": any(SCOPE.loadsDelete),
  "PATCH /v1/loads/{id}/stops/{stopId}": any(SCOPE.loadsWrite),
  "PUT /v1/loads/{id}/cancellation": any(SCOPE.loadsCancel),
  "DELETE /v1/loads/{id}/cancellation": any(SCOPE.loadsCancel),
  "GET /v1/expenses": any(SCOPE.expensesRead, SCOPE.expensesReadSelf),
  "GET /v1/performance": any(SCOPE.tripsRead, SCOPE.loadsRead, SCOPE.expensesRead),
  "GET /v1/expenses/totals": any(SCOPE.expensesRead, SCOPE.expensesReadSelf),
  "GET /v1/expenses/{id}": any(SCOPE.expensesRead, SCOPE.expensesReadSelf),
  "POST /v1/expenses": any(SCOPE.expensesWrite, SCOPE.expensesWriteSelf),
  "PATCH /v1/expenses/{id}": any(SCOPE.expensesWrite, SCOPE.expensesWriteSelf),
  "DELETE /v1/expenses/{id}": any(SCOPE.expensesDelete, SCOPE.expensesWrite, SCOPE.expensesWriteSelf),
  "POST /v1/expenses/{id}/review": any(SCOPE.expensesReview),
  "POST /v1/expenses/{id}/resubmit": any(SCOPE.expensesWrite, SCOPE.expensesWriteSelf),
  "POST /v1/expenses/{id}/void": any(SCOPE.expensesReview),
  "GET /v1/driver-reimbursements": any(SCOPE.driverSettlementsRead),
  "POST /v1/driver-reimbursements": any(SCOPE.driverSettlementsWrite),
  "GET /v1/driver-reimbursements/{id}": any(SCOPE.driverSettlementsRead),
  "POST /v1/driver-reimbursements/{id}/undo": any(SCOPE.driverSettlementsWrite),
  "GET /v1/tolls/accounts": any(SCOPE.expensesRead),
  "POST /v1/tolls/accounts": any(SCOPE.expensesWrite),
  "PATCH /v1/tolls/accounts/{id}": any(SCOPE.expensesWrite),
  "GET /v1/tolls/tags": any(SCOPE.expensesRead),
  "POST /v1/tolls/tags": any(SCOPE.expensesWrite),
  "PATCH /v1/tolls/tags/{id}": any(SCOPE.expensesWrite),
  "DELETE /v1/tolls/tags/{id}": any(SCOPE.expensesWrite),
  "POST /v1/tolls/accounts/{id}/import-preview": any(SCOPE.expensesWrite),
  "POST /v1/tolls/accounts/{id}/imports": any(SCOPE.expensesWrite),
  "GET /v1/tolls/imports": any(SCOPE.expensesRead),
  "DELETE /v1/tolls/imports/{id}": any(SCOPE.expensesWrite),
  "GET /v1/tolls/accounts/{id}/payments": any(SCOPE.expensesRead),
  "POST /v1/tolls/accounts/{id}/payments": any(SCOPE.expensesWrite),
  "DELETE /v1/tolls/payments/{id}": any(SCOPE.expensesWrite),
  "GET /v1/tolls/charges": any(SCOPE.expensesRead, SCOPE.expensesReadSelf),
  "PATCH /v1/tolls/charges/{id}": any(SCOPE.expensesWrite),
  "POST /v1/tolls/match": any(SCOPE.expensesWrite),
  "GET /v1/tolls/totals": any(SCOPE.expensesRead),
  "POST /v1/tolls/book": any(SCOPE.expensesWrite),
  "PUT /v1/tolls/expenses/{id}": any(SCOPE.expensesWrite),
  "DELETE /v1/tolls/expenses/{id}": any(SCOPE.expensesWrite),
  "GET /v1/settlements": any(SCOPE.driverSettlementsRead, SCOPE.driverSettlementsReadSelf),
  "GET /v1/settlements/{id}": any(SCOPE.driverSettlementsRead, SCOPE.driverSettlementsReadSelf),
  "GET /v1/settlements/{id}/pdf": any(SCOPE.driverSettlementsRead, SCOPE.driverSettlementsReadSelf),
  "POST /v1/settlements": any(SCOPE.driverSettlementsWrite),
  "POST /v1/settlements/run": any(SCOPE.driverSettlementsWrite),
  "PATCH /v1/settlements/{id}": any(SCOPE.driverSettlementsWrite),
  "DELETE /v1/settlements/{id}": any(SCOPE.driverSettlementsWrite),
  "POST /v1/settlements/{id}/holds": any(SCOPE.driverSettlementsWrite),
  "POST /v1/settlements/{id}/approve": any(SCOPE.driverSettlementsWrite),
  "POST /v1/settlements/{id}/reopen": any(SCOPE.driverSettlementsWrite),
  "POST /v1/settlements/{id}/payment": any(SCOPE.driverSettlementsWrite),
  "GET /v1/bonus-programs": any(SCOPE.driverSettlementsRead),
  "POST /v1/bonus-programs": any(SCOPE.payWrite),
  "GET /v1/bonus-programs/{id}": any(SCOPE.driverSettlementsRead),
  "PATCH /v1/bonus-programs/{id}": any(SCOPE.payWrite),
  "DELETE /v1/bonus-programs/{id}": any(SCOPE.payWrite),
  // And driver-settlements:read, which its handler asks for.
  "POST /v1/bonus-programs/preview": any(SCOPE.payWrite),
  "GET /v1/bonus-programs/{id}/results": any(SCOPE.driverSettlementsRead),
  "GET /v1/bonus-awards/review": any(SCOPE.driverSettlementsRead),
  "POST /v1/bonus-awards": any(SCOPE.driverSettlementsWrite),
  "GET /v1/bonus-awards": any(SCOPE.driverSettlementsRead),
  "GET /v1/bonus-awards/{id}": any(SCOPE.driverSettlementsRead),
  "POST /v1/bonus-awards/{id}/undo": any(SCOPE.driverSettlementsWrite),
  "POST /v1/bonus-awards/{id}/keep": any(SCOPE.driverSettlementsWrite),
  "GET /v1/drivers/{id}/bonuses": any(SCOPE.driverSettlementsRead, SCOPE.driverSettlementsReadSelf),
  "PUT /v1/trips/{id}/stops/{stopId}/bonus-excuses/{what}": any(SCOPE.driverSettlementsWrite),
  "DELETE /v1/trips/{id}/stops/{stopId}/bonus-excuses/{what}": any(SCOPE.driverSettlementsWrite),
  "GET /v1/drivers/{id}/referral": any(SCOPE.driversRead),
  "PUT /v1/drivers/{id}/referral": any(SCOPE.driversWrite),
  "GET /v1/safety-records": any(SCOPE.complianceRead),
  "POST /v1/safety-records": any(SCOPE.complianceWrite),
  "GET /v1/safety-records/{id}": any(SCOPE.complianceRead),
  "PATCH /v1/safety-records/{id}": any(SCOPE.complianceWrite),
  "POST /v1/safety-records/{id}/void": any(SCOPE.complianceWrite),
  "GET /v1/driver-measures": any(SCOPE.complianceRead),
  "PUT /v1/driver-measures": any(SCOPE.complianceWrite),
  "GET /v1/pay-adjustments": any(SCOPE.driverSettlementsRead),
  "GET /v1/pay-adjustments/{id}": any(SCOPE.driverSettlementsRead),
  "POST /v1/pay-adjustments": any(SCOPE.driverSettlementsWrite),
  "PATCH /v1/pay-adjustments/{id}": any(SCOPE.driverSettlementsWrite),
  "POST /v1/pay-adjustments/{id}/void": any(SCOPE.driverSettlementsWrite),
  "GET /v1/drivers/{id}/pay-deductions": any(SCOPE.driverSettlementsRead, SCOPE.driverSettlementsReadSelf),
  "POST /v1/pay-deductions": any(SCOPE.driverSettlementsWrite),
  "PATCH /v1/pay-deductions/{id}": any(SCOPE.driverSettlementsWrite),
  "GET /v1/drivers/{id}/escrow-accounts": any(SCOPE.driverSettlementsRead, SCOPE.driverSettlementsReadSelf),
  "GET /v1/escrow-accounts/{id}": any(SCOPE.driverSettlementsRead, SCOPE.driverSettlementsReadSelf),
  "POST /v1/escrow-accounts": any(SCOPE.driverSettlementsWrite),
  "PATCH /v1/escrow-accounts/{id}": any(SCOPE.driverSettlementsWrite),
  "POST /v1/escrow-accounts/{id}/entries": any(SCOPE.driverSettlementsWrite),
  "GET /v1/pay-plans": any(SCOPE.payRead),
  "POST /v1/pay-plans": any(SCOPE.payWrite),
  "GET /v1/pay-plans/{id}": any(SCOPE.payRead),
  "PATCH /v1/pay-plans/{id}": any(SCOPE.payWrite),
  "POST /v1/pay-plans/preview": any(SCOPE.payWrite),
  "POST /v1/pay-plans/from-terminals": any(SCOPE.payWrite),
  "GET /v1/pay-plans/{id}/per-diem": any(SCOPE.payRead),
  "PUT /v1/pay-plans/{id}/per-diem": any(SCOPE.payWrite),
  "GET /v1/pay-plans/{id}/minimum-pay": any(SCOPE.payRead),
  "PUT /v1/pay-plans/{id}/minimum-pay": any(SCOPE.payWrite),
  "DELETE /v1/pay-plans/{id}/minimum-pay": any(SCOPE.payWrite),
  "GET /v1/drivers/{id}/pay": any(SCOPE.payRead),
  "GET /v1/fleets": any(SCOPE.terminalsRead),
  "POST /v1/fleets": any(SCOPE.terminalsWrite),
  "GET /v1/fleets/{id}": any(SCOPE.terminalsRead),
  "PATCH /v1/fleets/{id}": any(SCOPE.terminalsWrite),
  "POST /v1/fleets/{id}/members": any(SCOPE.driversWrite, SCOPE.assetsWrite),
  "GET /v1/settings/time-zone": any(SCOPE.terminalsRead),
  "PUT /v1/settings/time-zone": any(SCOPE.terminalsWrite),
  "GET /v1/settings/pay-schedule": any(SCOPE.driverSettlementsRead),
  "PUT /v1/settings/pay-schedule": any(SCOPE.driverSettlementsWrite),
  "GET /v1/settings/minimum-pay": any(SCOPE.payRead),
  "PUT /v1/settings/minimum-pay": any(SCOPE.payWrite),
  "DELETE /v1/settings/minimum-pay": any(SCOPE.payWrite),
  "GET /v1/drivers/{id}/minimum-pay": any(SCOPE.payRead),
  "PUT /v1/drivers/{id}/minimum-pay": any(SCOPE.payWrite),
  "DELETE /v1/drivers/{id}/minimum-pay": any(SCOPE.payWrite),
  "GET /v1/settings/per-diem": any(SCOPE.payRead),
  "PUT /v1/settings/per-diem": any(SCOPE.payWrite),
  "GET /v1/terminals/{id}/per-diem": any(SCOPE.payRead),
  "PUT /v1/terminals/{id}/per-diem": any(SCOPE.payWrite),
  "GET /v1/drivers/{id}/per-diem": any(SCOPE.payRead),
  "PUT /v1/drivers/{id}/per-diem": any(SCOPE.payWrite),
  "GET /v1/drivers/{id}/days-away": any(SCOPE.driverSettlementsRead, SCOPE.driverSettlementsReadSelf),
  "GET /v1/drivers/{id}/days-away/pdf": any(SCOPE.driverSettlementsRead, SCOPE.driverSettlementsReadSelf),
  "POST /v1/drivers/{id}/days-away/corrections": any(SCOPE.driverSettlementsWrite),
  "GET /v1/maintenance": any(SCOPE.maintenanceRead),
  "POST /v1/maintenance": any(SCOPE.maintenanceWrite),
  "GET /v1/maintenance/due": any(SCOPE.maintenanceRead),
  "GET /v1/maintenance/costs": any(SCOPE.maintenanceRead),
  "GET /v1/maintenance/defects": any(SCOPE.maintenanceRead),
  "GET /v1/maintenance/defects/{id}": any(SCOPE.maintenanceRead),
  "POST /v1/maintenance/defects/{id}/close": any(SCOPE.maintenanceWrite),
  "PATCH /v1/me": any(SCOPE.meWrite),
  "GET /v1/me/equipment": any(SCOPE.meRead),
  "GET /v1/me/permit-book": any(SCOPE.meRead),
  "GET /v1/me/apps": any(SCOPE.meRead),
  "GET /v1/me/changes": any(SCOPE.meRead),
  "GET /v1/me/changes/stream": any(SCOPE.meRead),
  "PUT /v1/me/health": any(SCOPE.positionsWriteSelf),
  "GET /v1/me/permit-book/pdf": any(SCOPE.meRead),
  "GET /v1/me/permit-book/documents/{id}/pages/{page}": any(SCOPE.meRead),
  "GET /v1/me/trip-changes": any(SCOPE.tripsReadSelf),
  "PUT /v1/me/trip-changes/{tripId}": any(SCOPE.stopsWriteSelf),
  "PUT /v1/me/equipment/trailers": any(SCOPE.assetsWriteSelf),
  "GET /v1/me/equipment/trailers/available": any(SCOPE.assetsWriteSelf),
  "GET /v1/maintenance/inspections": any(SCOPE.maintenanceRead),
  "GET /v1/maintenance/inspections/checklist": any(SCOPE.maintenanceRead),
  "PATCH /v1/maintenance/inspections/checklist": any(SCOPE.maintenanceWrite),
  "GET /v1/maintenance/inspections/{id}": any(SCOPE.maintenanceRead),
  "GET /v1/maintenance/inspections/{id}/pdf": any(SCOPE.maintenanceRead),
  "GET /v1/me/inspections": any(SCOPE.maintenanceReadSelf),
  "POST /v1/me/inspections": any(SCOPE.maintenanceWriteSelf),
  "GET /v1/me/inspections/form": any(SCOPE.maintenanceReadSelf),
  "GET /v1/me/inspections/{id}": any(SCOPE.maintenanceReadSelf),
  "GET /v1/me/inspections/{id}/pdf": any(SCOPE.maintenanceReadSelf),
  "POST /v1/me/inspections/{id}/review": any(SCOPE.maintenanceWriteSelf),
  "POST /v1/me/defects": any(SCOPE.maintenanceWriteSelf),
  "GET /v1/me/defects/{id}": any(SCOPE.maintenanceReadSelf),
  "POST /v1/me/defects/{id}/acknowledge": any(SCOPE.maintenanceWriteSelf),
  "POST /v1/me/sign-out-everywhere": any(SCOPE.meWrite),
  "GET /v1/maintenance/{id}": any(SCOPE.maintenanceRead),
  "PATCH /v1/maintenance/{id}": any(SCOPE.maintenanceWrite),
  "DELETE /v1/maintenance/{id}": any(SCOPE.maintenanceDelete),
  "POST /v1/maintenance/{id}/complete": any(SCOPE.maintenanceWrite),
  "POST /v1/maintenance/{id}/cancel": any(SCOPE.maintenanceWrite),
  "POST /v1/maintenance/{id}/reopen": any(SCOPE.maintenanceWrite),
  "GET /v1/maintenance/programs": any(SCOPE.maintenanceRead),
  "POST /v1/maintenance/programs": any(SCOPE.maintenanceWrite),
  "GET /v1/maintenance/programs/{id}": any(SCOPE.maintenanceRead),
  "PATCH /v1/maintenance/programs/{id}": any(SCOPE.maintenanceWrite),
  "POST /v1/maintenance/programs/{id}/units": any(SCOPE.maintenanceWrite),
  "PATCH /v1/maintenance/programs/{id}/units/{unitId}": any(SCOPE.maintenanceWrite),
  "DELETE /v1/maintenance/programs/{id}/units/{unitId}": any(SCOPE.maintenanceWrite),
  "GET /v1/compliance/types": any(SCOPE.complianceRead),
  "GET /v1/compliance/records": any(SCOPE.complianceRead),
  "POST /v1/compliance/records": any(SCOPE.complianceWrite),
  "GET /v1/compliance/records/{id}": any(SCOPE.complianceRead),
  "PATCH /v1/compliance/records/{id}": any(SCOPE.complianceWrite),
  "POST /v1/compliance/records/{id}/renew": any(SCOPE.complianceWrite),
  "GET /v1/compliance/records/{id}/schedule": any(SCOPE.complianceRead),
  "POST /v1/compliance/records/{id}/schedule": any(SCOPE.complianceWrite),
  "POST /v1/compliance/records/{id}/schedule/{entryId}/remove": any(SCOPE.complianceWrite),
  "POST /v1/compliance/records/{id}/certificates/send": any(SCOPE.complianceWrite),
  "POST /v1/compliance/records/{id}/certificates/request": any(SCOPE.complianceWrite),
  "GET /v1/leases": any(SCOPE.complianceRead),
  "GET /v1/leases/{id}": any(SCOPE.complianceRead),
  "POST /v1/leases": any(SCOPE.complianceWrite),
  "PATCH /v1/leases/{id}": any(SCOPE.complianceWrite),
  "POST /v1/leases/{id}/trucks": any(SCOPE.complianceWrite),
  "POST /v1/leases/{id}/trucks/{entryId}/remove": any(SCOPE.complianceWrite),
  "GET /v1/customers/{id}/insurance-requirements": any(SCOPE.customersRead),
  "PUT /v1/customers/{id}/insurance-requirements": any(SCOPE.customersWrite),
  "GET /v1/customers/{id}/insurance-check": any(SCOPE.complianceRead),
  "GET /v1/ifta/profile": any(SCOPE.iftaRead),
  "PUT /v1/ifta/profile": any(SCOPE.iftaWrite),
  "GET /v1/ifta/distance": any(SCOPE.iftaRead),
  "POST /v1/ifta/distance/recompute": any(SCOPE.iftaWrite),
  "GET /v1/ifta/trucks/{id}/days": any(SCOPE.iftaRead),
  "GET /v1/ifta/trip-sheets": any(SCOPE.iftaRead),
  "POST /v1/ifta/trip-sheets": any(SCOPE.iftaWrite),
  "GET /v1/ifta/trip-sheets/{id}": any(SCOPE.iftaRead),
  "PATCH /v1/ifta/trip-sheets/{id}": any(SCOPE.iftaWrite),
  "GET /v1/ifta/rates": any(SCOPE.iftaRead),
  "GET /v1/ifta/returns/{quarter}": any(SCOPE.iftaRead),
  "POST /v1/ifta/returns/{quarter}/filings": any(SCOPE.iftaWrite),
  "GET /v1/ifta/returns/{quarter}/filings/{version}": any(SCOPE.iftaRead),
  "PATCH /v1/ifta/returns/{quarter}/filings/{version}": any(SCOPE.iftaWrite),
  "GET /v1/ifta/carrier-check/{quarter}": any(SCOPE.iftaRead),
  "GET /v1/ifta/returns/{quarter}/csv": any(SCOPE.iftaRead),
  "GET /v1/ifta/returns/{quarter}/pdf": any(SCOPE.iftaRead),
  "GET /v1/ifta/returns/{quarter}/audit": any(SCOPE.iftaRead),
  "GET /v1/ifta/trucks/{id}/positions.csv": any(SCOPE.iftaRead),
  "GET /v1/accounting/books": any(SCOPE.accountingRead),
  "POST /v1/accounting/books": any(SCOPE.accountingWrite),
  "PATCH /v1/accounting/books": any(SCOPE.accountingWrite),
  "GET /v1/accounting/accounts": any(SCOPE.accountingRead),
  "POST /v1/accounting/accounts": any(SCOPE.accountingWrite),
  "PATCH /v1/accounting/accounts/{id}": any(SCOPE.accountingWrite),
  "GET /v1/accounting/accounts/{id}/ledger": any(SCOPE.accountingRead),
  "GET /v1/accounting/rules": any(SCOPE.accountingRead),
  "PUT /v1/accounting/rules/{key}": any(SCOPE.accountingWrite),
  "GET /v1/accounting/entries": any(SCOPE.accountingRead),
  "GET /v1/accounting/entries/{id}": any(SCOPE.accountingRead),
  "POST /v1/accounting/entries": any(SCOPE.accountingWrite),
  "POST /v1/accounting/entries/{id}/reverse": any(SCOPE.accountingWrite),
  "GET /v1/accounting/close": any(SCOPE.accountingRead),
  "POST /v1/accounting/close": any(SCOPE.accountingWrite),
  "POST /v1/accounting/reopen": any(SCOPE.accountingWrite),
  "GET /v1/accounting/closes": any(SCOPE.accountingRead),
  "GET /v1/accounting/reports/trial-balance": any(SCOPE.accountingRead),
  "GET /v1/accounting/reports/balance-sheet": any(SCOPE.accountingRead),
  "GET /v1/accounting/reports/profit-and-loss": any(SCOPE.accountingRead),
  "GET /v1/accounting/checks": any(SCOPE.accountingRead),
  "POST /v1/accounting/exports": any(SCOPE.accountingWrite),
  "GET /v1/accounting/exports": any(SCOPE.accountingRead),
  "GET /v1/accounting/exports/{id}/csv": any(SCOPE.accountingRead),
  "GET /v1/accounting/vendors": any(SCOPE.accountingRead),
  "POST /v1/accounting/vendors": any(SCOPE.accountingWrite),
  "GET /v1/accounting/vendors/{id}": any(SCOPE.accountingRead),
  "PATCH /v1/accounting/vendors/{id}": any(SCOPE.accountingWrite),
  "GET /v1/accounting/bills": any(SCOPE.accountingRead),
  "POST /v1/accounting/bills": any(SCOPE.accountingWrite),
  "GET /v1/accounting/bills/{id}": any(SCOPE.accountingRead),
  "PATCH /v1/accounting/bills/{id}": any(SCOPE.accountingWrite),
  "POST /v1/accounting/bills/{id}/void": any(SCOPE.accountingWrite),
  "GET /v1/accounting/bill-payments": any(SCOPE.accountingRead),
  "POST /v1/accounting/bill-payments": any(SCOPE.accountingWrite),
  "GET /v1/accounting/bill-payments/{id}": any(SCOPE.accountingRead),
  "POST /v1/accounting/bill-payments/{id}/void": any(SCOPE.accountingWrite),
  "GET /v1/accounting/payables/expenses": any(SCOPE.accountingRead),
  "GET /v1/accounting/payables/aging": any(SCOPE.accountingRead),
  "GET /v1/accounting/reports/1099": any(SCOPE.accountingRead),
  "GET /v1/accounting/bank-accounts": any(SCOPE.accountingRead),
  "POST /v1/accounting/bank-accounts": any(SCOPE.accountingWrite),
  "GET /v1/accounting/bank-accounts/{id}": any(SCOPE.accountingRead),
  "PATCH /v1/accounting/bank-accounts/{id}": any(SCOPE.accountingWrite),
  "GET /v1/accounting/bank-accounts/{id}/imports": any(SCOPE.accountingRead),
  "POST /v1/accounting/bank-accounts/{id}/imports": any(SCOPE.accountingWrite),
  "POST /v1/accounting/bank-accounts/{id}/imports/preview": any(SCOPE.accountingRead),
  "POST /v1/accounting/bank-imports/{id}/undo": any(SCOPE.accountingWrite),
  "GET /v1/accounting/bank-accounts/{id}/lines": any(SCOPE.accountingRead),
  "PATCH /v1/accounting/bank-lines/{id}": any(SCOPE.accountingWrite),
  "GET /v1/accounting/bank-accounts/{id}/suggestions": any(SCOPE.accountingRead),
  "GET /v1/accounting/bank-accounts/{id}/matches": any(SCOPE.accountingRead),
  "POST /v1/accounting/bank-accounts/{id}/matches": any(SCOPE.accountingWrite),
  "POST /v1/accounting/bank-accounts/{id}/clear": any(SCOPE.accountingWrite),
  "POST /v1/accounting/bank-matches/{id}/undo": any(SCOPE.accountingWrite),
  "GET /v1/accounting/bank-accounts/{id}/worksheet": any(SCOPE.accountingRead),
  "GET /v1/accounting/bank-accounts/{id}/reconciliations": any(SCOPE.accountingRead),
  "POST /v1/accounting/bank-accounts/{id}/reconciliations": any(SCOPE.accountingWrite),
  "GET /v1/accounting/bank-reconciliations/{id}": any(SCOPE.accountingRead),
  "POST /v1/accounting/bank-reconciliations/{id}/reopen": any(SCOPE.accountingWrite),
  "GET /v1/hos/hours": any(SCOPE.hosRead, SCOPE.hosReadSelf),
  "POST /v1/hos/hours": any(SCOPE.hosWrite, SCOPE.hosWriteSelf),
  "GET /v1/hos/available": any(SCOPE.hosRead, SCOPE.hosReadSelf),
  "POST /v1/hos/plan": any(SCOPE.hosRead, SCOPE.hosReadSelf),
  "GET /v1/trips/{id}/route": any(SCOPE.stopsRead, SCOPE.stopsReadSelf),
  "GET /v1/trips/{id}/hours-plan": any(SCOPE.hosRead, SCOPE.hosReadSelf),
  "GET /v1/trips/{id}/tips": any(SCOPE.stopsRead, SCOPE.stopsReadSelf),
  "POST /v1/trips/{id}/stops/{stopId}/tips": any(SCOPE.stopsWrite, SCOPE.stopsWriteSelf),
  "POST /v1/trips/{id}/stops/{stopId}/tips/{tipId}/votes": any(SCOPE.stopsWrite, SCOPE.stopsWriteSelf),
  "GET /v1/facility-tips": any(SCOPE.facilitiesRead),
  "POST /v1/facility-tips": any(SCOPE.facilitiesWrite),
  "GET /v1/facility-tips/{id}": any(SCOPE.facilitiesRead),
  "PATCH /v1/facility-tips/{id}": any(SCOPE.facilitiesWrite, SCOPE.stopsWriteSelf),
  "GET /v1/scale-tickets": any(SCOPE.scaleTicketsRead, SCOPE.scaleTicketsReadSelf),
  "POST /v1/scale-tickets": any(SCOPE.scaleTicketsWrite, SCOPE.scaleTicketsWriteSelf),
  "GET /v1/scale-tickets/{id}": any(SCOPE.scaleTicketsRead, SCOPE.scaleTicketsReadSelf),
  "PATCH /v1/scale-tickets/{id}": any(SCOPE.scaleTicketsWrite, SCOPE.scaleTicketsWriteSelf),
  "POST /v1/scale-tickets/{id}/void": any(SCOPE.scaleTicketsWrite, SCOPE.scaleTicketsWriteSelf),
  "GET /v1/invoices": any(SCOPE.loadsRead),
  "GET /v1/invoices/{id}": any(SCOPE.loadsRead),
  "GET /v1/invoices/{id}/pdf": any(SCOPE.loadsRead),
  "GET /v1/invoices/{id}/deliveries": any(SCOPE.loadsRead),
  "POST /v1/invoices/{id}/send": any(SCOPE.loadsInvoice),
  "POST /v1/invoices": any(SCOPE.loadsInvoice),
  "PATCH /v1/invoices/{id}": any(SCOPE.loadsInvoice),
  "POST /v1/invoices/{id}/void": any(SCOPE.loadsInvoice),
  "PUT /v1/invoices/{id}/payment": any(SCOPE.loadsInvoice),
  "DELETE /v1/invoices/{id}/payment": any(SCOPE.loadsInvoice),
  "GET /v1/carrier-statements": any(SCOPE.revenueSettlementsRead),
  "GET /v1/carrier-statements/loads": any(SCOPE.revenueSettlementsRead),
  "GET /v1/carrier-statements/{id}": any(SCOPE.revenueSettlementsRead),
  "POST /v1/carrier-statements/preview": any(SCOPE.revenueSettlementsRead),
  "POST /v1/carrier-statements": any(SCOPE.revenueSettlementsWrite),
  "PATCH /v1/carrier-statements/{id}": any(SCOPE.revenueSettlementsWrite),
  "DELETE /v1/carrier-statements/{id}": any(SCOPE.revenueSettlementsWrite),
  "POST /v1/carrier-statements/{id}/record": any(SCOPE.revenueSettlementsWrite),
  "POST /v1/carrier-statements/{id}/void": any(SCOPE.revenueSettlementsWrite),
  "GET /v1/payments": any(SCOPE.revenueSettlementsRead),
  "GET /v1/payments/{id}": any(SCOPE.revenueSettlementsRead),
  "POST /v1/payments": any(SCOPE.revenueSettlementsWrite),
  "POST /v1/payments/{id}/applications": any(SCOPE.revenueSettlementsWrite),
  "POST /v1/payments/{id}/applications/{applicationId}/reverse": any(SCOPE.revenueSettlementsWrite),
  "POST /v1/payments/{id}/void": any(SCOPE.revenueSettlementsWrite),
  "POST /v1/payments/{id}/refunds": any(SCOPE.revenueSettlementsWrite),
  "POST /v1/payments/{id}/refunds/{refundId}/reverse": any(SCOPE.revenueSettlementsWrite),
  "POST /v1/payments/match": any(SCOPE.revenueSettlementsRead),
  "GET /v1/invoices/{id}/payments": any(SCOPE.revenueSettlementsRead),
  "POST /v1/invoices/{id}/adjustments": any(SCOPE.revenueSettlementsWrite),
  "POST /v1/invoices/{id}/adjustments/{adjustmentId}/reverse": any(SCOPE.revenueSettlementsWrite),
  "GET /v1/invoices/{id}/collection-notes": any(SCOPE.revenueSettlementsRead),
  "POST /v1/invoices/{id}/collection-notes": any(SCOPE.revenueSettlementsWrite),
  "GET /v1/receivables/aging": any(SCOPE.revenueSettlementsRead),
  "GET /v1/receivables/short-pays": any(SCOPE.revenueSettlementsRead),
  "GET /v1/customers/{id}/account": any(SCOPE.revenueSettlementsRead),
  "POST /v1/customers/{id}/statements": any(SCOPE.revenueSettlementsWrite),
  "GET /v1/customers/{id}/statements": any(SCOPE.revenueSettlementsRead),
  "GET /v1/customers/{id}/statements/{statementId}/pdf": any(SCOPE.revenueSettlementsRead),
  "GET /v1/factors": any(SCOPE.revenueSettlementsRead),
  "POST /v1/factors": any(SCOPE.revenueSettlementsWrite),
  "GET /v1/factors/{id}": any(SCOPE.revenueSettlementsRead),
  "PATCH /v1/factors/{id}": any(SCOPE.revenueSettlementsWrite),
  "POST /v1/factors/{id}/archive": any(SCOPE.revenueSettlementsWrite),
  "GET /v1/factors/{id}/ledger": any(SCOPE.revenueSettlementsRead),
  "POST /v1/factors/{id}/entries": any(SCOPE.revenueSettlementsWrite),
  "POST /v1/factors/{id}/entries/{entryId}/reverse": any(SCOPE.revenueSettlementsWrite),
  "GET /v1/factors/{id}/summary": any(SCOPE.revenueSettlementsRead),
  "GET /v1/customers/{id}/factoring": any(SCOPE.revenueSettlementsRead),
  "PUT /v1/customers/{id}/factoring": any(SCOPE.revenueSettlementsWrite),
  "PUT /v1/customers/{id}/factoring/notices/{factorId}": any(SCOPE.revenueSettlementsWrite),
  "GET /v1/invoices/{id}/factoring": any(SCOPE.revenueSettlementsRead),
  "PUT /v1/invoices/{id}/factoring": any(SCOPE.revenueSettlementsWrite),
  "GET /v1/factoring/schedules": any(SCOPE.revenueSettlementsRead),
  "POST /v1/factoring/schedules": any(SCOPE.revenueSettlementsWrite),
  "GET /v1/factoring/schedules/{id}": any(SCOPE.revenueSettlementsRead),
  "POST /v1/factoring/schedules/{id}/invoices": any(SCOPE.revenueSettlementsWrite),
  "DELETE /v1/factoring/schedules/{id}/invoices/{invoiceId}": any(SCOPE.revenueSettlementsWrite),
  "POST /v1/factoring/schedules/{id}/submit": any(SCOPE.revenueSettlementsWrite),
  "POST /v1/factoring/schedules/{id}/invoices/{invoiceId}/reject": any(SCOPE.revenueSettlementsWrite),
  "POST /v1/factoring/schedules/{id}/fund": any(SCOPE.revenueSettlementsWrite),
  "GET /v1/factoring/schedules/{id}/pdf": any(SCOPE.revenueSettlementsRead),
  "GET /v1/trips": any(SCOPE.tripsRead, SCOPE.tripsReadSelf),
  "POST /v1/trips/{id}/check-calls": any(SCOPE.checkCallsWrite, SCOPE.checkCallsWriteSelf),
  "GET /v1/check-calls": any(SCOPE.checkCallsRead, SCOPE.checkCallsReadSelf),
  "GET /v1/check-calls/{id}": any(SCOPE.checkCallsRead, SCOPE.checkCallsReadSelf),
  "POST /v1/positions": any(SCOPE.positionsWrite, SCOPE.positionsWriteSelf),
  "GET /v1/positions": any(SCOPE.positionsRead),
  "GET /v1/positions/latest": any(SCOPE.positionsRead, SCOPE.positionsReadSelf),
  "POST /v1/documents": any(SCOPE.blobsWrite, SCOPE.blobsWriteSelf),
  "GET /v1/documents": any(SCOPE.blobsRead, SCOPE.blobsReadSelf),
  "GET /v1/documents/{id}": any(SCOPE.blobsRead, SCOPE.blobsReadSelf),
  "PATCH /v1/documents/{id}": any(SCOPE.blobsWrite, SCOPE.blobsWriteSelf),
  "DELETE /v1/documents/{id}": any(SCOPE.blobsDelete, SCOPE.blobsWrite, SCOPE.blobsWriteSelf),
  "GET /v1/documents/{id}/pages/{page}/content": any(SCOPE.blobsRead, SCOPE.blobsReadSelf),
  "POST /v1/documents/{id}/pages/{page}/link": any(SCOPE.blobsRead, SCOPE.blobsReadSelf),
  "GET /v1/documents/{id}/accesses": any(SCOPE.blobsRead),
  "GET /v1/settings/required-documents": any(SCOPE.customersRead),
  "PUT /v1/settings/required-documents": any(SCOPE.customersWrite),
  "POST /v1/trips": any(SCOPE.tripsWrite),
  "GET /v1/trips/{id}": any(SCOPE.tripsRead, SCOPE.tripsReadSelf),
  "PATCH /v1/trips/{id}": any(SCOPE.tripsWrite),
  "PATCH /v1/trips/{id}/pay": any(SCOPE.payWrite),
  "DELETE /v1/trips/{id}": any(SCOPE.tripsDelete),
  "GET /v1/trips/{id}/stops": any(SCOPE.stopsRead, SCOPE.stopsReadSelf),
  "PATCH /v1/trips/{id}/stops/{stopId}": any(SCOPE.stopsWrite, SCOPE.stopsWriteSelf),
  "PUT /v1/trips/{id}/dispatch": any(SCOPE.tripsWrite),
  "DELETE /v1/trips/{id}/dispatch": any(SCOPE.tripsWrite),
  "PUT /v1/trips/{id}/confirmations/{driverId}": any(SCOPE.tripsWrite),
  "PUT /v1/trips/{id}/cancellation": any(SCOPE.tripsWrite),
  "DELETE /v1/trips/{id}/cancellation": any(SCOPE.tripsWrite),
  "PUT /v1/trips/{id}/completion": any(SCOPE.tripsWrite),
  "DELETE /v1/trips/{id}/completion": any(SCOPE.tripsWrite),
  "DELETE /v1/users/{id}/credentials/{credId}": any(SCOPE.usersWrite),
  "GET /v1/users/{id}/credentials": any(SCOPE.usersRead),
  "GET /v1/idp/company-sign-in": any(SCOPE.systemAdmin),
  "PUT /v1/idp/company-sign-in": any(SCOPE.systemAdmin),
  "DELETE /v1/idp/company-sign-in": any(SCOPE.systemAdmin),
  "DELETE /v1/idp/users/{id}/company-sign-in": any(SCOPE.usersWrite),
  "GET /v1/idp/clients": any(SCOPE.systemAdmin),
  "GET /v1/idp/clients/{clientId}": any(SCOPE.systemAdmin),
  "POST /v1/idp/clients": any(SCOPE.systemAdmin),
  "POST /v1/idp/clients/{clientId}/disable": any(SCOPE.systemAdmin),
  "POST /v1/idp/clients/{clientId}/enable": any(SCOPE.systemAdmin),
  "POST /v1/idp/clients/{clientId}/rotate-secret": any(SCOPE.systemAdmin),
  "DELETE /v1/idp/clients/{clientId}": any(SCOPE.systemAdmin),
  "GET /v1/idp/users": any(SCOPE.usersRead),
  "GET /v1/idp/users/{id}": any(SCOPE.usersRead),
  "POST /v1/idp/users": any(SCOPE.usersWrite),
  "POST /v1/idp/users/{id}/disable": any(SCOPE.usersWrite),
  "POST /v1/idp/users/{id}/enable": any(SCOPE.usersWrite),
  "PUT /v1/idp/users/{id}/roles": any(SCOPE.usersWrite),
  "PUT /v1/idp/users/{id}/scopes": any(SCOPE.usersWrite),
  "POST /v1/idp/users/{id}/password": any(SCOPE.usersWrite),
  "POST /v1/idp/users/{id}/links": any(SCOPE.usersWrite),
  "POST /v1/idp/users/{id}/sign-out": any(SCOPE.usersWrite),
  "GET /v1/devices": any(SCOPE.devicesRead),
  "GET /v1/devices/{id}": any(SCOPE.devicesRead),
  "POST /v1/devices": any(SCOPE.devicesWrite),
  "POST /v1/devices/pairing-codes": any(SCOPE.devicesWrite),
  "GET /v1/devices/pairing-codes/{id}": any(SCOPE.devicesRead),
  "DELETE /v1/devices/pairing-codes/{id}": any(SCOPE.devicesWrite),
  "GET /v1/settings/truck-tablets": any(SCOPE.devicesRead),
  "PATCH /v1/settings/truck-tablets": any(SCOPE.devicesWrite),
  "GET /v1/trucks/{id}/tablet-settings": any(SCOPE.devicesRead),
  "PATCH /v1/trucks/{id}/tablet-settings": any(SCOPE.devicesWrite),
  "POST /v1/devices/{id}/rotate-secret": any(SCOPE.devicesWrite),
  "POST /v1/devices/{id}/revoke": any(SCOPE.devicesWrite),
  [PROBE]: any(SCOPE.maintenanceDelete),
};

// Mounted routes the document does not describe.
const PUBLIC_UNDOCUMENTED = [
  // The authorization server's routes: OAuth endpoints, documents and pages.
  ...AUTHORIZATION_SERVER_ROUTES.map((r) => `${r.method} ${r.path}`),
  "GET /.well-known/oauth-protected-resource",
  "GET /.well-known/oauth-protected-resource/mcp",
  "GET /llms.txt",
  // A tenant's logo, for its tracking page and email (src/email/routes.ts).
  "GET /brand/logo/:file",
  "GET /brand/theme/:file",
  // The public tracking page and its one-click unsubscribe (src/tracking/routes.ts).
  "GET /track/:token",
  "GET /track/:token/unsubscribe",
  "POST /track/:token/unsubscribe",
  // Signing up for updates on the page, and confirming an email sign-up.
  "GET /track/:token/updates",
  "POST /track/:token/updates/email",
  "POST /track/:token/updates/webhook",
  "GET /track/:token/confirm/:code",
  "POST /track/:token/confirm/:code",
  "GET /openapi.json",
];

const AUTHENTICATED_UNDOCUMENTED: string[] = [];

const METHODS = new Set(["get", "put", "post", "delete", "options", "head", "patch", "trace"]);

type Operation = { "x-required-scopes"?: string[]; "x-own-session-without-scope"?: boolean };

let routes: Map<string, RouteAuth | undefined>;
let operations: Map<string, Operation>;

beforeAll(async () => {
  resetRegistry();
  registerAction({
    resource: "probes",
    name: "probe",
    scope: SCOPE.maintenanceDelete,
    summary: "Covers action routes",
    input: z.object({}),
    output: z.object({}),
    mcp: { name: "probe", description: "probe" },
    policy: {
      listFilter: () => null,
      canRead: () => true,
      fieldMask: () => fields<{ id: string }>()("id"),
      canAct: () => ALLOW,
    },
    load: async () => internal({ id: "probe" }),
    handler: async (_ctx, row) => row,
  });
  const app = stubApp();
  const mounted = app.routes.filter((r) => r.method !== "ALL");
  routes = new Map(mounted.map((r) => [`${r.method} ${r.path}`, routeAuthOf(r.method, r.path)]));
  const doc = (await (await app.request("/openapi.json")).json()) as {
    paths: Record<string, Record<string, Operation>>;
  };
  operations = new Map(
    Object.entries(doc.paths).flatMap(([path, item]) =>
      Object.entries(item)
        .filter(([method]) => METHODS.has(method))
        .map(([method, operation]) => [`${method.toUpperCase()} ${path}`, operation] as const),
    ),
  );
});

const operationsWhere = (match: (scopes: string[] | undefined) => boolean) =>
  [...operations]
    .filter(([, operation]) => match(operation["x-required-scopes"]))
    .map(([key]) => key)
    .sort();

const scopedKeys = () => operationsWhere((scopes) => scopes !== undefined && scopes.length > 0);

describe("document walk", () => {
  it("omits x-required-scopes on the public operations only", () => {
    expect(operationsWhere((scopes) => scopes === undefined)).toEqual([...PUBLIC_OPERATIONS].sort());
  });

  it("lists no scope on the sign-in only operations", () => {
    expect(operationsWhere((scopes) => scopes?.length === 0)).toEqual([...AUTHENTICATED_OPERATIONS].sort());
  });

  it("names catalog scopes in wire form, each once", () => {
    for (const [key, operation] of operations) {
      const listed = operation["x-required-scopes"] ?? [];
      expect(
        listed.filter((name) => fromWire(name, DEFAULT_SCOPE_PREFIX) === null),
        key,
      ).toEqual([]);
      expect(new Set(listed).size, key).toBe(listed.length);
    }
  });

  it("publishes the scopes of every scoped operation, actions included", () => {
    const published = scopedKeys().map((key) => [
      key,
      { scopes: operations.get(key)?.["x-required-scopes"] },
    ]);
    expect(Object.fromEntries(published)).toEqual(SCOPED_OPERATIONS);
  });

  it("marks no own-session exemption: every caller needs the scope", () => {
    expect([...operations].filter(([, operation]) => "x-own-session-without-scope" in operation)).toEqual([]);
  });
});

const undocumented = (kind: RouteAuth["kind"]) => {
  const documented = new Set([...operations.keys()].map(honoPath));
  return [...routes]
    .filter(([key, auth]) => auth?.kind === kind && !documented.has(key))
    .map(([key]) => key)
    .sort();
};

// Scopes a route requires, and field scopes a policy or write uses.
const usedScopes = () =>
  new Set([
    ...[...routes]
      .filter(([key]) => key !== honoPath(PROBE))
      .flatMap(([, auth]) => (auth?.kind === "scoped" ? [...auth.scopes] : [])),
    ...FIELD_SCOPES_IN_USE,
  ]);

describe("route walk", () => {
  it("declares an auth requirement for every mounted route", () => {
    expect([...routes].filter(([, auth]) => !auth).map(([key]) => key)).toEqual([]);
  });

  it("documents only routes that are mounted", () => {
    expect([...operations.keys()].map(honoPath).filter((key) => !routes.has(key))).toEqual([]);
  });

  it("allows anonymous callers on the listed undocumented routes only", () => {
    expect(undocumented("public")).toEqual([...PUBLIC_UNDOCUMENTED].sort());
  });

  it("requires sign-in but no scope on the listed undocumented routes only", () => {
    expect(undocumented("authenticated")).toEqual([...AUTHENTICATED_UNDOCUMENTED].sort());
  });

  it("documents every scoped route", () => {
    expect(undocumented("scoped")).toEqual([]);
  });

  it("uses or reserves every catalog scope that is not backlog", () => {
    const used = usedScopes();
    expect(
      ALL_SCOPES.filter((s) => !SCOPE_CATALOG[s].backlog && !SCOPE_CATALOG[s].reserved && !used.has(s)),
    ).toEqual([]);
  });

  it("reserves no scope a route already uses", () => {
    expect([...usedScopes()].filter((s) => scopeDef(s).reserved)).toEqual([]);
  });

  it("reads a requirement by OpenAPI or hono template", () => {
    expect(routeAuthOf("get", "/v1/users/{id}/credentials")).toEqual({
      kind: "scoped",
      scopes: [SCOPE.usersRead],
    });
    expect(routeAuthOf("PUT", "/v1/users/:id/credentials")).toBeUndefined();
  });
});

describe("declaring a route twice", () => {
  const path = "/v1/declared-twice";
  const scoped: RouteAuth = { kind: "scoped", scopes: [SCOPE.usersRead, SCOPE.usersWrite] };

  it("accepts the same requirement and refuses a different one", () => {
    declareRoute("GET", path, scoped);
    expect(() =>
      declareRoute("GET", path, { kind: "scoped", scopes: [SCOPE.usersWrite, SCOPE.usersRead] }),
    ).not.toThrow();
    const different: RouteAuth[] = [
      { kind: "public" },
      { kind: "authenticated" },
      { kind: "scoped", scopes: [SCOPE.usersRead] },
    ];
    for (const auth of different) {
      expect(() => declareRoute("GET", path, auth)).toThrow(/different auth requirement/);
    }
    expect(routeAuthOf("GET", path)).toEqual(scoped);
  });
});
