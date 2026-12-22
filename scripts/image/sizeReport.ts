import fs from "node:fs";

/** Bytes. `total` is the image's whole file system; the others are parts of it. */
export type ImageSize = { commit: string; total: number; nodeModules: number; dist: number };

/** A size recorded by an earlier run, or null when there is none that can be read. */
export function readSize(file: string): ImageSize | null {
  try {
    const size = JSON.parse(fs.readFileSync(file, "utf8")) as ImageSize;
    const numbers = [size.total, size.nodeModules, size.dist];
    return typeof size.commit === "string" && numbers.every(Number.isFinite) ? size : null;
  } catch {
    return null;
  }
}

const mb = (bytes: number) => (bytes / 1e6).toFixed(1);

function change(now: number, before: number): string {
  const delta = mb(now - before);
  if (Number(delta) === 0) return "none";
  const percent = before > 0 ? ` (${(((now - before) / before) * 100).toFixed(1)}%)` : "";
  return `${now > before ? "+" : ""}${delta}${percent}`;
}

/** The Markdown for the CI job's summary. */
export function sizeReport(now: ImageSize, main: ImageSize | null): string {
  const rows: [string, (size: ImageSize) => number][] = [
    ["Whole image", (size) => size.total],
    ["node_modules", (size) => size.nodeModules],
    ["dist", (size) => size.dist],
    ["Node base image and the rest", (size) => size.total - size.nodeModules - size.dist],
  ];
  const lines = main
    ? [
        "| MB, uncompressed | This build | main | Change |",
        "| --- | ---: | ---: | ---: |",
        ...rows.map(
          ([name, of]) => `| ${name} | ${mb(of(now))} | ${mb(of(main))} | ${change(of(now), of(main))} |`,
        ),
        "",
        `Compared with main at ${main.commit.slice(0, 7)}.`,
      ]
    : [
        "| MB, uncompressed | This build |",
        "| --- | ---: |",
        ...rows.map(([name, of]) => `| ${name} | ${mb(of(now))} |`),
        "",
        "No recorded size for main to compare with.",
      ];
  return ["### Container image size", "", ...lines, ""].join("\n");
}
