import { Resolver as DnsResolver } from "node:dns/promises";
import https from "node:https";
import type { LookupFunction } from "node:net";
import { type Resolver, resolveTarget, WebhookTargetError } from "../webhooks/ssrf.js";

// One GET of a small public document whose address a stranger chose. The same
// rules as a webhook's call (src/webhooks/ssrf.ts): https only, the host
// resolved once, every address it resolves to public, the connection made to
// an address checked, no redirect followed, no proxy, no cookie or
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

// What is sent besides a plain GET: a form, or a credential of the address's own.
export type DocumentRequest = { headers?: Record<string, string>; form?: URLSearchParams };

const DEADLINE_MS = 5_000;

// How long the other address family is waited for once one has answered.
const FAMILY_GRACE_MS = 300;

// Asks the name servers itself, and stops when told to. dns.lookup would hold
// one of the process's few lookup threads until it gives up on its own, so a
// stranger's silent name server could stall every other lookup here. The hosts
// file is not read. servers: a test's own.
export const cancellableResolver =
  (signal: AbortSignal, servers?: readonly string[]): Resolver =>
  async (host) => {
    const dns = new DnsResolver({ timeout: 2_000, tries: 2 });
    if (servers) dns.setServers(servers);
    const cancel = () => dns.cancel();
    signal.addEventListener("abort", cancel, { once: true });
    const found: Array<{ address: string; family: number }> = [];
    const add = (family: number) => (addresses: string[]) => {
      for (const address of addresses) found.push({ address, family });
      return addresses.length > 0;
    };
    const none = () => false;
    let grace: NodeJS.Timeout | undefined;
    try {
      const both = [dns.resolve4(host).then(add(4), none), dns.resolve6(host).then(add(6), none)];
      // Some name servers answer for one family and never for the other.
      const oneIsEnough = new Promise<void>((resolve) => {
        for (const family of both) {
          void family.then((any) => {
            if (any) grace ??= setTimeout(resolve, FAMILY_GRACE_MS);
          });
        }
      });
      await Promise.race([Promise.all(both), oneIsEnough]);
      return [...found];
    } finally {
      clearTimeout(grace);
      signal.removeEventListener("abort", cancel);
      dns.cancel();
    }
  };

type FetchOptions = {
  maxBytes: number;
  deadlineMs?: number;
  resolve?: Resolver;
  // Private networks it may reach all the same.
  allowedCidrs?: readonly string[];
  request?: DocumentRequest;
};

export async function fetchPublicDocument(url: string, options: FetchOptions): Promise<PublicDocument> {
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

async function exchange(url: string, options: FetchOptions, signal: AbortSignal): Promise<PublicDocument> {
  let addresses: Array<{ address: string; family: number }> = [];
  const resolveHost = options.resolve ?? cancellableResolver(signal);
  const target = await resolveTarget(
    url,
    { allowHttp: false, allowedCidrs: options.allowedCidrs ?? [] },
    async (host) => {
      addresses = await resolveHost(host);
      return addresses;
    },
  ).catch((err: unknown) => {
    if (!(err instanceof WebhookTargetError)) throw err;
    throw new DocumentFetchError(err.message, /did not resolve$/.test(err.message));
  });
  // Every address was checked, so Node may try each in turn: a host with both
  // families is reached from a network that has only one (net's own default,
  // autoSelectFamily, asks for them all).
  const lookup: LookupFunction = (_host, opts, cb) => {
    if ((opts as { all?: boolean }).all) {
      (cb as unknown as (e: null, a: typeof addresses) => void)(null, addresses);
    } else cb(null, target.address, target.family);
  };
  const form = options.request?.form?.toString();
  return new Promise((resolve, reject) => {
    const failed = (err: Error) => reject(new DocumentFetchError(err.message, true));
    const req = https.request(
      target.url,
      {
        method: form === undefined ? "GET" : "POST",
        lookup,
        headers: {
          ...options.request?.headers,
          accept: "application/json",
          "user-agent": "olliefms-server",
          ...(form === undefined
            ? {}
            : {
                "content-type": "application/x-www-form-urlencoded",
                "content-length": String(Buffer.byteLength(form)),
              }),
        },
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
    req.end(form);
  });
}
