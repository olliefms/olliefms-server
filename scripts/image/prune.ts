// Dockerfile, runtime-deps stage: node scripts/image/prune.ts <app directory>.
// It deletes packages, so it takes the directory by name and never assumes the
// one it is run from.
import { spawnSync } from "node:child_process";
import { prune } from "./productionTree.ts";

const app = process.argv[2];
if (!app) throw new Error("usage: prune.ts <app directory>");

const result = prune(app);
console.log(`removed ${result.removed.length} dev-only packages:\n${result.removed.join("\n")}`);
console.log(`${result.absentDevOnly} more dev-only lockfile paths were not on disk`);
console.log(`${result.absentOptional} lockfile paths belong to optional packages not installed here`);
console.log(`unlinked ${result.unlinkedBins} dangling .bin entries`);
console.log(`dropped ${result.droppedLockEntries} entries from node_modules/.package-lock.json`);

// npm's own opinion of what is left. Without --all it misses some nested
// missing dependencies. Neither run fails on an extraneous package; CI does.
for (const args of [
  ["ls", "--omit=dev"],
  ["ls", "--omit=dev", "--all"],
]) {
  const { status, error } = spawnSync("npm", args, { cwd: app, stdio: "inherit" });
  if (error) throw error;
  if (status !== 0) throw new Error(`npm ${args.join(" ")} exited ${status}`);
}
