import { readFile, stat, writeFile } from "node:fs/promises";
import { type AuditDraft, audited } from "../cli/audit.js";
import { failed, notFound, usage } from "../cli/errors.js";
import type { Command } from "../cli/runner.js";
import { blobStoreFor } from "../documents/blobStore.js";
import { UUID_RE } from "../ids.js";
import { applyImport, checkReady, findByV3Id, findHistory, findOriginal, type Imported } from "./apply.js";
import { folderSource, takeFiles } from "./files.js";
import { customerKey } from "./plan.js";
import { day, readExport } from "./read.js";
import { reportLines } from "./report.js";

// Moving a company from OllieFMS v2 (docs/operations/v2-migration.md).

// Thrown to roll a trial run back once everything has been tried.
class TrialRun extends Error {
  constructor(readonly result: Imported) {
    super("trial run");
  }
}

// Two columns: the name in v2, the name to use. Quoted as in any CSV.
export function parseCustomerMap(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const [n, row] of text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .entries()) {
    if (row.trim() === "") continue;
    const m = /^\s*(?:"((?:[^"]|"")*)"|([^",]*))\s*,\s*(?:"((?:[^"]|"")*)"|([^",]*))\s*$/.exec(row);
    const from = (m?.[1]?.replaceAll('""', '"') ?? m?.[2] ?? "").trim();
    const to = (m?.[3]?.replaceAll('""', '"') ?? m?.[4] ?? "").trim().replace(/\s+/g, " ");
    if (!from || !to) throw usage(`line ${n + 1} of the customer map is not "name in v2,name in v3"`);
    if (map.has(customerKey(from))) throw usage(`line ${n + 1} of the customer map names a customer again`);
    map.set(customerKey(from), to);
  }
  return map;
}

