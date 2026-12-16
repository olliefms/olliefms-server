import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { registerModuleCatalogs } from "./catalogs.js";
import { checkModule, checkTogether, type LoadedModule, ModuleError } from "./manifest.js";

// Loads the modules OLLIE_MODULES names. Only the composition roots
// (src/boot.ts, src/cli/run.ts) call this: nothing else in the server imports
// a module's code. Any failure throws, and boot or the CLI fails naming the
// module; none of a module's code beyond its top level has run by then.

// A directory's entry point, from its package.json as node would read it for
// an import: exports "." (a string, or its import or default condition), else
// main, else index.js.
function entryOf(dir: string): string {
  let pkg: { exports?: unknown; main?: unknown } = {};
  try {
    pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  } catch {
    return join(dir, "index.js");
  }
  const dot =
    pkg.exports && typeof pkg.exports === "object" && !Array.isArray(pkg.exports)
      ? ((pkg.exports as Record<string, unknown>)["."] ?? pkg.exports)
      : pkg.exports;
  const fromExports =
    typeof dot === "string"
      ? dot
      : dot && typeof dot === "object"
        ? ((dot as Record<string, unknown>).import ?? (dot as Record<string, unknown>).default)
        : undefined;
  const entry =
    typeof fromExports === "string" ? fromExports : typeof pkg.main === "string" ? pkg.main : "index.js";
  return join(dir, entry);
}

// What import() is given: an absolute path as a file URL, a package name as is
// (resolved from the server's own node_modules).
export function specifierOf(source: string): string {
  if (!isAbsolute(source)) return source;
  let path = source;
  try {
    if (statSync(source).isDirectory()) path = entryOf(source);
  } catch {
    throw new ModuleError(source, "no such file or directory");
  }
  return pathToFileURL(path).href;
}

export async function loadModules(
  sources: readonly string[],
  importer: (specifier: string) => Promise<unknown> = (s) => import(s),
): Promise<LoadedModule[]> {
  const loaded: LoadedModule[] = [];
  for (const source of sources) {
    let exported: unknown;
    try {
      exported = await importer(specifierOf(source));
    } catch (err) {
      if (err instanceof ModuleError) throw err;
      // The cause's message only: a module's import error names files, never secrets.
      const why = err instanceof Error ? err.message.split("\n")[0] : "import failed";
      throw new ModuleError(source, `failed to load: ${why}`);
    }
    loaded.push(checkModule(source, exported));
  }
  checkTogether(loaded);
  registerModuleCatalogs(loaded);
  return loaded;
}
