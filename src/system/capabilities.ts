import { capabilityName, listActions } from "../actions/registry.js";

export const FEATURE_CAPABILITIES = ["events.stream", "auth.device-sessions", "auth.api-keys"];

export function collectCapabilities(): string[] {
  return [...new Set([...listActions().map(capabilityName), ...FEATURE_CAPABILITIES])].sort();
}
