import { capabilityName, listActions } from "../actions/registry.js";

// Device credentials are the core's own, so both modes have them. Both modes
// take OpenID Connect access tokens: an external provider's, or the built-in one's.
const COMMON_CAPABILITIES = ["auth.device-credentials", "auth.oidc", "events.stream"];

// builtin: the built-in identity provider's own (idp.builtin), which it names in
// built-in mode. External mode does not load it, so it has none.
export function collectCapabilities(external = false, builtin: readonly string[] = []): string[] {
  const mode = external ? [] : builtin;
  return [...new Set([...listActions().map(capabilityName), ...COMMON_CAPABILITIES, ...mode])].sort();
}
