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

const BETTER_AUTH = ["better-auth", "@better-auth/core", "@better-auth/oauth-provider"];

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
  // The authorization server plugin's peers: one copy each, the ones better-auth uses.
  it.each(["@better-auth/utils", "@better-fetch/fetch"])("pins the peer %s to its one copy", (name) => {
    expect(manifest.dependencies[name]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(lock.packages[`node_modules/${name}`]?.version).toBe(manifest.dependencies[name]);
    expect(copies(name)).toEqual([`node_modules/${name}`]);
  });

  // The IdP's passkey sign-in and the enrolment link verify with one copy, so
  // both read the stored credential alike.
  it("pins @simplewebauthn/server to one copy", () => {
    const name = "@simplewebauthn/server";
    expect(manifest.dependencies[name]).toMatch(/^\d+\.\d+\.\d+$/);
    expect(lock.packages[`node_modules/${name}`]?.version).toBe(manifest.dependencies[name]);
    expect(copies(name)).toEqual([`node_modules/${name}`]);
  });

  it.each(["better-call", "@better-auth/core"])("installs exactly one copy of %s", (name) => {
    expect(copies(name)).toEqual([`node_modules/${name}`]);
  });

  // The legacy /v1/auth passkey plugin went with #18; nothing imports it.
  it("does not install @better-auth/passkey", () => {
    expect(manifest.dependencies["@better-auth/passkey"]).toBeUndefined();
    expect(copies("@better-auth/passkey")).toEqual([]);
  });
});
