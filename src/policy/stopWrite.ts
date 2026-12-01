import { hasScope, SCOPE } from "../core/auth/scopes.js";
import { insufficientScope } from "../http/problems.js";
import { ALLOW, type Allow, type Deny, deny } from "./types.js";

// What a stops:write:self caller may change on a stop.
const SELF_WRITABLE: ReadonlySet<string> = new Set(["eta", "actualArrival", "actualDeparture"]);

export type StopWriteRequest =
  | { op: "add" }
  | { op: "remove" }
  // fields is every key of the raw parsed request body, taken before schema
  // parsing strips anything, keys whose value is null included. A list taken
  // after parsing would let an unlisted field be silently dropped.
  | { op: "update"; fields: readonly string[] };

// The scope is named without the wire prefix. A route that sends this deny to a
// client answers with stopWriteRefusal.
export type StopWriteDeny = Deny & { requiredScope: typeof SCOPE.stopsWrite };

// Which stop writes the held scopes allow. It does not check reach: that the
// stop is on one of the caller's own trips is a separate check. A deny refuses
// the whole request, so nothing is written. An empty update is allowed here; a
// route rejects an empty patch itself.
export function checkStopWrite(held: readonly string[], request: StopWriteRequest): Allow | StopWriteDeny {
  if (hasScope(held, SCOPE.stopsWrite)) return ALLOW;
  if (
    hasScope(held, SCOPE.stopsWriteSelf) &&
    request.op === "update" &&
    request.fields.every((field) => SELF_WRITABLE.has(field))
  ) {
    return ALLOW;
  }
  return {
    ...deny(`This stop change requires scope ${SCOPE.stopsWrite}`),
    requiredScope: SCOPE.stopsWrite,
  };
}

// The response to a denied stop write: the same as any other missing scope. No
// other scope is listed, because holding one would not admit this request.
export const stopWriteRefusal = (denial: StopWriteDeny, prefix: string) =>
  insufficientScope(denial.requiredScope, prefix);
