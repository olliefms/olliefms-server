// The shared suite against plain Ory Hydra (AUTH_MATRIX_IDPS=hydra).
import { describeIssuer } from "../suite.js";
import { matrixEnabled } from "./harness.js";
import { startHydra } from "./hydra/fixture.js";

describeIssuer({
  name: "hydra",
  enabled: matrixEnabled("hydra"),
  caps: {
    // The consent app grants requested ∩ bundle.
    bundles: true,
    serviceSubIsClientId: true,
    foreignScopes: true,
    otherAudience: true,
    // Without the audience parameter, aud is [].
    serviceWithoutAudience: true,
    userinfo: true,
    audienceIsClientId: false,
  },
  idTokenRefusal: "wrong audience",
  start: startHydra,
});
