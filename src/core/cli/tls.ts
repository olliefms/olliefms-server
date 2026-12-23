import { errorChain, failed, usage } from "../../cli/errors.js";
import type { Command } from "../../cli/runner.js";
import { probeTls, type TlsReport } from "../../net/tlsProbe.js";

// https://host[:port][/...], or host[:port] alone.
function target(value: string): { host: string; port: number } {
  let url: URL;
  try {
    url = new URL(value.includes("://") ? value : `https://${value}`);
  } catch {
    throw usage("an address is https://HOST, HOST or HOST:PORT");
  }
  if (url.protocol !== "https:" || url.username || url.password || !url.hostname) {
    throw usage("an address is https://HOST, HOST or HOST:PORT");
  }
  // URL keeps the brackets of an IPv6 address; a socket doesn't take them.
  return { host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || 443) };
}

type Checked = { address: string } & ({ error: string } | TlsReport);

function lines(c: Checked): string[] {
  if ("error" in c) return [`${c.address}: no TLS connection (${c.error})`];
  return [
    `${c.address}: ${c.protocol}, ${c.postQuantum ? "post-quantum" : "NOT post-quantum"}`,
    ...c.certificates.map(
      (k, i) => `  ${i === 0 ? "certificate" : "issued by"} ${k.subject}: ${k.algorithm}`,
    ),
    ...(c.certificateProblem ? [`  the certificate does not verify here: ${c.certificateProblem}`] : []),
  ];
}

const check: Command = {
  name: "tls check",
  synopsis: "[<address>...]",
  summary:
    "Connect to each https address and say whether it encrypts in a way a quantum computer can't undo later. " +
    "The default is PUBLIC_BASE_URL. Exit 4 when one does not.",
  args: [0, 20],
  prepare(input, { config }) {
    if (input.positionals.length === 0 && !config.publicBaseUrl.startsWith("https://")) {
      throw usage("give an address: PUBLIC_BASE_URL is not https");
    }
    const targets = (input.positionals.length ? input.positionals : [config.publicBaseUrl]).map(target);
    return async () => {
      const checked = await Promise.all(
        targets.map(async ({ host, port }): Promise<Checked> => {
          const address = `${host.includes(":") ? `[${host}]` : host}:${port}`;
          try {
            return { address, ...(await probeTls(host, port)) };
          } catch (err) {
            const code = errorChain(err).find((e) => typeof e.code === "string")?.code;
            return { address, error: String(code ?? "failed") };
          }
        }),
      );
      const text = checked.flatMap(lines);
      if (checked.every((c) => "error" in c)) throw failed(text.join("; "));
      const bad = checked.filter((c) => "error" in c || !c.postQuantum).map((c) => c.address);
      const p256 = checked.filter((c) => !("error" in c) && c.certificates.slice(1).some((k) => k.p256));
      return {
        data: { addresses: checked },
        text,
        warnings: p256.map(
          (c) =>
            `${c.address}: an issuer of its certificate has a P-256 key. Chrome refuses such public ` +
            "certificates from 2027-03-15: get one from another issuer",
        ),
        ...(bad.length
          ? { refused: { reason: "not_post_quantum", message: `not post-quantum: ${bad.join(", ")}` } }
          : {}),
      };
    };
  },
};

export const tlsCommands: readonly Command[] = [check];
