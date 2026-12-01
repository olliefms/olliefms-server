import { capabilityName, listActions } from "../actions/registry.js";

// Device credentials are the core's own, so both modes have them.
const COMMON_CAPABILITIES = ["auth.device-credentials", "events.stream"];
// Access tokens from an external OpenID Connect provider.
const EXTERNAL_CAPABILITIES = ["auth.oidc"];

// builtin: the built-in identity provider's own, which it names in built-in mode.
// External mode does not load it, so it has none.
export function collectCapabilities(external = false, builtin: readonly string[] = []): string[] {
  const mode = external ? EXTERNAL_CAPABILITIES : builtin;
  return [...new Set([...listActions().map(capabilityName), ...COMMON_CAPABILITIES, ...mode])].sort();
}
