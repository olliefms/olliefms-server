import { capabilityName, listActions } from "../actions/registry.js";

// Device credentials are the core's own, so both modes have them.
const COMMON_CAPABILITIES = ["auth.device-credentials", "events.stream"];
// The built-in account features. External mode mounts none of them.
const BUILTIN_CAPABILITIES: string[] = [];
// Access tokens from an external OpenID Connect provider.
const EXTERNAL_CAPABILITIES = ["auth.oidc"];

export function collectCapabilities(external = false): string[] {
  const mode = external ? EXTERNAL_CAPABILITIES : BUILTIN_CAPABILITIES;
  return [...new Set([...listActions().map(capabilityName), ...COMMON_CAPABILITIES, ...mode])].sort();
}
