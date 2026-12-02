// The shared suite against Keycloak (AUTH_MATRIX_IDPS=keycloak).
import { describeIssuer } from "../suite.js";
import { matrixEnabled } from "./harness.js";
import { startKeycloak } from "./keycloak/fixture.js";

describeIssuer({
  name: "keycloak",
  enabled: matrixEnabled("keycloak"),
  caps: {
    // Role scope mappings on each client scope.
    bundles: true,
    // A service account's sub is its own user id: labelled user.
    serviceSubIsClientId: false,
    foreignScopes: true,
    otherAudience: true,
    // aud comes from a default client scope, so every token has it.
    serviceWithoutAudience: false,
    userinfo: true,
    audienceIsClientId: false,
  },
  idTokenRefusal: "wrong audience",
  start: startKeycloak,
  startTimeoutMs: 300_000,
});