const importCommand: Command = {
  name: "v2 import",
  synopsis:
    "<export folder> (--files DIR | --no-files) [--dry-run] [--pay-from YYYY-MM-DD|all|none] " +
    "[--terms-days N] [--customer-map F] [--replace [--discard-changes]] [--report F]",
  summary:
    "Bring a company's records in from OllieFMS v2, from a folder olliefms-v2-export wrote. --dry-run tries " +
    "everything and saves nothing. All of it is imported or none is. --replace takes an earlier import out first.",
  args: [1, 1],
  options: {
    files: { type: "string" },
    "no-files": { type: "boolean" },
    "dry-run": { type: "boolean" },
    "pay-from": { type: "string" },
    "terms-days": { type: "string" },
    "customer-map": { type: "string" },
    replace: { type: "boolean" },
    "discard-changes": { type: "boolean" },
    report: { type: "string" },
  },
  prepare(input, { config }) {
    const dir = input.positionals[0] as string;
    const dryRun = input.flag("dry-run");
    const replace = input.flag("replace");
    const discardChanges = input.flag("discard-changes");
    if (discardChanges && !replace) throw usage("--discard-changes goes with --replace");
    if (input.flag("no-files") && input.string("files")) throw usage("give --files or --no-files, not both");
    const payFrom = input.string("pay-from") ?? null;
    if (payFrom !== null && payFrom !== "all" && payFrom !== "none" && day(payFrom) !== payFrom) {
      throw usage("--pay-from must be a date (YYYY-MM-DD), all or none");
    }
    const terms = input.string("terms-days");
    if (terms !== undefined && (!/^\d{1,3}$/.test(terms) || Number(terms) > 365)) {
      throw usage("--terms-days must be a number of days from 0 to 365");
    }
    return async ({ db }) => {
      const mapFile = input.string("customer-map");
      const mapText = mapFile === undefined ? "" : await readFile(mapFile, "utf8").catch(() => null);
      if (mapText === null) throw usage("cannot read the customer map");
      const customerMap = parseCustomerMap(mapText);
      const v2 = await readExport(dir);
      const files = input.string("files") ?? v2.files;
      if (files && !(await stat(files).catch(() => null))?.isDirectory())
        throw usage("--files is not a folder");
      if (!files && !input.flag("no-files") && v2.tables.blobs.length) {
        throw usage(
          `v2 has ${v2.tables.blobs.length} uploaded files and the export does not hold them: name v2's folder with --files, or leave them behind with --no-files`,
        );
      }
      // Refused before any file is stored.
      await db.transaction((tx) => checkReady(tx, { replace }));
      const store = dryRun ? null : blobStoreFor(config.documents);
      const put =
        store &&
        (async (sha: string, bytes: Uint8Array) => {
          if (!(await store.has(sha))) await store.put(sha, bytes);
        });
      const options = {
        now: new Date(),
        payFrom,
        termsDays: terms === undefined ? null : Number(terms),
        customerMap,
        files: await takeFiles(v2, files && !input.flag("no-files") ? folderSource(files) : null, put),
        store,
        replace,
        discardChanges,
        dryRun,
      };
      let result: Imported;
      if (dryRun) {
        try {
          await db.transaction(async (tx) => {
            throw new TrialRun(await applyImport(tx, v2, options));
          });
          throw failed("the trial run did not finish");
        } catch (err) {
          if (!(err instanceof TrialRun)) throw err;
          result = err.result;
        }
      } else {
        const draft: AuditDraft = { target: null, detail: { replace, discardChanges, payFrom } };
        result = await audited(db, "v2 import", draft, async (tx) => {
          const r = await applyImport(tx, v2, options);
          Object.assign(draft.detail, {
            loads: r.counts.load,
            trips: r.counts.trip,
            invoices: r.counts.invoice,
            settlements: r.counts.settlement,
            documents: r.counts.document,
            replaced: r.replaced,
          });
          return r;
        });
      }
      const show = { dryRun, payFrom, external: config.oidc !== null && config.oidc !== undefined };
      const text = reportLines(v2, result, { ...show, full: false });
      const warnings: string[] = [];
      const report = input.string("report");
      if (report) {
        // After the import, so a report that cannot be written undoes nothing.
        await writeFile(report, `${reportLines(v2, result, { ...show, full: true }).join("\n")}\n`, {
          mode: 0o600,
        }).then(
          () => text.push("", `Every line is in ${report}.`),
          () => warnings.push(`the report could not be written to ${report}`),
        );
      }
      return {
        data: {
          dryRun,
          counts: result.counts,
          totals: result.plan.totals,
          issues: result.plan.issues,
          unsettled: result.plan.unsettled,
          unbilled: result.plan.unbilled,
          payDifferences: result.payDifferences,
          people: result.people,
          replaced: result.replaced,
        },
        text,
        warnings,
      };
    };
  },
};

const show: Command = {
  name: "v2 show",
  synopsis: "<id>",
  summary:
    "Show the original v2 record behind an imported one, by its v2 or v3 id, with v2's history of it and what it became.",
  args: [1, 1],
  prepare(input) {
    const id = (input.positionals[0] as string).toLowerCase();
    if (!UUID_RE.test(id)) throw usage("give a record's id");
    return async ({ db }) => {
      const byV3 = await findByV3Id(db, id);
      const v2Id = byV3[0]?.v2Id ?? id;
      const rows = byV3[0]?.source ? byV3 : await findOriginal(db, v2Id);
      if (!rows.length) throw notFound("no_such_import", "no imported v2 record has this id");
      const history = await findHistory(db, v2Id);
      const records = rows.map((r) => ({
        v2Table: r.v2Table,
        v2Id: r.v2Id,
        became: r.v3Table ? { table: r.v3Table, id: r.v3Id } : null,
        record: r.source,
      }));
      return {
        data: { records, history },
        text: [
          ...records.flatMap((r) => [
            `v2 ${r.v2Table} ${r.v2Id}`,
            r.became ? `became ${r.became.table} ${r.became.id}` : "became no record of its own in v3",
            ...JSON.stringify(r.record, null, 2).split("\n"),
          ]),
          ...(history.length ? ["", "History in v2"] : []),
          ...history.map((h) => `  ${h.occurred_at}  ${h.event_type}${h.payload ? `  ${h.payload}` : ""}`),
        ],
      };
    };
  },
};

export const v2Commands: readonly Command[] = [importCommand, show];
