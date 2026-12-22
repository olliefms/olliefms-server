import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  installedDevDependencies,
  type LockedPackage,
  type Packages,
  productionTree,
  prune,
  readLock,
} from "../../scripts/image/productionTree.ts";
import { readSize, sizeReport } from "../../scripts/image/sizeReport.ts";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const lockPath = "package-lock.json";
const hiddenPath = "node_modules/.package-lock.json";
let app: string;

beforeEach(() => {
  app = fs.mkdtempSync(path.join(os.tmpdir(), "olliefms-image-"));
});
afterEach(() => {
  fs.rmSync(app, { recursive: true, force: true });
});

const at = (file: string) => path.join(app, file);
const has = (file: string) => fs.lstatSync(at(file), { throwIfNoEntry: false }) !== undefined;

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(at(file)), { recursive: true });
  fs.writeFileSync(at(file), JSON.stringify(value));
}

/** Writes the lockfile, the packages npm would have put on disk, and npm's own copy of the lockfile. */
function install(packages: Packages, notOnDisk: string[] = []): void {
  const onDisk = Object.entries(packages).filter(([p]) => p !== "" && !notOnDisk.includes(p));
  writeJson(lockPath, { lockfileVersion: 3, packages });
  for (const [pkgPath, meta] of onDisk) writeJson(`${pkgPath}/package.json`, meta);
  writeJson(hiddenPath, { lockfileVersion: 3, packages: Object.fromEntries(onDisk) });
}

function link(bin: string, target: string): void {
  fs.mkdirSync(path.dirname(at(bin)), { recursive: true });
  fs.symlinkSync(target, at(bin));
}

const root = (extra: LockedPackage = {}): LockedPackage => ({ dependencies: { web: "1" }, ...extra });

describe("pruning node_modules for the runtime image", () => {
  it("keeps what production reaches, by node's own lookup, and removes the rest", () => {
    install({
      "": root(),
      "node_modules/web": { dependencies: { util: "2" }, peerDependencies: { host: "1" } },
      "node_modules/web/node_modules/util": {},
      "node_modules/host": {},
      // Only the dev tool resolves to the top-level copy.
      "node_modules/util": {},
      "node_modules/@tools/builder": { dependencies: { util: "1" } },
    });
    link("node_modules/.bin/builder", "../@tools/builder/cli.js");
    link("node_modules/.bin/web", "../web/package.json");

    const result = prune(app);

    expect(result.removed).toEqual(["node_modules/@tools/builder", "node_modules/util"]);
    expect(has("node_modules/web/node_modules/util")).toBe(true);
    expect(has("node_modules/host")).toBe(true);
    expect(has("node_modules/@tools")).toBe(false);
    expect(has("node_modules/.bin/web")).toBe(true);
    expect(has("node_modules/.bin/builder")).toBe(false);
    expect(result.unlinkedBins).toBe(1);
    expect(result.droppedLockEntries).toBe(2);
    const hidden = JSON.parse(fs.readFileSync(at(hiddenPath), "utf8")) as { packages: Packages };
    expect(Object.keys(hidden.packages)).toEqual([
      "node_modules/web",
      "node_modules/web/node_modules/util",
      "node_modules/host",
    ]);
  });

  it("removes a peer that production only names as optional", () => {
    install({
      "": root(),
      "node_modules/web": {
        peerDependencies: { extra: "1" },
        peerDependenciesMeta: { extra: { optional: true } },
      },
      "node_modules/extra": {},
    });
    expect(prune(app).removed).toEqual(["node_modules/extra"]);
  });

  it("does not count an optional package that was not installed as dev-only", () => {
    const absent = ["node_modules/native", "node_modules/native-core", "node_modules/devtool"];
    install(
      {
        "": root({ optionalDependencies: { native: "1" } }),
        "node_modules/web": {},
        "node_modules/native": { optional: true, dependencies: { "native-core": "1", web: "1" } },
        "node_modules/native-core": { optional: true },
        "node_modules/devtool": {},
      },
      absent,
    );
    expect(prune(app)).toMatchObject({ removed: [], absentOptional: 2, absentDevOnly: 1 });
  });

  it("keeps an optional package that was installed, and an absent one deeper in the tree", () => {
    install(
      {
        "": root({ optionalDependencies: { native: "1" } }),
        "node_modules/web": { optionalDependencies: { "web-darwin": "1" } },
        "node_modules/web-darwin": { optional: true },
        "node_modules/native": { optional: true },
      },
      ["node_modules/web-darwin"],
    );
    expect(prune(app)).toMatchObject({ removed: [], absentOptional: 0, absentDevOnly: 0 });
    expect(has("node_modules/native")).toBe(true);
  });

  it("removes nothing when a required package is missing", () => {
    const packages = { "": root(), "node_modules/web": {}, "node_modules/devtool": {} };
    install(packages, ["node_modules/web"]);
    expect(() => prune(app)).toThrow("required package is not installed: node_modules/web");
    install({ ...packages, "node_modules/web": { dependencies: { gone: "1" } } });
    expect(() => prune(app)).toThrow("node_modules/web -> gone");
    expect(has("node_modules/devtool")).toBe(true);
  });

  it("fails when a dev tool is part of what is left", () => {
    install({
      "": root(),
      "node_modules/web": { dependencies: { esbuild: "1" } },
      "node_modules/esbuild": {},
    });
    expect(() => prune(app)).toThrow("dev tooling package");
  });

  it.each([
    ["an unknown version", { lockfileVersion: 2, packages: { "": root() } }, "unknown lockfile version: 2"],
    ["no packages", { lockfileVersion: 3 }, "no packages map"],
    ["no root dependencies", { lockfileVersion: 3, packages: { "": {} } }, "no dependencies"],
    ["workspaces", { lockfileVersion: 3, packages: { "": root({ workspaces: ["a"] }) } }, "workspaces"],
    [
      "a link",
      { lockfileVersion: 3, packages: { "": root(), "node_modules/web": { link: true } } },
      "link package",
    ],
    [
      "a path that leaves node_modules",
      { lockfileVersion: 3, packages: { "": root(), "node_modules/../../etc": {} } },
      "unsafe package path",
    ],
  ])("refuses a lockfile with %s", (_name, lock, message) => {
    writeJson(lockPath, lock);
    expect(() => prune(app)).toThrow(message);
  });

  it("refuses to run without being told which directory to prune", () => {
    const script = path.join(repo, "scripts/image/prune.ts");
    const { status, stderr } = spawnSync(process.execPath, [script], { cwd: app, encoding: "utf8" });
    expect(status).toBe(1);
    expect(stderr).toContain("usage: prune.ts");
  });

  it("reads this repository's lockfile and keeps every root dependency", () => {
    const packages = readLock(path.join(repo, lockPath));
    const { keep } = productionTree(packages, () => true);
    for (const name of Object.keys(packages[""]?.dependencies ?? {})) {
      expect(keep, name).toContain(`node_modules/${name}`);
    }
    expect(keep).not.toContain("node_modules/vitest");
    expect(keep).not.toContain("node_modules/drizzle-kit");
  });
});

