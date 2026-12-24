#!/usr/bin/env node
import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { ExportError } from "./errors.ts";
import { type Credential, customerMap, type Run, serverAt } from "./send.ts";

const HELP = `Usage: olliefms-v2-export --db DIR --out DIR [--files DIR] [--copy-files]
       olliefms-v2-export send DIR --to URL [options]
       olliefms-v2-export import --to URL --trial ID [--report FILE]
       olliefms-v2-export discard --to URL

The first reads an OllieFMS v2 data folder and writes an export folder. It never
writes to the v2 folders. Stop v2 first, or work on a copy.

  --db DIR      v2's database folder (LANCEDB_PATH, usually data/lancedb)
  --out DIR     where to write the export; must not exist yet or be empty
  --files DIR   v2's uploaded files (BLOB_STORE_PATH, usually data/blobs)
  --copy-files  copy the uploaded files into the export too

Passwords, PINs, passkeys, API keys and sign-in tokens are never exported.

send gives the export to your company's v3 server and tries the import there,
which saves nothing. Run it again to go on after a break, or with other options.

  --to URL            the server, such as https://yourcompany.olliefms.com
  --pay-from WHICH    which driver pay v2 never marked as settled is still owed:
                      YYYY-MM-DD (that day and later), all, or none
  --terms-days N      payment terms of the imported invoices, 0 unless given
  --customer-map FILE a CSV of "name in v2,name in v3", to join customers
  --replace           take an earlier import out first
  --discard-changes   with --replace: give up changes made in v3 since
  --report FILE       write the whole report there instead of printing it
  --no-trial          only send the export

import carries out a trial run that worked. discard deletes the export from the
server; what was imported stays.

They sign in with an account that has the permission company:import: set
OLLIEFMS_CLIENT_ID and OLLIEFMS_CLIENT_SECRET, or OLLIEFMS_TOKEN.`;

class Usage extends Error {}

function credential(): Credential {
  const {
    OLLIEFMS_TOKEN: token,
    OLLIEFMS_CLIENT_ID: clientId,
    OLLIEFMS_CLIENT_SECRET: clientSecret,
  } = process.env;
  if (token) return { token };
  if (clientId && clientSecret) return { clientId, clientSecret };
  throw new Usage("set OLLIEFMS_CLIENT_ID and OLLIEFMS_CLIENT_SECRET, or OLLIEFMS_TOKEN");
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      db: { type: "string" },
      out: { type: "string" },
      files: { type: "string" },
      "copy-files": { type: "boolean" },
      to: { type: "string" },
      trial: { type: "string" },
      "no-trial": { type: "boolean" },
      "pay-from": { type: "string" },
      "terms-days": { type: "string" },
      "customer-map": { type: "string" },
      replace: { type: "boolean" },
      "discard-changes": { type: "boolean" },
      report: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(HELP);
    return 0;
  }
  const [command, dir, ...more] = positionals;
  if (more.length || (dir !== undefined && command !== "send")) throw new Usage("too many arguments");
  if (command === undefined) {
    if (!values.db || !values.out) throw new Usage("--db and --out are both needed");
    // Only here: LanceDB's library is large, and sending needs none of it.
    const { exportV2 } = await import("./export.ts");
    const done = await exportV2({
      db: values.db,
      out: values.out,
      files: values.files,
      copyFiles: values["copy-files"] === true,
    });
    for (const [name, t] of Object.entries(done.tables)) console.log(`${name}: ${t.rows}`);
    if (done.files) console.log(`files copied: ${done.files.copied}, missing: ${done.files.missing.length}`);
    for (const name of done.unknownTables) console.log(`not exported, unknown table: ${name}`);
    console.log(
      `\nWrote ${values.out}. It holds your company's records: keep it private and delete it when done.`,
    );
    return 0;
  }
  if (!["send", "import", "discard"].includes(command)) throw new Usage(`there is no command ${command}`);
  if (!values.to) throw new Usage("--to is needed");
  const server = serverAt(values.to, credential(), { log: (line) => console.error(line) });
  const report = async (run: Run) => {
    const { text } = await server.report(run.id);
    if (!values.report) return console.log(text);
    await writeFile(values.report, `${text}\n`, { mode: 0o600 });
    console.log(`The report is in ${values.report}.`);
  };
  if (command === "discard") {
    await server.discard();
    console.log("The export is deleted from the server.");
    return 0;
  }
  if (command === "import") {
    if (!values.trial) throw new Usage("--trial is needed: the id that send printed");
    const run = await server.import(values.trial);
    console.log("Imported.");
    await report(run);
    return 0;
  }
  if (!dir) throw new Usage("which export folder?");
  const days = values["terms-days"];
  if (days !== undefined && !/^\d{1,3}$/.test(days)) throw new Usage("--terms-days must be a number of days");
  const map = values["customer-map"];
  const options = {
    payFrom: values["pay-from"] ?? null,
    termsDays: days === undefined ? null : Number(days),
    customerMap:
      map === undefined
        ? []
        : customerMap(
            await readFile(map, "utf8").catch(() => {
              throw new ExportError(`cannot read ${map}`);
            }),
          ),
    replace: values.replace === true,
    discardChanges: values["discard-changes"] === true,
  };
  await server.send(dir);
  if (values["no-trial"]) return 0;
  const run = await server.trial(options);
  await report(run);
  console.log(`\nTo import exactly this: olliefms-v2-export import --to ${values.to} --trial ${run.id}`);
  return 0;
}

process.exitCode = await main(process.argv.slice(2)).catch((err: Error & { code?: string }) => {
  if (err instanceof Usage || err.code?.startsWith("ERR_PARSE_ARGS")) {
    console.error(`olliefms-v2-export: ${err.message}\n\n${HELP}`);
    return 2;
  }
  console.error(`olliefms-v2-export: ${err instanceof ExportError ? err.message : err.stack}`);
  return 1;
});
