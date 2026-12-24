import { createHash, randomBytes } from "node:crypto";
import { exportJWK, generateKeyPair, type JWK, SignJWT } from "jose";
import type { ProviderFetch } from "../../src/idp/companySignIn/oidc.js";

// A company's own OpenID Connect provider, in memory and as strict as a good
// one, with a hook for each way a bad one answers.

type Claims = Record<string, unknown>;
type Keys = { privateKey: CryptoKey; jwk: JWK };
export type ProviderSpec = { issuer: string; clientId: string; clientSecret: string | null };

const newKeys = async (kid: string): Promise<Keys> => {
  const { privateKey, publicKey } = await generateKeyPair("RS256", { extractable: true });
  return { privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" } };
};

export type CompanyProvider = ProviderSpec & {
  // Every address asked, in order.
  asked: string[];
  down: boolean;
  discovery: Claims;
  // What the ID token says instead.
  claims: Claims;
  sign: null | ((claims: Claims) => Promise<string> | string);
  userinfo: Claims | null;
  // The last request a browser was sent with.
  seen: URLSearchParams;
  rotate(): Promise<void>;
  // The browser is at the provider, and this person signs in there: where it
  // is sent back to.
  signIn(authorizationUrl: string, person: Claims): string;
  fetch: ProviderFetch;
};

export async function companyProvider(spec: ProviderSpec): Promise<CompanyProvider> {
  let keys = await newKeys("k1");
  const codes = new Map<string, { query: URLSearchParams; person: Claims }>();
  const { issuer } = spec;
  const base = issuer.replace(/\/$/, "");
  const it: CompanyProvider = {
    ...spec,
    asked: [],
    down: false,
    discovery: {},
    claims: {},
    sign: null,
    userinfo: null,
    seen: new URLSearchParams(),
    async rotate() {
      keys = await newKeys(`k${randomBytes(4).toString("hex")}`);
    },
    signIn(authorizationUrl, person) {
      const url = new URL(authorizationUrl);
      if (`${url.origin}${url.pathname}` !== `${base}/auth`) throw new Error(`not the provider: ${url}`);
      const query = url.searchParams;
      it.seen = query;
      for (const [name, value] of [
        ["client_id", spec.clientId],
        ["response_type", "code"],
        ["code_challenge_method", "S256"],
      ]) {
        if (query.get(name as string) !== value) throw new Error(`${name} is ${query.get(name as string)}`);
      }
      const code = randomBytes(16).toString("base64url");
      codes.set(code, { query, person });
      const back = new URL(query.get("redirect_uri") ?? "");
      back.searchParams.set("code", code);
      back.searchParams.set("state", query.get("state") ?? "");
      back.searchParams.set("iss", issuer);
      return back.href;
    },
    fetch: async (address, request) => {
      it.asked.push(address);
      const answer = (status: number, body: unknown) => ({
        status,
        contentType: "application/json",
        cacheControl: "",
        body: JSON.stringify(body),
      });
      if (it.down) return answer(503, {});
      const path = address.startsWith(base) ? address.slice(base.length) : "";
      if (path === "/.well-known/openid-configuration") {
        return answer(200, {
          issuer,
          authorization_endpoint: `${base}/auth`,
          token_endpoint: `${base}/token`,
          jwks_uri: `${base}/keys`,
          userinfo_endpoint: `${base}/me`,
          response_types_supported: ["code"],
          id_token_signing_alg_values_supported: ["RS256"],
          authorization_response_iss_parameter_supported: true,
          ...it.discovery,
        });
      }
      if (path === "/keys") return answer(200, { keys: [keys.jwk] });
      if (path === "/me" && it.userinfo) return answer(200, it.userinfo);
      if (path !== "/token") return answer(404, {});
      const form = request?.form ?? new URLSearchParams();
      const held = codes.get(form.get("code") ?? "");
      codes.delete(form.get("code") ?? "");
      const basic = `Basic ${Buffer.from(`${spec.clientId}:${spec.clientSecret}`).toString("base64")}`;
      const known =
        spec.clientSecret === null
          ? form.get("client_id") === spec.clientId
          : request?.headers?.authorization === basic;
      const challenge = createHash("sha256")
        .update(form.get("code_verifier") ?? "")
        .digest("base64url");
      if (
        !held ||
        !known ||
        challenge !== held.query.get("code_challenge") ||
        form.get("redirect_uri") !== held.query.get("redirect_uri")
      ) {
        return answer(400, { error: "invalid_grant" });
      }
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: issuer,
        aud: spec.clientId,
        iat: now,
        exp: now + 300,
        nonce: held.query.get("nonce"),
        ...held.person,
        ...it.claims,
      };
      const token = it.sign
        ? await it.sign(claims)
        : await new SignJWT(claims)
            .setProtectedHeader({ alg: "RS256", kid: keys.jwk.kid as string })
            .sign(keys.privateKey);
      return answer(200, { access_token: "at", token_type: "Bearer", id_token: token });
    },
  };
  return it;
}
