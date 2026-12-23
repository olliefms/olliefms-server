#!/usr/bin/env node
import { parseArgs } from "node:util";
import { ExportError, exportV2 } from "./export.ts";

const HELP = `Usage: olliefms-v2-export --db DIR --out DIR [--files DIR] [--copy-files]

Reads an OllieFMS v2 data folder and writes an export folder that
"olliefms v2 import" loads into v3. It never writes to the v2 folders.
Stop v2 first, or work on a copy.

  --db DIR      v2's database folder (LANCEDB_PATH, usually data/lancedb)
  --out DIR     where to write the export; must not exist yet or be empty
  --files DIR   v2's uploaded files (BLOB_STORE_PATH, usually data/blobs)
  --copy-files  copy the uploaded files into the export too

Passwords, PINs, passkeys, API keys and sign-in tokens are never exported.`;

async function main(argv: string[]): Promise<number> {
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({
      args: argv,
      options: {
        db: { type: "string" },
        out: { type: "string" },
        files: { type: "string" },
        "copy-files": { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    }));
  } catch (err) {
    console.error(`olliefms-v2-export: ${(err as Error).message}\n\n${HELP}`);
    return 2;
  }
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  if (typeof values.db !== "string" || typeof values.out !== "string") {
    console.error(`olliefms-v2-export: --db and --out are both needed\n\n${HELP}`);
    return 2;
  }
  try {
    const done = await exportV2({
      db: values.db,
      out: values.out,
      files: typeof values.files === "string" ? values.files : undefined,
      copyFiles: values["copy-files"] === true,
    });
    for (const [name, t] of Object.entries(done.tables)) console.log(`${name}: ${t.rows}`);
    if (done.files) console.log(`files copied: ${done.files.copied}, missing: ${done.files.missing.length}`);
    for (const name of done.unknownTables) console.log(`not exported, unknown table: ${name}`);
    console.log(
      `\nWrote ${values.out}. It holds your company's records: keep it private and delete it when done.`,
    );
    return 0;
  } catch (err) {
    console.error(`olliefms-v2-export: ${err instanceof ExportError ? err.message : (err as Error).stack}`);
    return 1;
  }
}

process.exitCode = await main(process.argv.slice(2));