describe("devDependencies in the runtime image", () => {
  const packages: Packages = {
    "": root(),
    "node_modules/web": { dependencies: { shared: "1" } },
    "node_modules/shared": {},
    "node_modules/linter": {},
  };
  const check = () => installedDevDependencies(app, at(lockPath));

  it("fails one that is installed, and allows one production needs too", () => {
    install(packages);
    writeJson("package.json", { devDependencies: { linter: "1", shared: "1", absent: "1" } });
    expect(check()).toEqual({ leaked: ["linter"], shared: ["shared"] });
  });

  it("passes a package.json without devDependencies", () => {
    install(packages);
    writeJson("package.json", { dependencies: { web: "1" } });
    expect(check()).toEqual({ leaked: [], shared: [] });
  });

  it("refuses devDependencies it cannot read", () => {
    install(packages);
    writeJson("package.json", { devDependencies: ["linter"] });
    expect(check).toThrow("devDependencies is not an object");
    writeJson("package.json", { devDependencies: { "../../etc": "1" } });
    expect(check).toThrow("unsafe package path");
  });
});

describe("the image size report", () => {
  const main = { commit: "0123456789abcdef", total: 300e6, nodeModules: 50e6, dist: 10e6 };

  it("shows each part against main", () => {
    const report = sizeReport({ ...main, commit: "f", total: 306e6, nodeModules: 45e6, dist: 21e6 }, main);
    expect(report).toContain("| Whole image | 306.0 | 300.0 | +6.0 (2.0%) |");
    expect(report).toContain("| node_modules | 45.0 | 50.0 | -5.0 (-10.0%) |");
    expect(report).toContain("| dist | 21.0 | 10.0 | +11.0 (110.0%) |");
    expect(report).toContain("| Node base image and the rest | 240.0 | 240.0 | none |");
    expect(report).toContain("Compared with main at 0123456.");
  });

  it("reports the size alone when main has none, or one it cannot read", () => {
    expect(readSize(at("none.json"))).toBeNull();
    writeJson("bad.json", { commit: "f", total: "300" });
    expect(readSize(at("bad.json"))).toBeNull();
    writeJson("good.json", main);
    expect(readSize(at("good.json"))).toEqual(main);
    expect(sizeReport(main, null)).toContain("| Whole image | 300.0 |\n");
  });
});
