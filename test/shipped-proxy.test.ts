import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");

// Sign-ins must not cross a network in the clear on a server started as the README says.
describe("the shipped proxy", () => {
  it("answers plain http on this machine only, unless told otherwise", () => {
    const caddyfile = read("Caddyfile");
    const sites = caddyfile.match(/^\S.*\{$/gm)?.filter((line) => line !== "{" && !line.startsWith("("));
    expect(sites).toEqual([":3000 {"]);
    expect(caddyfile.match(/^\s*bind .*$/gm)?.map((line) => line.trim())).toEqual([
      "bind {$PROXY_HTTP_BIND:127.0.0.1}",
    ]);
    const compose = read("docker-compose.yml");
    expect(compose.match(/^\s*PROXY_HTTP_BIND: (.*)$/m)?.[1]).toBe(`\${PROXY_HTTP_BIND:-127.0.0.1}`);
    for (const [, port] of compose.matchAll(/^\s*- "([^"]*:\d+)"$/gm)) expect(port).toMatch(/^127\.0\.0\.1:/);
  });

  it("holds every body to 1 MiB but a document upload", () => {
    expect(read("Caddyfile")).toMatch(
      /@notUpload not \{\s+method POST\s+path \/v1\/documents\s+\}\s+request_body @notUpload \{\s+max_size 1MiB/,
    );
  });
});
