// What vitest's JSON report leaves out: errors outside any test, and tests that
// passed only when tried again. Written to UPGRADE_NOTES for old-tests.ts.
import { writeFileSync } from "node:fs";
import type { Reporter, SerializedError, TestModule } from "vitest/node";

export type Notes = { outside: string[]; retried: string[] };

export default class implements Reporter {
  onTestRunEnd(modules: readonly TestModule[], unhandled: readonly SerializedError[]): void {
    const notes: Notes = { outside: unhandled.map((e) => e.stack ?? e.message), retried: [] };
    for (const module of modules)
      for (const test of module.children.allTests())
        if (test.ok() && (test.diagnostic()?.retryCount ?? 0) > 0)
          notes.retried.push(`${module.relativeModuleId}: ${test.fullName}`);
    writeFileSync(process.env.UPGRADE_NOTES as string, JSON.stringify(notes));
  }
}
