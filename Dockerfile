# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Production install. npm ci --omit=dev --omit=peer still installs
# devOptional packages, because npm drops those only when dev and optional
# are both omitted. In this lockfile that is drizzle-kit, vitest, tsx,
# esbuild, @esbuild-kit, and the packages they depend on. Their optional
# @esbuild/<platform> packages are marked optional, not dev, so the
# linux-x64 binaries are installed too. --omit=optional is not used:
# pg's optional dependency pg-cloudflare is part of the runtime tree.
#
# The script keeps a package only when it is reachable from the root
# dependencies, optionalDependencies, or peerDependencies. From each kept
# package it follows dependencies, optionalDependencies, and non-optional
# peerDependencies, and resolves each name in that package's own
# node_modules, then each parent (node's lookup). A root optional
# dependency that is not installed is skipped. A root optional peer that
# is not installed is skipped. A root non-optional peer that does not
# resolve fails the build, as does one that resolves but is not installed.
# Every other lockfile path is dev-only: dev, devOptional, a peer the
# production tree does not use, or an optional package reachable only
# through those. Those directories are removed by
# lockfile path. A path that is not on disk is skipped and counted.
# Dangling links in any node_modules/.bin directory are removed. This
# script does not check for them again; the CI gate fails the job if any
# broken symlink under node_modules remains. node_modules/.package-lock.json
# is rewritten so its packages map lists only directories that are still
# on disk; the copy npm ci wrote still names the removed packages.
# npm ls does not print those names from the stale file, but the file
# would disagree with the tree. The script fails the build on a bad
# lockfile, a missing required package, a leftover dev-tool path, or a
# non-zero npm ls. npm 11 exits non-zero for npm ls only when at least
# one problem does not start with "extraneous:" (a missing or invalid
# dependency). npm ls --omit=dev does not walk far enough to see every
# nested missing dependency. npm ls --omit=dev --all does. Extraneous
# packages alone do not fail either exit code. The CI gate reads them
# from npm ls --omit=dev --all --json.
FROM node:24-bookworm-slim AS runtime-deps
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev --omit=peer
RUN node --input-type=module <<'EOF'
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const app = "/app";
if (process.cwd() !== app) {
  console.error(`expected cwd ${app}, got ${process.cwd()}`);
  process.exit(1);
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

const lockPath = path.join(app, "package-lock.json");
if (!fs.existsSync(lockPath)) fail(`missing lockfile: ${lockPath}`);

let lock;
try {
  lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
} catch (error) {
  fail(`lockfile is not valid JSON: ${error.message}`);
}
if (lock.lockfileVersion !== 3) fail(`unknown lockfile version: ${String(lock.lockfileVersion)}`);
if (!lock.packages || typeof lock.packages !== "object" || Array.isArray(lock.packages)) {
  fail("lockfile has no packages map");
}

const packages = lock.packages;
const root = packages[""];
if (!root || typeof root !== "object") fail("lockfile is missing the root package");
if (root.workspaces) fail("workspaces are not supported");
if (!root.dependencies || typeof root.dependencies !== "object" || Array.isArray(root.dependencies)) {
  fail("root package has no dependencies map");
}
if (Object.keys(root.dependencies).length === 0) fail("root dependencies are empty");

for (const [pkgPath, meta] of Object.entries(packages)) {
  if (typeof pkgPath !== "string") fail("package path is not a string");
  if (pkgPath !== "" && !pkgPath.startsWith("node_modules/")) fail(`unexpected package path: ${pkgPath}`);
  if (pkgPath.split("/").includes("..") || path.isAbsolute(pkgPath)) fail(`unsafe package path: ${pkgPath}`);
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) fail(`package entry is not an object: ${pkgPath}`);
  if (meta.link) fail(`link package is not supported: ${pkgPath}`);
}

function parentPackagePath(pkgPath) {
  if (pkgPath === "") return null;
  const marker = "/node_modules/";
  const index = pkgPath.lastIndexOf(marker);
  if (index === -1) {
    if (pkgPath.startsWith("node_modules/")) return "";
    fail(`bad package path: ${pkgPath}`);
  }
  return pkgPath.slice(0, index);
}

function resolveDep(fromPkgPath, name) {
  let current = fromPkgPath;
  while (current !== null) {
    const prefix = current === "" ? "node_modules/" : `${current}/node_modules/`;
    const candidate = prefix + name;
    if (Object.prototype.hasOwnProperty.call(packages, candidate)) return candidate;
    current = parentPackagePath(current);
  }
  return null;
}

// kind "dep" wins over "peer". Children are walked once.
const reach = new Map();
const missingRequired = [];

