// The shared suite against Authentik (AUTH_MATRIX_IDPS=authentik).
import { describeIssuer } from "../suite.js";
import { startAuthentik } from "./authentik/fixture.js";
import { matrixEnabled } from "./harness.js";

describeIssuer({
  name: "authentik",
  enabled: matrixEnabled("authentik"),
  caps: {
    // A scope mapping filters requested scopes by the bundles of the user's groups.
    bundles: true,
    // Service accounts are users with app passwords: sub is their username.
    serviceSubIsClientId: false,
    foreignScopes: true,
    // iss is per provider, so another provider's token fails on iss before aud.
    otherAudience: false,
    // aud is always the client id.
    serviceWithoutAudience: false,
    userinfo: true,
    audienceIsClientId: true,
  },
  idTokenRefusal: "missing client",
  start: startAuthentik,
  startTimeoutMs: 600_000,
});
