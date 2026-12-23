import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";

// Every byte of a downloaded ZIP's files, opened by a reader that is not ours.
export async function unzipped(res: Response): Promise<string> {
  expect(res.status, res.ok ? "" : await res.text()).toBe(200);
  const dir = mkdtempSync(join(tmpdir(), "olliefms-archive-"));
  try {
    const file = join(dir, "a.zip");
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    execFileSync("unzip", ["-tq", file]);
    return execFileSync("unzip", ["-p", file], { maxBuffer: 1e9 }).toString("utf8");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
