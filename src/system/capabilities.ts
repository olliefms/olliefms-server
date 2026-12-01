import { capabilityName, listActions } from "../actions/registry.js";

const COMMON_CAPABILITIES = ["events.stream"];
// The built-in account features. External mode mounts none of them.
const BUILTIN_CAPABILITIES = ["auth.device-sessions", "auth.api-keys"];
// Access tokens from an external OpenID Connect provider.
const EXTERNAL_CAPABILITIES = ["auth.oidc"];

export function collectCapabilities(external = false): string[] {
  const mode = external ? EXTERNAL_CAPABILITIES : BUILTIN_CAPABILITIES;
  return [...new Set([...listActions().map(capabilityName), ...COMMON_CAPABILITIES, ...mode])].sort();
}
