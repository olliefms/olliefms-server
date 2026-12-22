// CI: node scripts/image/size.ts <image> <commit> <output.json> <main's size.json>.
// Writes the image's size to output.json and prints a Markdown report.
//
// The total is the length of the exported file system, not docker's own Size,
// which counts differently from one image store and docker version to the next.
// The parts are tar streams too, so each file's header and padding count
// towards the part it is in and not towards the rest.
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { type ImageSize, readSize, sizeReport } from "./sizeReport.ts";

const [image, commit, output, main] = process.argv.slice(2);
if (!image || !commit || !output || !main) {
  throw new Error("usage: size.ts <image> <commit> <output.json> <main's size.json>");
}

const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();

async function exportedBytes(ref: string): Promise<number> {
  const container = docker("create", ref);
  try {
    const child = spawn("docker", ["export", container], { stdio: ["ignore", "pipe", "inherit"] });
    let bytes = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
    });
    const [code] = await once(child, "close");
    if (code !== 0) throw new Error(`docker export exited ${code}`);
    return bytes;
  } finally {
    docker("rm", container);
  }
}

function directoryBytes(ref: string, dir: string): number {
  const count = 'tar -c -C / "$1" | wc -c';
  const line = docker("run", "--rm", "--user", "root", "--entrypoint", "sh", ref, "-c", count, "sh", dir);
  const bytes = Number.parseInt(line, 10);
  if (!Number.isFinite(bytes)) throw new Error(`cannot read the size of ${dir}: ${line}`);
  return bytes;
}

const size: ImageSize = {
  commit,
  total: await exportedBytes(image),
  nodeModules: directoryBytes(image, "app/node_modules"),
  dist: directoryBytes(image, "app/dist"),
};
fs.writeFileSync(output, `${JSON.stringify(size)}\n`);
console.log(sizeReport(size, readSize(main)));
