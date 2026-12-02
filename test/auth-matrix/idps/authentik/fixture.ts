// Authentik: server, worker and its own Postgres on a user-defined network.
// The blueprint is imported over the API once the default flows and keys
// exist, so a mistake in it fails the start with Authentik's own logs.
//
// Tokens: Authentik's client-credentials grant with a username and an app
// password yields a JWT for that user through the same provider and scope
// mappings a code flow would use. Driving the flow executor for a browser
// code flow is possible but costly; this keeps the claims the same.
import {
  GenericContainer,
  Network,
  type StartedNetwork,
  type StartedTestContainer,
  Wait,
} from "testcontainers";
import { EXTERNAL_RESOURCE } from "../../../helpers/external.js";
import type { MatrixService, MatrixUser, RealIssuer } from "../../fixture.js";
import { OPENID, serviceWire } from "../bundles.js";
import { basicAuth, ensureImage, LoopbackContainer, loopback, tokenRequest, waitFor200 } from "../harness.js";
import { IMAGES } from "../images.js";
import { APP, appPasswordOf, authentikBlueprint, CLIENT_ID, CLIENT_SECRET, toYaml } from "./blueprint.js";

const BOOTSTRAP_TOKEN = "bootstrap-token-for-the-auth-matrix-only";
const DB = { user: "authentik", password: "authentik-matrix", name: "authentik" };

class Authentik implements RealIssuer {
  name = "authentik";
  issuer = "";
  env: Record<string, string> = { OIDC_AUDIENCE: CLIENT_ID, OIDC_CLIENT_IDS: CLIENT_ID };
  private tokenEndpoint = "";

  constructor(
    private containers: StartedTestContainer[],
    private network: StartedNetwork,
  ) {}

  async init(base: string) {
    const discovery = (await (
      await fetch(`${base}/application/o/${APP}/.well-known/openid-configuration`)
    ).json()) as {
      issuer: string;
      token_endpoint: string;
    };
    this.issuer = discovery.issuer;
    this.tokenEndpoint = discovery.token_endpoint;
  }

  private async token(username: string, scopes: string[]) {
    return tokenRequest(
      this.tokenEndpoint,
      {
        grant_type: "client_credentials",
        username,
        password: appPasswordOf(username),
        scope: scopes.join(" "),
        // aud is the client id whatever this says; sent because clients always send it.
        resource: EXTERNAL_RESOURCE,
      },
      { authorization: basicAuth(CLIENT_ID, CLIENT_SECRET) },
    );
  }

  async userToken(user: MatrixUser, wireScopes: string[]) {
    const body = await this.token(user, [...OPENID, ...wireScopes]);
    return { access: body.access_token as string, id: (body.id_token as string | undefined) ?? null };
  }

  async serviceToken(client: MatrixService) {
    return (await this.token(client, serviceWire(client))).access_token as string;
  }

  async stop() {
    for (const container of [...this.containers].reverse()) await container.stop();
    await this.network.stop();
  }
}

async function api(base: string, path: string, init: RequestInit = {}) {
  return fetch(`${base}/api/v3${path}`, {
    ...init,
    headers: { authorization: `Bearer ${BOOTSTRAP_TOKEN}`, ...(init.headers as Record<string, string>) },
  });
}

