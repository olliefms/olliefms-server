import type { SignedIn } from "../core/auth/principal.js";
import { hasScope, SCOPE } from "../core/auth/scopes.js";
import type { DeliveryRow, WebhookRow } from "../webhooks/store.js";

// Who may see and change a webhook, and what of it is shown. A webhook is its
// owner's alone: webhooks:read and webhooks:write reach the caller's own.
// system:admin reaches every webhook through /v1/admin/webhooks, to list and
// turn off. The secret is never shown again after it is made.

export const ownsWebhook = (p: SignedIn, row: Pick<WebhookRow, "principalId">) =>
  row.principalId === p.principalId;
export const administersWebhooks = (p: SignedIn) => hasScope(p.scopes, SCOPE.systemAdmin);

export function presentWebhook(row: WebhookRow) {
  return {
    id: row.id,
    url: row.url,
    description: row.description,
    types: row.types,
    enabled: row.status === "active",
    disabledReason: row.disabledReason,
    disabledAt: row.disabledAt?.toISOString() ?? null,
    lastSuccessAt: row.lastSuccessAt?.toISOString() ?? null,
    failedInRow: row.failedInRow,
    previousSecretExpiresAt:
      row.previousExpiresAt && row.previousExpiresAt > new Date()
        ? row.previousExpiresAt.toISOString()
        : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// For the admin list: whose it is, too.
export const presentWebhookForAdmin = (row: WebhookRow) => ({
  ...presentWebhook(row),
  principalId: row.principalId,
});

export function presentDelivery(row: DeliveryRow) {
  return {
    id: row.id,
    deliveryId: row.notificationId === null ? `ping_${row.id}` : `ntf_${row.notificationId}`,
    notificationId: row.notificationId,
    status: row.status,
    attempts: row.attempts,
    lastStatusCode: row.lastStatusCode,
    lastLatencyMs: row.lastLatencyMs,
    lastError: row.lastError,
    responseSnippet: row.responseSnippet,
    createdAt: row.createdAt.toISOString(),
    finishedAt: row.finishedAt?.toISOString() ?? null,
  };
}