function visit(pkgPath, kind) {
  const previous = reach.get(pkgPath);
  if (previous === "dep") return;
  if (previous === "peer" && kind === "peer") return;
  reach.set(pkgPath, previous === "dep" || kind === "dep" ? "dep" : "peer");
  if (previous) return;

  const pkg = packages[pkgPath];
  const optional = new Set(Object.keys(pkg.optionalDependencies || {}));
  const depNames = new Set([
    ...Object.keys(pkg.dependencies || {}),
    ...Object.keys(pkg.optionalDependencies || {}),
  ]);
  for (const name of depNames) {
    const resolved = resolveDep(pkgPath, name);
    if (!resolved) {
      if (!optional.has(name)) missingRequired.push(`${pkgPath || "<root>"} -> ${name}`);
      continue;
    }
    visit(resolved, "dep");
  }
  const peerMeta = pkg.peerDependenciesMeta || {};
  for (const name of Object.keys(pkg.peerDependencies || {})) {
    const meta = peerMeta[name];
    if (meta && meta.optional) continue;
    const resolved = resolveDep(pkgPath, name);
    if (!resolved) {
      missingRequired.push(`${pkgPath || "<root>"} peer -> ${name}`);
      continue;
    }
    visit(resolved, "peer");
  }
}

function exists(absPath) {
  try {
    fs.lstatSync(absPath);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function plainMap(value, label) {
  if (value == null) return {};
  if (typeof value !== "object" || Array.isArray(value)) fail(`${label} is not an object`);
  return value;
}

const rootOptional = plainMap(root.optionalDependencies, "root optionalDependencies");
const rootPeers = plainMap(root.peerDependencies, "root peerDependencies");
const rootPeerMeta = plainMap(root.peerDependenciesMeta, "root peerDependenciesMeta");

for (const name of Object.keys(root.dependencies)) {
  const resolved = resolveDep("", name);
  if (!resolved) {
    missingRequired.push(`<root> -> ${name}`);
    continue;
  }
  visit(resolved, "dep");
}

// npm ci --omit=dev installs root optionalDependencies. Skip a name that
// is not installed. Visiting an installed one keeps it; otherwise the
// lockfile path is unreachable and this script would delete it.
for (const name of Object.keys(rootOptional)) {
  const resolved = resolveDep("", name);
  if (!resolved || !exists(path.resolve(app, resolved))) continue;
  visit(resolved, "dep");
}

// A root non-optional peer must resolve. An optional peer that is not
// installed is skipped. An installed peer is kept.
for (const name of Object.keys(rootPeers)) {
  const meta = rootPeerMeta[name];
  const optional = Boolean(meta && meta.optional);
  const resolved = resolveDep("", name);
  if (!resolved) {
    if (!optional) missingRequired.push(`<root> peer -> ${name}`);
    continue;
  }
  if (optional && !exists(path.resolve(app, resolved))) continue;
  visit(resolved, "peer");
}

if (missingRequired.length > 0) {
  fail(`unresolved production dependency:\n${missingRequired.join("\n")}`);
}

const nodeModules = path.join(app, "node_modules");
if (!exists(nodeModules)) fail("node_modules is missing after npm ci");

const drop = [];
for (const pkgPath of Object.keys(packages)) {
  if (pkgPath === "" || reach.has(pkgPath)) continue;
  const absPath = path.resolve(app, pkgPath);
  const relative = path.relative(nodeModules, absPath);
  if (relative.startsWith("..") || path.isAbsolute(relative)) fail(`path escapes node_modules: ${pkgPath}`);
  drop.push(pkgPath);
}

let absent = 0;
const present = [];
for (const pkgPath of drop) {
  if (exists(path.resolve(app, pkgPath))) present.push(pkgPath);
  else absent += 1;
}

present.sort((a, b) => b.length - a.length);
let removed = 0;
const removedTop = new Set();
for (const pkgPath of present) {
  const absPath = path.resolve(app, pkgPath);
  if (!exists(absPath)) continue;
  fs.rmSync(absPath, { recursive: true, force: true });
  removed += 1;
  if (!pkgPath.slice("node_modules/".length).includes("/node_modules/")) {
    removedTop.add(pkgPath.slice("node_modules/".length));
  }
  let dir = path.dirname(absPath);
  while (dir.startsWith(`${nodeModules}${path.sep}`)) {
    let names;
    try {
      names = fs.readdirSync(dir);
    } catch (error) {
      if (error.code === "ENOENT") {
        dir = path.dirname(dir);
        continue;
      }
      throw error;
    }
    if (names.length > 0) break;
    fs.rmdirSync(dir);
    dir = path.dirname(dir);
  }
}

for (const [pkgPath, kind] of reach) {
  if (exists(path.resolve(app, pkgPath))) continue;
  if (packages[pkgPath].optional) continue;
  fail(`required ${kind} package is not installed: ${pkgPath}`);
}

function isDangling(absPath) {
  try {
    fs.statSync(absPath);
    return false;
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return true;
    throw error;
  }
}

function walk(dir, visitEnt) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return;
    fail(`cannot read ${dir}: ${error.message}`);
  }
  for (const ent of entries) visitEnt(dir, ent);
}

