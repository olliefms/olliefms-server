import http from "node:http";
import https from "node:https";
import type { LookupFunction } from "node:net";
import type { Resolved } from "./ssrf.js";

// One POST to a webhook, to the address resolve checked (never resolved again),
// with the URL's host name kept for TLS and the Host header. No redirect is
// followed and no proxy is used: a webhook goes straight to its receiver.

export type WebhookResponse = { status: number; snippet: string; latencyMs: number; retryAfterMs?: number };
export type WebhookSender = (
  target: Resolved,
  headers: Record<string, string>,
  body: string,
) => Promise<WebhookResponse>;

export const TIMEOUT_MS = 10_000;
const SNIPPET_BYTES = 1024;

const retryAfter = (v: string | string[] | undefined): number | undefined => {
  const s = Array.isArray(v) ? v[0] : v;
  if (s === undefined) return undefined;
  const n = Number(s);
  if (Number.isFinite(n) && n >= 0) return n * 1000;
  const at = Date.parse(s);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
};

export const sendWebhook: WebhookSender = (target, headers, body) =>
  new Promise((resolve, reject) => {
    const started = Date.now();
    const pinned: LookupFunction = (_host, opts, cb) => {
      if ((opts as { all?: boolean }).all) {
        (cb as unknown as (e: null, a: Array<{ address: string; family: number }>) => void)(null, [
          { address: target.address, family: target.family },
        ]);
      } else cb(null, target.address, target.family);
    };
    const lib = target.url.protocol === "https:" ? https : http;
    const req = lib.request(
      target.url,
      {
        method: "POST",
        lookup: pinned,
        headers: {
          ...headers,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
        timeout: TIMEOUT_MS,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          if (size < SNIPPET_BYTES) chunks.push(c);
          size += c.length;
          if (size >= SNIPPET_BYTES) res.destroy();
        });
        const done = () =>
          resolve({
            status: res.statusCode ?? 0,
            snippet: Buffer.concat(chunks).subarray(0, SNIPPET_BYTES).toString("utf8"),
            latencyMs: Date.now() - started,
            ...(retryAfter(res.headers["retry-after"]) !== undefined
              ? { retryAfterMs: retryAfter(res.headers["retry-after"]) as number }
              : {}),
          });
        res.on("end", done);
        res.on("close", done);
        res.on("error", done);
      },
    );
    const wall = setTimeout(
      () => req.destroy(new Error(`no answer within ${TIMEOUT_MS / 1000}s`)),
      TIMEOUT_MS,
    );
    req.on("timeout", () => req.destroy(new Error(`no answer within ${TIMEOUT_MS / 1000}s`)));
    req.on("error", (e) => {
      clearTimeout(wall);
      reject(e);
    });
    req.on("close", () => clearTimeout(wall));
    req.end(body);
  });