async function waitForApi(base: string, path: string, ready: (body: unknown) => boolean, what: string) {
  const until = Date.now() + 240_000;
  let last = "";
  while (Date.now() < until) {
    const res = await api(base, path).catch((err: Error) => err);
    if (res instanceof Response) {
      const body = await res.json().catch(() => null);
      if (res.ok && ready(body)) return;
      last = `${res.status}`;
    } else {
      last = res.message;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`authentik: ${what} not ready (last: ${last})`);
}

// Imports the blueprint. Right after readiness the server sometimes answers
// 405, a 5xx or a non-JSON page while it finishes starting: retried for about
// a minute. A JSON answer that says the blueprint failed is final.
async function importBlueprint(base: string): Promise<void> {
  const yaml = toYaml(authentikBlueprint());
  const until = Date.now() + 60_000;
  let last = "";
  while (Date.now() < until) {
    const upload = new FormData();
    upload.set("file", new Blob([yaml], { type: "application/yaml" }), "olliefms.yaml");
    const res = await api(base, "/flows/instances/import/", { method: "POST", body: upload });
    const text = await res.text();
    let result: { success?: boolean; logs?: unknown[] } | null = null;
    try {
      result = JSON.parse(text);
    } catch {
      result = null;
    }
    if (res.ok && result?.success) return;
    last = `${res.status} ${text.slice(0, 500)}`;
    if (res.ok && result)
      throw new Error(`authentik: the blueprint did not apply: ${JSON.stringify(result.logs)}`);
    if (!(res.status === 405 || res.status >= 500 || result === null)) {
      throw new Error(`authentik: the blueprint import was refused: ${last}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error(`authentik: the blueprint import did not succeed within 60 s (last: ${last})`);
}

export async function startAuthentik(): Promise<RealIssuer> {
  for (const ref of [IMAGES.postgres, IMAGES.authentik]) await ensureImage(ref);
  const network = await new Network().start();
  const started: StartedTestContainer[] = [];
  const logs: string[] = [];
  try {
    started.push(
      await new GenericContainer(IMAGES.postgres)
        .withNetwork(network)
        .withNetworkAliases("db")
        .withEnvironment({ POSTGRES_USER: DB.user, POSTGRES_PASSWORD: DB.password, POSTGRES_DB: DB.name })
        .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
        .start(),
    );
    const env = {
      AUTHENTIK_SECRET_KEY: "a-secret-key-for-the-auth-matrix-only-0123456789abcdef",
      AUTHENTIK_POSTGRESQL__HOST: "db",
      AUTHENTIK_POSTGRESQL__USER: DB.user,
      AUTHENTIK_POSTGRESQL__PASSWORD: DB.password,
      AUTHENTIK_POSTGRESQL__NAME: DB.name,
      AUTHENTIK_BOOTSTRAP_PASSWORD: "bootstrap-password-for-the-auth-matrix",
      AUTHENTIK_BOOTSTRAP_TOKEN: BOOTSTRAP_TOKEN,
      AUTHENTIK_BOOTSTRAP_EMAIL: "admin@matrix.test",
      AUTHENTIK_DISABLE_UPDATE_CHECK: "true",
      AUTHENTIK_ERROR_REPORTING__ENABLED: "false",
      AUTHENTIK_DISABLE_STARTUP_ANALYTICS: "true",
      AUTHENTIK_LOG_LEVEL: "warning",
    };
    const capture = (name: string) => (stream: NodeJS.ReadableStream) =>
      stream.on("data", (line) => {
        logs.push(`${name}: ${String(line).trimEnd()}`);
        if (logs.length > 400) logs.shift();
      });
    started.push(
      await new LoopbackContainer(IMAGES.authentik)
        .withNetwork(network)
        .withCommand(["server"])
        .withEnvironment(env)
        .withLoopbackPorts(9000)
        .withLogConsumer(capture("server"))
        .withWaitStrategy(Wait.forHttp("/-/health/ready/", 9000))
        .withStartupTimeout(300_000)
        .start(),
    );
    started.push(
      await new GenericContainer(IMAGES.authentik)
        .withNetwork(network)
        .withCommand(["worker"])
        .withEnvironment(env)
        .withLogConsumer(capture("worker"))
        .start(),
    );
    const server = started[1] as StartedTestContainer;
    const base = `http://${loopback(server)}:${server.getMappedPort(9000)}`;
    // The bootstrap token, the default flows and the self-signed key come from
    // the worker's first blueprint run.
    await waitForApi(
      base,
      "/flows/instances/default-provider-invalidation-flow/",
      () => true,
      "the default flows (is the worker running and reaching the database?)",
    );
    await waitForApi(
      base,
      "/flows/instances/default-provider-authorization-implicit-consent/",
      () => true,
      "the implicit-consent flow",
    );
    await waitForApi(
      base,
      `/crypto/certificatekeypairs/?name=${encodeURIComponent("authentik Self-signed Certificate")}`,
      (body) => ((body as { results?: unknown[] })?.results?.length ?? 0) > 0,
      "the self-signed key",
    );
    await importBlueprint(base);
    await waitFor200(
      `${base}/application/o/${APP}/.well-known/openid-configuration`,
      60_000,
      "authentik discovery",
    );
    const authentik = new Authentik(started, network);
    await authentik.init(base);
    return authentik;
  } catch (err) {
    const tail = logs.slice(-40).join("\n");
    const hint = /could not translate host name|connection refused|timeout expired/i.test(tail)
      ? "\ncontainers cannot reach each other on a user-defined network (check the runner's FORWARD policy)"
      : "";
    for (const container of started.reverse()) await container.stop().catch(() => undefined);
    await network.stop().catch(() => undefined);
    throw new Error(`${(err as Error).message}${hint}\n--- last Authentik log lines ---\n${tail}`);
  }
}