let unlinked = 0;
function unlinkDanglingBins(dir) {
  walk(dir, (parent, ent) => {
    const full = path.join(parent, ent.name);
    if (ent.isSymbolicLink()) {
      if (path.basename(parent) === ".bin" && isDangling(full)) {
        fs.unlinkSync(full);
        unlinked += 1;
      }
      return;
    }
    if (ent.isDirectory()) unlinkDanglingBins(full);
  });
}
unlinkDanglingBins(nodeModules);

const hiddenPath = path.join(nodeModules, ".package-lock.json");
if (!exists(hiddenPath)) fail("npm did not write node_modules/.package-lock.json");
let hidden;
try {
  hidden = JSON.parse(fs.readFileSync(hiddenPath, "utf8"));
} catch (error) {
  fail(`node_modules/.package-lock.json is not valid JSON: ${error.message}`);
}
if (!hidden.packages || typeof hidden.packages !== "object" || Array.isArray(hidden.packages)) {
  fail("node_modules/.package-lock.json has no packages map");
}
let droppedLockEntries = 0;
for (const key of Object.keys(hidden.packages)) {
  if (key === "") continue;
  if (typeof key !== "string" || key.split("/").includes("..") || path.isAbsolute(key)) {
    fail(`unsafe path in node_modules/.package-lock.json: ${key}`);
  }
  if (!exists(path.resolve(app, key))) {
    delete hidden.packages[key];
    droppedLockEntries += 1;
  }
}
fs.writeFileSync(hiddenPath, JSON.stringify(hidden));

const toolNames = new Set(["drizzle-kit", "esbuild", "tsx", "vite", "vitest"]);
function assertNoDevTools(dir) {
  walk(dir, (parent, ent) => {
    const full = path.join(parent, ent.name);
    const parentName = path.basename(parent);
    if (parentName === ".bin" && toolNames.has(ent.name)) fail(`dev tooling .bin entry: ${full}`);
    if (ent.name === "esbuild" && !ent.isDirectory()) fail(`esbuild file: ${full}`);
    if (ent.isSymbolicLink() || !ent.isDirectory()) return;
    if (
      parentName === "node_modules" &&
      (toolNames.has(ent.name) || ent.name === "@esbuild" || ent.name === "@esbuild-kit")
    ) {
      fail(`dev tooling package: ${full}`);
    }
    assertNoDevTools(full);
  });
}
assertNoDevTools(nodeModules);

console.log(`removed ${removed} package directories`);
console.log(`skipped ${absent} dev-only lockfile paths that were not on disk`);
console.log(`unlinked ${unlinked} dangling .bin entries`);
console.log(`rewrote node_modules/.package-lock.json, dropped ${droppedLockEntries} entries`);
console.log(`removed top-level packages:\n${[...removedTop].sort().join("\n")}`);

function runNpmLs(extraArgs) {
  const args = ["ls", "--omit=dev", ...extraArgs];
  const result = spawnSync("npm", args, { cwd: app, stdio: "inherit" });
  if (result.error) fail(`npm ${args.join(" ")} failed to start: ${result.error.message}`);
  if (result.status !== 0) fail(`npm ${args.join(" ")} exited ${result.status}`);
}

// npm 11 exits non-zero only when a problem does not start with
// "extraneous:". `--omit=dev` misses some nested missing dependencies;
// `--all` walks the whole tree and reports those (for example
// `missing: esbuild@~0.18.20, required by @esbuild-kit/core-utils`).
// Extraneous packages alone do not fail either command. Unmet optional
// peers are not a failure. The CI gate reads extraneous from
// `npm ls --omit=dev --all --json`.
runNpmLs([]);
runNpmLs(["--all"]);
EOF

FROM node:24-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
RUN useradd -r -u 10001 olliefms
COPY --from=runtime-deps /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
# Context files are mode 640 (umask 027). COPY keeps that mode, so
# package.json and the migration SQL copied into dist/ are not readable
# by uid 10001. a+rX adds read, and execute on directories, and adds no
# write bits. node_modules is created in the runtime-deps stage as
# 644/755, so this does not walk it.
RUN chmod -R a+rX package.json dist
# Where DOCUMENT_STORE=fs keeps document files in the image. Mount a volume
# here (docker-compose.yml does), or the files go with the container.
RUN mkdir -p /var/lib/olliefms/documents && chown -R olliefms /var/lib/olliefms && chmod 750 /var/lib/olliefms/documents
ENV DOCUMENT_STORE_PATH=/var/lib/olliefms/documents
# `docker compose exec server olliefms <command>`. The quoted delimiter keeps
# "$@" for the shell that runs it.
COPY --chmod=0755 <<"EOF" /usr/local/bin/olliefms
#!/bin/sh
exec node /app/dist/cli/index.js "$@"
EOF
USER olliefms
ENV PORT=3000
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://localhost:3000/v1/system/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/index.js"]
