import { capabilityName, listActions } from "../actions/registry.js";

// The built-in account features. External mode mounts none of them.
const BUILTIN_CAPABILITIES = ["auth.device-sessions", "auth.api-keys"];
export const FEATURE_CAPABILITIES = ["events.stream", ...BUILTIN_CAPABILITIES];

export function collectCapabilities(external = false): string[] {
  const features = external
    ? FEATURE_CAPABILITIES.filter((name) => !BUILTIN_CAPABILITIES.includes(name))
    : FEATURE_CAPABILITIES;
  return [...new Set([...listActions().map(capabilityName), ...features])].sort();
}
