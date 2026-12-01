import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

type Locked = { version: string; dependencies?: Record<string, string> };

const read = (path: string) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")) as unknown;
const manifest = read("../../package.json") as { dependencies: Record<string, string> };
const lock = read("../../package-lock.json") as { packages: Record<string, Locked> };

const copies = (name: string) =>
  Object.keys(lock.packages).filter(
    (path) => path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`),
  );

const BETTER_AUTH = ["better-auth", "@better-auth/core", "@better-auth/passkey", "@better-auth/api-key"];

describe("the better-auth dependency set", () => {
  // The guards in this server wrap better-auth internals: createSession's
  // argument order, plugin schema objects, and the paths its router mounts. A
  // range would let an install change those without a change anyone reviews.
  it("is pinned to one exact version", () => {
    const pinned = manifest.dependencies["better-auth"];
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    for (const name of BETTER_AUTH) {
      expect(manifest.dependencies[name], name).toBe(pinned);
      expect(lock.packages[`node_modules/${name}`]?.version, name).toBe(pinned);
    }
  });

  it("pins better-call to the version better-auth itself depends on", () => {
    const wanted = lock.packages["node_modules/better-auth"]?.dependencies?.["better-call"];
    expect(wanted).toMatch(/^\d+\.\d+\.\d+$/);
    expect(manifest.dependencies["better-call"]).toBe(wanted);
    expect(lock.packages["node_modules/better-call"]?.version).toBe(wanted);
  });

  // A second copy of either has its own APIError class and its own global
  // request context, so an instanceof check or a hook can silently miss.
  it.each(["better-call", "@better-auth/core"])("installs exactly one copy of %s", (name) => {
    expect(copies(name)).toEqual([`node_modules/${name}`]);
  });
});
