// CI, inside the built image: node check-dev-dependencies.ts <app directory> <package-lock.json>.
// Fails when a root devDependency is installed and production does not need it.
import { installedDevDependencies } from "./productionTree.ts";

const [app, lockFile] = process.argv.slice(2);
if (!app || !lockFile)
  throw new Error("usage: check-dev-dependencies.ts <app directory> <package-lock.json>");

const { leaked, shared } = installedDevDependencies(app, lockFile);
if (shared.length > 0) console.log(`devDependencies production also needs: ${shared.join(", ")}`);
if (leaked.length > 0) {
  console.error(`runtime image contains installed devDependencies:\n${leaked.join("\n")}`);
  process.exitCode = 1;
}
