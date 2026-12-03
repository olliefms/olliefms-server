// Dex's configuration for the matrix. It holds no scope: Dex cannot issue an
// API's scopes at all, which is the point of this fixture.
export const DEX_USER = { email: "owner@matrix.test", username: "owner", password: "password" };
export const WEB = { id: "fleet-web", secret: "fleet-web-secret-for-the-matrix" };
export const API = { id: "olliefms-api", secret: "olliefms-api-secret-for-the-matrix" };
const REDIRECT_URI = "http://127.0.0.1:9/callback";
// bcrypt of "password", the hash Dex's own example configuration uses.
const PASSWORD_HASH = "$2a$10$2b2cU8CPhOTaGrs1HRQuAueS7JTT5ZHsHSzYiFPm1leZck7Mc8T4W";

export function dexConfig(issuer: string): string {
  return [
    `issuer: ${issuer}`,
    "storage:",
    "  type: memory",
    "web:",
    "  http: 0.0.0.0:5556",
    "oauth2:",
    "  passwordConnector: local",
    "  skipApprovalScreen: true",
    "  grantTypes: [authorization_code, refresh_token, password]",
    "enablePasswordDB: true",
    "staticPasswords:",
    `  - email: "${DEX_USER.email}"`,
    `    hash: "${PASSWORD_HASH}"`,
    `    username: "${DEX_USER.username}"`,
    '    userID: "08a8684b-db88-4b73-90a9-3cd1661f5466"',
    "staticClients:",
    `  - id: ${WEB.id}`,
    `    secret: ${WEB.secret}`,
    "    name: Fleet web",
    `    redirectURIs: ["${REDIRECT_URI}"]`,
    `  - id: ${API.id}`,
    `    secret: ${API.secret}`,
    "    name: olliefms API",
    `    redirectURIs: ["${REDIRECT_URI}"]`,
    `    trustedPeers: [${WEB.id}]`,
    "",
  ].join("\n");
}
