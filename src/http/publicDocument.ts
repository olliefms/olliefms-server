import { Resolver as DnsResolver } from "node:dns/promises";
import https from "node:https";
import { pinnedLookup, type Resolver, resolveTarget, WebhookTargetError } from "../webhooks/ssrf.js";

// One GET of a small public document whose address a stranger chose. The same
// rules as a webhook's call (src/webhooks/ssrf.ts): https only, the host
// resolved once, every address it resolves to public, the connection made to
// the address checked, no redirect followed, no proxy, no cookie or
// credential sent. The whole exchange has one deadline, and an answer over the
// size limit is dropped. Only a 200's body is read.

export type PublicDocument = {
  status: number;
  contentType: string;
  cacheControl: string;
  body: string;
};

// temporary: trying again later may work (no answer, no address); otherwise
// the address itself is refused.
export class DocumentFetchError extends Error {
  constructor(
    message: string,
    readonly temporary: boolean,
  ) {
    super(message);
  }
}

export type DocumentFetcher = (url: string) => Promise<PublicDocument>;

const DEADLINE_MS = 5_000;

// Asks the name servers itself, and stops when told to. dns.lookup would hold
// one of the process's few lookup threads until it gives up on its own, so a
// stranger's silent name server could stall every other lookup here.
const cancellableResolver =
  (signal: AbortSignal): Resolver =>
  async (host) => {
    const dns = new DnsResolver({ timeout: 2_000, tries: 2 });
    const cancel = () => dns.cancel();
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const [v4, v6] = await Promise.allSettled([dns.resolve4(host), dns.resolve6(host)]);
      return [
        ...(v4.status === "fulfilled" ? v4.value.map((address) => ({ address, family: 4 })) : []),
        ...(v6.status === "fulfilled" ? v6.value.map((address) => ({ address, family: 6 })) : []),
      ];
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  };

export async function fetchPublicDocument(
  url: string,
  options: { maxBytes: number; deadlineMs?: number; resolve?: Resolver },
): Promise<PublicDocument> {
  const deadlineMs = options.deadlineMs ?? DEADLINE_MS;
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new DocumentFetchError(`no answer within ${deadlineMs / 1000}s`, true));
      abort.abort();
    }, deadlineMs);
  });
  try {
    return await Promise.race([exchange(url, options, abort.signal), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

async function exchange(
  url: string,
  options: { maxBytes: number; resolve?: Resolver },
  signal: AbortSignal,
): Promise<PublicDocument> {
  const target = await resolveTarget(
    url,
    { allowHttp: false, allowedCidrs: [] },
    options.resolve ?? cancellableResolver(signal),
  ).catch((err: unknown) => {
    if (!(err instanceof WebhookTargetError)) throw err;
    throw new DocumentFetchError(err.message, /did not resolve$/.test(err.message));
  });
  return new Promise((resolve, reject) => {
    const failed = (err: Error) => reject(new DocumentFetchError(err.message, true));
    const req = https.request(
      target.url,
      {
        method: "GET",
        lookup: pinnedLookup(target),
        headers: { accept: "application/json", "user-agent": "olliefms-server" },
        agent: false,
        signal,
      },
      (res) => {
        const answer = {
          status: res.statusCode ?? 0,
          contentType: res.headers["content-type"] ?? "",
          cacheControl: res.headers["cache-control"] ?? "",
        };
        // An error page's size says nothing: its status is the answer.
        if (answer.status !== 200) {
          resolve({ ...answer, body: "" });
          res.on("error", () => {});
          res.destroy();
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > options.maxBytes) {
            reject(new DocumentFetchError(`more than ${options.maxBytes} bytes`, false));
            res.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on("error", failed);
        // After "end" the promise is settled and this does nothing.
        res.on("close", () => failed(new Error("the answer was cut off")));
        res.on("end", () => resolve({ ...answer, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", failed);
    req.end();
  });
}
