import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { type AddressInfo, connect, createServer as createTcpServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type TlsOptions } from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type TestApp, testApp } from "../helpers/app.js";
import { cli } from "../helpers/cli.js";

let t: TestApp;
let dir: string;
let pair: { key: Buffer; cert: Buffer };
const servers: Server[] = [];

async function serve(options: TlsOptions): Promise<string> {
  const server = createServer({ ...pair, ...options }, (socket) => socket.on("error", () => {}));
  server.on("tlsClientError", () => {});
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `127.0.0.1:${(server.address() as AddressInfo).port}`;
}

beforeAll(async () => {
  t = await testApp();
  dir = await mkdtemp(join(tmpdir(), "olliefms-tls-"));
  const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
  execFileSync(
    "openssl",
    `req -x509 -newkey rsa:2048 -nodes -keyout ${key} -out ${cert} -days 2 -subj /CN=fleet.test`.split(" "),
    { stdio: "ignore" },
  );
  pair = { key: await readFile(key), cert: await readFile(cert) };
});
afterAll(async () => {
  for (const server of servers) server.close();
  await rm(dir, { recursive: true, force: true });
  await t?.stop();
});

describe("tls check", () => {
  it("passes a server that agrees on keys the post-quantum way", async () => {
    const res = await cli(t, ["tls", "check", await serve({}), "--json"]);
    expect(res.code).toBe(0);
    expect(res.json()).toMatchObject({
      addresses: [
        {
          protocol: "TLSv1.3",
          postQuantum: true,
          certificates: [{ subject: "fleet.test", algorithm: "RSA 2048" }],
        },
      ],
    });
  });

  it("exits 4 when any server does not, and says which", async () => {
    const good = await serve({});
    const old = await serve({ ecdhCurve: "X25519:P-256" });
    const older = await serve({ maxVersion: "TLSv1.2" });
    const res = await cli(t, ["tls", "check", `https://${good}/path`, old, older]);
    expect(res.code).toBe(4);
    expect(res.stdout).toContain(`${good}: TLSv1.3, post-quantum`);
    expect(res.stdout).toContain(`${old}: TLSv1.3, NOT post-quantum`);
    expect(res.stdout).toContain(`${older}: TLSv1.2, NOT post-quantum`);
    expect(res.stderr).toContain(`not post-quantum: ${old}, ${older}`);
  });

  it("never calls an address that could not be checked weak", async () => {
    const good = await serve({});
    // Lets the first connection through and drops every later one.
    let seen = 0;
    const flaky = createTcpServer((client) => {
      client.on("error", () => {});
      if (seen++ > 0) return client.destroy();
      const [host, port] = good.split(":");
      const upstream = connect(Number(port), host);
      upstream.on("error", () => client.destroy());
      client.pipe(upstream).pipe(client);
    });
    servers.push(flaky);
    await new Promise<void>((resolve) => flaky.listen(0, "127.0.0.1", resolve));
    const address = `127.0.0.1:${(flaky.address() as AddressInfo).port}`;
    const res = await cli(t, ["tls", "check", good, address, "127.0.0.1:1"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain(`${good}: TLSv1.3, post-quantum`);
    expect(res.stderr).toContain(`${address}: TLSv1.3, could not tell`);
    expect(res.stderr).toContain("127.0.0.1:1: no TLS connection (ECONNREFUSED)");
    expect(res.stderr).not.toContain("NOT post-quantum");
  });

  it("fails when nothing answers, and takes only https addresses", async () => {
    const res = await cli(t, ["tls", "check", "127.0.0.1:1"]);
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("ECONNREFUSED");
    expect((await cli(t, ["tls", "check", "http://fleet.example.com"])).code).toBe(2);
    // PUBLIC_BASE_URL is http in tests.
    expect((await cli(t, ["tls", "check"])).code).toBe(2);
  });
});
