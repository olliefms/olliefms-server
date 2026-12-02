// Dex, the negative case: it issues only OpenID scopes and groups, never an
// API's scopes, so its tokens carry no scope claim the server can use and
// are refused as invalid tokens (401), never accepted and never a 500.
import { type StartedTestContainer, Wait } from "testcontainers";
import { basicAuth, ensureImage, form, freePort, LoopbackContainer, loopback } from "../harness.js";
import { IMAGES } from "../images.js";
import { DEX_USER, dexConfig, WEB } from "./config.js";

export type Dex = {
  issuer: string;
  // The password grant (Dex's only non-browser user flow), as fleet-web.
  token(scopes: string[]): Promise<{ status: number; body: Record<string, unknown> }>;
  stop(): Promise<void>;
};

export async function startDex(): Promise<Dex> {
  await ensureImage(IMAGES.dex);
  const port = await freePort();
  const configured = `http://127.0.0.1:${port}/dex`;
  const container: StartedTestContainer = await new LoopbackContainer(IMAGES.dex)
    .withCommand(["dex", "serve", "/etc/dex/matrix.yaml"])
    .withCopyContentToContainer([{ content: dexConfig(configured), target: "/etc/dex/matrix.yaml" }])
    .withLoopbackPorts({ container: 5556, host: port })
    .withWaitStrategy(Wait.forHttp("/dex/.well-known/openid-configuration", 5556))
    .withStartupTimeout(120_000)
    .start();
  const host = loopback(container);
  const discovery = (await (
    await fetch(`http://${host}:${port}/dex/.well-known/openid-configuration`)
  ).json()) as { issuer: string; token_endpoint: string };
  return {
    issuer: discovery.issuer,
    async token(scopes) {
      const res = await fetch(discovery.token_endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: basicAuth(WEB.id, WEB.secret),
        },
        body: form({
          grant_type: "password",
          username: DEX_USER.email,
          password: DEX_USER.password,
          scope: scopes.join(" "),
        }),
      });
      return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, unknown> };
    },
    stop: () => container.stop().then(() => undefined),
  };
}
