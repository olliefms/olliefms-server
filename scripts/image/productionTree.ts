// What the runtime image keeps of node_modules, and the check that it kept no
// more. docs/design/container-image.md says why npm alone does not do this.
//
// These files run under plain node in the Dockerfile and in CI, with nothing
// installed: node strips the types, so they use erasable syntax only and
// import each other by their .ts names.
import fs from "node:fs";
import path from "node:path";

type Names = Record<string, string>;
export type LockedPackage = {
  dependencies?: Names;
  optionalDependencies?: Names;
  peerDependencies?: Names;
  peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  optional?: boolean;
  link?: boolean;
  workspaces?: unknown;
};
/** A lockfile's packages, by path ("" is the root, "node_modules/a/node_modules/b" a nested copy). */
export type Packages = Record<string, LockedPackage>;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readJson(file: string): unknown {
  const text = fs.readFileSync(file, "utf8");
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${file} is not valid JSON: ${(error as Error).message}`);
  }
}

function exists(file: string): boolean {
  return fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
}

function assertSafePath(pkgPath: string): void {
  if (!pkgPath.startsWith("node_modules/") || pkgPath.split("/").includes("..")) {
    throw new Error(`unsafe package path: ${pkgPath}`);
  }
}

/** Reads a lockfile and refuses any shape the walk below does not understand. */
export function readLock(file: string): Packages {
  const lock = readJson(file);
  if (!isObject(lock)) throw new Error("lockfile is not an object");
  if (lock.lockfileVersion !== 3)
    throw new Error(`unknown lockfile version: ${String(lock.lockfileVersion)}`);
  if (!isObject(lock.packages)) throw new Error("lockfile has no packages map");
  for (const [pkgPath, meta] of Object.entries(lock.packages)) {
    if (pkgPath !== "") assertSafePath(pkgPath);
    if (!isObject(meta)) throw new Error(`package entry is not an object: ${pkgPath}`);
    if (meta.link) throw new Error(`link package is not supported: ${pkgPath}`);
  }
  const root = lock.packages[""];
  if (!isObject(root)) throw new Error("lockfile is missing the root package");
  if (root.workspaces) throw new Error("workspaces are not supported");
  if (!isObject(root.dependencies) || Object.keys(root.dependencies).length === 0) {
    throw new Error("root package has no dependencies");
  }
  for (const key of ["optionalDependencies", "peerDependencies", "peerDependenciesMeta"]) {
    if (root[key] != null && !isObject(root[key])) throw new Error(`root ${key} is not an object`);
  }
  return lock.packages as Packages;
}

/** Node's lookup: the package's own node_modules, then each parent's. */
function resolveDep(packages: Packages, from: string, name: string): string | null {
  let current = from;
  while (true) {
    const candidate = `${current === "" ? "" : `${current}/`}node_modules/${name}`;
    if (Object.hasOwn(packages, candidate)) return candidate;
    if (current === "") return null;
    const parent = current.lastIndexOf("/node_modules/");
    current = parent === -1 ? "" : current.slice(0, parent);
  }
}

export type ProductionTree = {
  /** Every path the production install needs. */
  keep: Set<string>;
  /** Paths needed only by optional packages that are not installed here. */
  notInstalledOptional: Set<string>;
};

/**
 * The packages reachable from the root's dependencies, optionalDependencies
 * and peerDependencies, following each one's dependencies,
 * optionalDependencies and non-optional peers. An optional package that is not
 * installed is left out of `keep`, and so is what only it needs: npm can
 * install a devDependency such a package shares. Throws when a required name does not
 * resolve.
 */
export function productionTree(packages: Packages, installed: (pkgPath: string) => boolean): ProductionTree {
  const missing: string[] = [];

  // Without onAbsentOptional, an optional package that is not installed is
  // followed like any other.
  function walk(
    start: string,
    seen: Set<string>,
    onMissing: (line: string) => void,
    onAbsentOptional?: (pkgPath: string) => void,
  ): void {
    const queue = [start];
    for (let pkgPath = queue.pop(); pkgPath !== undefined; pkgPath = queue.pop()) {
      if (seen.has(pkgPath)) continue;
      seen.add(pkgPath);
      const pkg = packages[pkgPath] ?? {};
      const optional = pkg.optionalDependencies ?? {};
      for (const name of Object.keys({ ...pkg.dependencies, ...optional })) {
        const resolved = resolveDep(packages, pkgPath, name);
        const isOptional = Object.hasOwn(optional, name);
        if (!resolved) {
          if (!isOptional) onMissing(`${pkgPath} -> ${name}`);
        } else if (isOptional && onAbsentOptional && !installed(resolved)) onAbsentOptional(resolved);
        else queue.push(resolved);
      }
      for (const name of Object.keys(pkg.peerDependencies ?? {})) {
        if (pkg.peerDependenciesMeta?.[name]?.optional) continue;
        const resolved = resolveDep(packages, pkgPath, name);
        if (resolved) queue.push(resolved);
        else onMissing(`${pkgPath} peer -> ${name}`);
      }
    }
  }

  const root = packages[""] ?? {};
  const optionalNames = new Set(Object.keys(root.optionalDependencies ?? {}));
  const keep = new Set<string>();
  const skipped: string[] = [];
  const visitRoot = (name: string, optional: boolean, label: string) => {
    const resolved = resolveDep(packages, "", name);
    if (!resolved) {
      if (!optional) missing.push(`<root>${label} -> ${name}`);
    } else if (optional && !installed(resolved)) skipped.push(resolved);
    else
      walk(
        resolved,
        keep,
        (line) => missing.push(line),
        (pkgPath) => skipped.push(pkgPath),
      );
  };
  // npm lets an optional entry override the same name in dependencies.
  for (const name of Object.keys(root.dependencies ?? {})) visitRoot(name, optionalNames.has(name), "");
  for (const name of optionalNames) visitRoot(name, true, "");
  for (const name of Object.keys(root.peerDependencies ?? {})) {
    visitRoot(name, Boolean(root.peerDependenciesMeta?.[name]?.optional), " peer");
  }
  if (missing.length > 0) throw new Error(`unresolved production dependency:\n${missing.join("\n")}`);

  const withSkipped = new Set(keep);
  for (const pkgPath of skipped) walk(pkgPath, withSkipped, () => {});
  return { keep, notInstalledOptional: new Set([...withSkipped].filter((pkgPath) => !keep.has(pkgPath))) };
}

function installedIn(app: string): (pkgPath: string) => boolean {
  return (pkgPath) => exists(path.join(app, pkgPath));
}

/** Calls `visit` for everything under `dir`, without following links. */
function walkFiles(dir: string, visit: (parent: string, entry: fs.Dirent) => void): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    visit(dir, entry);
    if (entry.isDirectory()) walkFiles(path.join(dir, entry.name), visit);
  }
}

const DEV_TOOLS = new Set(["drizzle-kit", "esbuild", "tsx", "vite", "vitest"]);

function assertNoDevTools(nodeModules: string): void {
  walkFiles(nodeModules, (parent, entry) => {
    const full = path.join(parent, entry.name);
    const parentName = path.basename(parent);
    if (parentName === ".bin" && DEV_TOOLS.has(entry.name))
      throw new Error(`dev tooling .bin entry: ${full}`);
    if (entry.name === "esbuild" && !entry.isDirectory()) throw new Error(`esbuild file: ${full}`);
    const isTool = DEV_TOOLS.has(entry.name) || entry.name === "@esbuild" || entry.name === "@esbuild-kit";
    if (entry.isDirectory() && parentName === "node_modules" && isTool) {
      throw new Error(`dev tooling package: ${full}`);
    }
  });
}

export type Pruned = {
  /** Lockfile paths of the packages removed. */
  removed: string[];
  /** Dev-only lockfile paths npm had not installed. */
  absentDevOnly: number;
  /** Lockfile paths belonging to optional packages npm did not install here. */
  absentOptional: number;
  unlinkedBins: number;
  droppedLockEntries: number;
};

/**
 * Removes from `app`/node_modules every package the production tree does not
 * reach, the .bin links that then dangle, and their entries in npm's own
 * node_modules/.package-lock.json. Throws on anything unexpected.
 */
export function prune(app: string): Pruned {
  const packages = readLock(path.join(app, "package-lock.json"));
  const nodeModules = path.join(app, "node_modules");
  const hiddenLock = path.join(nodeModules, ".package-lock.json");
  const installed = installedIn(app);
  if (!exists(nodeModules)) throw new Error("node_modules is missing");
  const { keep, notInstalledOptional } = productionTree(packages, installed);
  for (const pkgPath of keep) {
    if (!installed(pkgPath)) {
      throw new Error(`required package is not installed: ${pkgPath}`);
    }
  }

  const drop = Object.keys(packages).filter((pkgPath) => pkgPath !== "" && !keep.has(pkgPath));
  const removed = drop.filter(installed);
  const absent = drop.filter((pkgPath) => !installed(pkgPath));
  const absentOptional = absent.filter((pkgPath) => notInstalledOptional.has(pkgPath)).length;
  for (const pkgPath of removed) {
    const full = path.join(app, pkgPath);
    fs.rmSync(full, { recursive: true, force: true });
    // An emptied @scope or nested node_modules directory goes with it.
    for (let dir = path.dirname(full); dir !== nodeModules; dir = path.dirname(dir)) {
      if (!exists(dir)) continue;
      if (fs.readdirSync(dir).length > 0) break;
      fs.rmdirSync(dir);
    }
  }
  // Nothing kept may have sat inside something removed.
  for (const pkgPath of keep) {
    if (!installed(pkgPath)) {
      throw new Error(`required package was removed: ${pkgPath}`);
    }
  }

  let unlinkedBins = 0;
  walkFiles(nodeModules, (parent, entry) => {
    const full = path.join(parent, entry.name);
    if (path.basename(parent) !== ".bin" || !entry.isSymbolicLink() || fs.existsSync(full)) return;
    fs.unlinkSync(full);
    unlinkedBins += 1;
  });

  const hidden = readJson(hiddenLock);
  if (!isObject(hidden) || !isObject(hidden.packages)) throw new Error(`${hiddenLock} has no packages map`);
  let droppedLockEntries = 0;
  for (const pkgPath of Object.keys(hidden.packages)) {
    if (pkgPath === "") continue;
    assertSafePath(pkgPath);
    if (installed(pkgPath)) continue;
    delete hidden.packages[pkgPath];
    droppedLockEntries += 1;
  }
  fs.writeFileSync(hiddenLock, JSON.stringify(hidden));

  assertNoDevTools(nodeModules);
  return {
    removed: removed.sort(),
    absentDevOnly: absent.length - absentOptional,
    absentOptional,
    unlinkedBins,
    droppedLockEntries,
  };
}

export type DevDependencies = {
  /** Installed, and nothing in production needs them. */
  leaked: string[];
  /** Installed because the production tree needs them too. */
  shared: string[];
};

/** The root devDependencies installed in `app`, judged against the lockfile's production tree. */
export function installedDevDependencies(app: string, lockFile: string): DevDependencies {
  const manifest = readJson(path.join(app, "package.json"));
  if (!isObject(manifest)) throw new Error("package.json is not an object");
  // npm drops the field when the last devDependency goes.
  const dev = manifest.devDependencies ?? {};
  if (!isObject(dev)) throw new Error("package.json devDependencies is not an object");
  const installed = installedIn(app);
  const { keep } = productionTree(readLock(lockFile), installed);
  const found: DevDependencies = { leaked: [], shared: [] };
  for (const name of Object.keys(dev).sort()) {
    const pkgPath = `node_modules/${name}`;
    assertSafePath(pkgPath);
    if (installed(pkgPath)) found[keep.has(pkgPath) ? "shared" : "leaked"].push(name);
  }
  return found;
}
