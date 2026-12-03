// The shared suite against oidc-provider, every PR: no image to pull, and it
// keeps the suite honest between matrix runs.
import { EXTERNAL_RESOURCE } from "../helpers/external.js";
import { MATRIX_USERS, matrixEmail, type RealIssuer } from "./fixture.js";
import { ALL_WIRE, FOREIGN, serviceWire } from "./idps/bundles.js";
import { OidcProviderIssuer } from "./oidcProvider.js";
import { describeIssuer } from "./suite.js";

// Its subjects are the user names; profile claims ride in the access token too.
const accounts = Object.fromEntries(
  MATRIX_USERS.map((user) => [
    user,
    { preferred_username: user, email: matrixEmail(user), email_verified: user !== "unverified" },
  ]),
);

async function start(): Promise<RealIssuer> {
  const provider = await OidcProviderIssuer.start(EXTERNAL_RESOURCE, [...ALL_WIRE, ...FOREIGN], accounts);
  return {
    name: "oidc-provider",
    issuer: provider.issuer,
    env: {},
    async userToken(user, wireScopes) {
      const access = await provider.mintAccessToken({
        subject: user,
        clientId: "fleet-web",
        scopes: wireScopes,
        openidScopes: ["profile", "email"],
      });
      return { access, id: provider.lastIdToken || null };
    },
    serviceToken: (client) =>
      provider.mintClientCredentials({ clientId: client, scopes: serviceWire(client) }),
    stop: () => provider.stop(),
  };
}

describeIssuer({
  name: "oidc-provider",
  enabled: true,
  // It grants whatever a client asks of the resource: bundles are not its job here.
  caps: {
    bundles: false,
    serviceSubIsClientId: true,
    foreignScopes: true,
    otherAudience: false,
    serviceWithoutAudience: false,
    // It refuses a token bound to a resource at userinfo.
    userinfo: false,
    audienceIsClientId: false,
  },
  idTokenRefusal: "wrong audience",
  start,
});
