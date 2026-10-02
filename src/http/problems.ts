import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ZodIssue } from "zod";

const BASE = "https://olliefms.org/problems/";

export class Problem extends Error {
  constructor(
    public readonly status: number,
    public readonly slug: string,
    public readonly title: string,
    public readonly detail?: string,
    public readonly extra: Record<string, unknown> = {},
  ) {
    super(detail ?? title);
  }
  get type() {
    return BASE + this.slug;
  }
  toBody() {
    return {
      type: this.type,
      title: this.title,
      status: this.status,
      ...(this.detail ? { detail: this.detail } : {}),
      ...this.extra,
    };
  }
  respond(c: Context) {
    return c.body(JSON.stringify(this.toBody()), this.status as 400, {
      "content-type": "application/problem+json",
    });
  }
}

export const notFound = (detail?: string) => new Problem(404, "not-found", "Not Found", detail);
export const unauthorized = (detail?: string) => new Problem(401, "unauthorized", "Unauthorized", detail);
export const forbidden = (detail?: string) => new Problem(403, "forbidden", "Forbidden", detail);
export const conflict = (detail: string, extra?: Record<string, unknown>) =>
  new Problem(409, "conflict", "Conflict", detail, extra);
export const tooManyRequests = (detail?: string) =>
  new Problem(429, "too-many-requests", "Too Many Requests", detail);
export const idempotencyMismatch = (detail?: string) =>
  new Problem(
    422,
    "idempotency-mismatch",
    "Idempotency Key Reused",
    detail ?? "This key was used for a different request",
  );
export const idempotencyInProgress = (detail?: string) =>
  new Problem(
    409,
    "idempotency-in-progress",
    "Idempotency Key In Progress",
    detail ?? "A request with this key is still running",
  );
export const validation = (issues: ZodIssue[]) =>
  new Problem(400, "validation", "Validation Failed", "One or more fields are invalid", {
    errors: issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  });

export function problemHandler(err: unknown, c: Context) {
  if (err instanceof Problem) return err.respond(c);
  if (err instanceof HTTPException) {
    if (err.status === 400) {
      const detail = err.message.trim() === "" ? undefined : err.message;
      return new Problem(400, "bad-request", "Bad Request", detail).respond(c);
    }
    return new Problem(err.status, "request-error", "Request Error").respond(c);
  }
  console.error(err);
  return new Problem(500, "internal", "Internal Server Error").respond(c);
}
