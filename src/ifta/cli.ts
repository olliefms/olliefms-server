import { readFile } from "node:fs/promises";
import { type AuditDraft, audited } from "../cli/audit.js";
import { usage } from "../cli/errors.js";
import type { Command } from "../cli/runner.js";
import { importRates, listRates, parseRatesCsv, RatesCsvError } from "./rates.js";
import { parseQuarter } from "./store.js";

// The instance's IFTA tax rates (decision IF10, docs/operations/ifta.md).
// Rates are the same for every tenant, so these commands change the whole
// instance whatever --tenant names.

const ratesImport: Command = {
  name: "ifta rates import",
  synopsis: "<file.csv>",
  summary:
    "Load IFTA tax rates for the whole instance from a CSV with columns quarter,jurisdiction,fuel_type,rate " +
    "and optionally surcharge (US dollars per US gallon). A rate already held for the quarter, jurisdiction " +
    "and fuel type is replaced. Every line is checked before any is written.",
  args: [1, 1],
  prepare(input) {
    const file = input.positionals[0] as string;
    return async ({ db }) => {
      let text: string;
      try {
        text = await readFile(file, "utf8");
      } catch {
        throw usage(`cannot read ${file}`);
      }
      let rows: ReturnType<typeof parseRatesCsv>;
      try {
        rows = parseRatesCsv(text);
      } catch (err) {
        if (err instanceof RatesCsvError) throw usage(err.message);
        throw err;
      }
      const draft: AuditDraft = { target: null, detail: { rows: rows.length } };
      const out = await audited(db, "ifta rates import", draft, async (tx) => {
        const r = await importRates(tx, rows);
        Object.assign(draft.detail, r);
        return r;
      });
      return {
        data: out,
        text: [
          `rates added: ${out.added}`,
          `rates replaced: ${out.replaced}`,
          `quarters: ${out.quarters.join(", ") || "none"}`,
        ],
      };
    };
  },
};

const ratesList: Command = {
  name: "ifta rates list",
  synopsis: "--quarter YYYY-Qn",
  summary: "Show the IFTA tax rates held for a quarter.",
  options: { quarter: { type: "string" } },
  prepare(input) {
    const quarter = (input.string("quarter") ?? "").toUpperCase();
    if (!parseQuarter(quarter)) throw usage("--quarter must be YYYY-Qn, for example 2026-Q4");
    return async ({ db }) => {
      const rows = await listRates(db, quarter);
      return {
        data: { quarter, rates: rows },
        text: rows.length
          ? rows.map(
              (r) =>
                `${r.jurisdiction} ${r.fuelType} rate ${r.rate.toFixed(4)} surcharge ${r.surcharge.toFixed(4)}`,
            )
          : [`no rates for ${quarter}`],
      };
    };
  },
};

export const iftaCommands: readonly Command[] = [ratesImport, ratesList];
