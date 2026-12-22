import { describe, expect, it, vi } from "vitest";
import { DocumentFetchError, fetchPublicDocument } from "../../src/http/publicDocument.js";
import { isClientId, metadataUrl, parseClientDocument, ttlSeconds } from "../../src/idp/clientMetadata.js";
import { CLAUDE_CODE, CLAUDE_WEB } from "../helpers/clientDocuments.js";

const ID = "https://agent.example.com/client.json";
const parse = (over: Record<string, unknown>) =>
  parseClientDocument(
    ID,
    JSON.stringify({ client_id: ID, redirect_uris: ["https://agent.example.com/cb"], ...over }),
  );

describe("a client id that is an address", () => {
  it.each([ID, "https://claude.ai/oauth/x?v=1", CLAUDE_WEB.client_id, CLAUDE_CODE.client_id])(
    "accepts %s",
    (id) => {
      expect(metadataUrl(id)?.href).toBe(id);
      expect(isClientId(id)).toBe(true);
    },
  );

  it.each([
    "http://agent.example.com/client.json",
    "https://agent.example.com",
    "https://agent.example.com/",
    "https://agent.example.com:8443/client.json",
    "https://agent.example.com:443/client.json",
    "https://user@agent.example.com/client.json",
    "https://agent.example.com/client.json#x",
    "https://agent.example.com/a/../client.json",
    "https://AGENT.example.com/client.json",
    "https://127.0.0.1/client.json",
    "https://2130706433/client.json",
    "https://0x7f.1/client.json",
    "https://[::1]/client.json",
    "https://localhost/client.json",
    "https://agent.example.com./client.json",
    "https://agent.example.com/client .json",
    "https://agent.example.com\\@evil.example/client.json",
    `https://agent.example.com/${"a".repeat(500)}`,
    "https://",
    " https://agent.example.com/client.json",
  ])("refuses %s", (id) => {
    expect(metadataUrl(id)).toBeNull();
    expect(isClientId(id)).toBe(false);
  });
});

describe("the document", () => {
  it("is taken as Claude publishes it, for the web app and for Claude Code", () => {
    expect(parseClientDocument(CLAUDE_WEB.client_id, JSON.stringify(CLAUDE_WEB))).toEqual({
      ok: true,
      document: { name: "Claude", redirectUris: ["https://claude.ai/api/mcp/auth_callback"] },
    });
    expect(parseClientDocument(CLAUDE_CODE.client_id, JSON.stringify(CLAUDE_CODE))).toEqual({
      ok: true,
      document: {
        name: "Claude Code",
        redirectUris: ["http://localhost/callback", "http://127.0.0.1/callback"],
      },
    });
  });

  it("keeps only the redirect URIs this server can use", () => {
    expect(
      parse({
        redirect_uris: ["https://a.example.com/cb", "javascript:alert(1)", "http://a.example.com/cb"],
      }),
    ).toMatchObject({ ok: true, document: { redirectUris: ["https://a.example.com/cb"] } });
  });

  it.each([
    [{ client_id: "https://other.example.com/client.json" }, /address/],
    [{ client_id: undefined }, /address/],
    [{ client_secret: "x" }, /secret/],
    [{ token_endpoint_auth_method: "client_secret_basic" }, /auth_method/],
    [{ token_endpoint_auth_method: "private_key_jwt" }, /auth_method/],
    [{ token_endpoint_auth_methods_supported: ["private_key_jwt"] }, /auth_method/],
    [{ token_endpoint_auth_methods_supported: ["none", "client_secret_post"] }, /shared secret/],
    [{ grant_types: ["client_credentials"] }, /grant_types/],
    [{ response_types: ["token"] }, /response_types/],
    [{ redirect_uris: undefined }, /redirect_uris/],
    [{ redirect_uris: [] }, /redirect URI/],
    [{ redirect_uris: ["javascript:alert(1)"] }, /redirect URI/],
    [{ redirect_uris: Array.from({ length: 21 }, (_, i) => `https://a.example.com/${i}`) }, /more than/],
  ])("refuses %j", (over, reason) => {
    const parsed = parse(over);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.reason).toMatch(reason);
  });

  it("refuses what is not a JSON object", () => {
    for (const body of ["", "<html>", "[]", "null", '"x"'])
      expect(parseClientDocument(ID, body).ok).toBe(false);
  });

  it("leaves out a name that could mislead", () => {
    for (const client_name of ["a\u202Eb", "a\u00ADb", "x".repeat(101), "", 7, "a\nb"]) {
      expect(parse({ client_name })).toMatchObject({ ok: true, document: { name: null } });
    }
  });
});

describe("how long it is current", () => {
  it.each([
    ["", 3600],
    ["public, max-age=300", 300],
    ["max-age=0", 300],
    ["max-age=7200, public", 7200],
    ["max-age=99999999", 86400],
    ["no-store", 300],
    ["private, no-cache, max-age=7200", 300],
    ["s-maxage=9000", 3600],
  ])("%s", (header, seconds) => {
    expect(ttlSeconds(header)).toBe(seconds);
  });
});

describe("the fetch", () => {
  const fetchTo = (url: string, addresses: string[]) =>
    fetchPublicDocument(url, {
      maxBytes: 1000,
      deadlineMs: 300,
      resolve: async () => addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 })),
    });

  it.each([["127.0.0.1"], ["10.0.0.5"], ["169.254.169.254"], ["::1"], ["fd00::1"], ["::ffff:10.0.0.1"]])(
    "refuses a host that resolves to %s",
    async (address) => {
      await expect(fetchTo(ID, [address])).rejects.toMatchObject({ temporary: false });
      // One private address among public ones is enough.
      await expect(fetchTo(ID, ["93.184.216.34", address])).rejects.toBeInstanceOf(DocumentFetchError);
    },
  );

  it("refuses http", async () => {
    await expect(fetchTo(ID.replace("https", "http"), ["93.184.216.34"])).rejects.toMatchObject({
      temporary: false,
    });
  });

  it("gives up at its deadline, a slow name lookup included", async () => {
    const slow = fetchPublicDocument(ID, {
      maxBytes: 1000,
      deadlineMs: 50,
      resolve: () => new Promise(() => {}),
    });
    await expect(slow).rejects.toMatchObject({ temporary: true });
  });
});

describe("an answer that is an error", () => {
  it("is its status, however large its page", async () => {
    // A server on this machine, reached by a stand-in for the checked address.
    const { createServer } = await import("node:http");
    const https = (await import("node:https")).default;
    const server = createServer((_req, res) => {
      res.writeHead(503, { "content-type": "text/html" });
      res.end("x".repeat(100_000));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as import("node:net").AddressInfo;
    const http = await import("node:http");
    const spy = vi
      .spyOn(https, "request")
      .mockImplementation(((_url: unknown, _options: unknown, answered: never) =>
        http.request({ host: "127.0.0.1", port }, answered)) as never);
    try {
      const got = await fetchPublicDocument(ID, {
        maxBytes: 1000,
        resolve: async () => [{ address: "93.184.216.34", family: 4 }],
      });
      expect(got).toMatchObject({ status: 503, body: "" });
    } finally {
      spy.mockRestore();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });
});
