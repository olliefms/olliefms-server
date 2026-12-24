import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

// Sign-ins must not cross a network in the clear on a server started as the README says.
describe("the shipped proxy", () => {
  it("answers plain http on this machine only, unless told otherwise", () => {
    const caddyfile = read("Caddyfile");
    const sites = caddyfile
      .match(/^\S.*\{(?:\s*#.*)?$/gm)
      ?.filter((line) => line !== "{" && !line.startsWith("("));
    expect(sites).toEqual([":3000 {"]);
    expect(caddyfile.match(/^\s*bind .*$/gm)?.map((line) => line.trim())).toEqual([
      "bind {$PROXY_HTTP_BIND:127.0.0.1}",
    ]);
    const compose = read("docker-compose.yml");
    expect(compose.match(/^\s*PROXY_HTTP_BIND: (.*)$/m)?.[1]).toBe(`\${PROXY_HTTP_BIND:-127.0.0.1}`);
    // The API's port is the only one published.
    expect(
      compose.match(/^\s*ports:.*(?:\n\s*- .*)*/gm)?.map((ports) => ports.replace(/\s+/g, " ").trim()),
    ).toEqual(['ports: - "127.0.0.1:13000:3000"']);
  });

  it("holds every body to 1 MiB but a document upload and the parts of a v2 export", () => {
    const [, exceptions] = read("Caddyfile").match(/@notUpload \{([\s\S]*?)\n\t\}\n\trequest_body/) ?? [];
    expect(exceptions?.replace(/\s+/g, " ").trim()).toBe(
      "not { method POST path /v1/documents } not { method PUT path /v1/imports/v2/* }",
    );
    expect(read("Caddyfile")).toMatch(/request_body @notUpload \{\s+max_size 1MiB/);
  });
});
