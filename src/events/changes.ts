import type { Principal } from "../core/auth/principal.js";

// Old and new values in an update event's payload (D11 of the 2026-12-06
// review). An `<kind>.updated` event's payload is
//
//   { changed: ["name", "payRates"], before: { name: "A", payRates: {...} }, after: { name: "B", ... } }
//
// `changed` names every field that changed, whoever reads it. `before` and
// `after` hold each named field's value as the record's own API shape shows
// it (the policy's unmasked view), so a client can show "rate 2,400 -> 2,100"
// without fetching history. The journal stores every value; what a reader
// gets is cut down per field by the same mask the record has for that reader
// (presentEventPayload), so a value hidden on the record (pay rates, revenue
// lines) is hidden in its events too.
//
// A policy registers its kind's view and mask with registerChangeView; a
// store builds the payload with changePayload. A kind with no view registered
// is a programming error, so changePayload throws rather than write an event
// a reader could not be masked against.

type View = Record<string, unknown>;

export type ChangeView<Row> = {
  // The record as the API shows it, every field present (no mask applied).
  view: (row: Row) => View;
  // The view fields a reader of this kind's events may see. Only called for a
  // reader the kind's event visibility already let through. payload is the
  // event's own, for a kind whose mask depends on the record (a trip's on its
  // drivers and truck, which its events name as payload.owners).
  mask: (p: Principal, payload: Record<string, unknown>) => ReadonlySet<string>;
  // A changed name that is not itself a view field: the view fields it stands
  // for. One field gives that field's value; several give an object of them.
  // A name is shown only when the reader sees every field it stands for.
  names?: Readonly<Record<string, readonly string[]>>;
};

type AnyChangeView = ChangeView<never>;
const byKind = new Map<string, AnyChangeView>();

export function registerChangeView<Row>(entityKind: string, spec: ChangeView<Row>): void {
  byKind.set(entityKind, spec as unknown as AnyChangeView);
}

const fieldsOf = (spec: AnyChangeView, name: string) => spec.names?.[name] ?? [name];

function valueFor(spec: AnyChangeView, view: View, name: string): unknown {
  const fields = fieldsOf(spec, name);
  if (fields.length === 1) return view[fields[0] as string] ?? null;
  return Object.fromEntries(fields.map((f) => [f, view[f] ?? null]));
}

export type ChangePayload = { changed: string[]; before: View; after: View };

// The payload of an update event: the names that changed, with each one's
// value before and after. before and after are the whole rows (or records)
// as the store has them on either side of the write.
export function changePayload<Row>(
  entityKind: string,
  before: Row,
  after: Row,
  changed: string[],
): ChangePayload {
  const spec = byKind.get(entityKind);
  if (!spec) throw new Error(`changePayload: no change view registered for ${entityKind}`);
  const view = spec.view as unknown as (row: Row) => View;
  const was = view(before);
  const now = view(after);
  return {
    changed,
    before: Object.fromEntries(changed.map((name) => [name, valueFor(spec, was, name)])),
    after: Object.fromEntries(changed.map((name) => [name, valueFor(spec, now, name)])),
  };
}

const isView = (v: unknown): v is View => typeof v === "object" && v !== null && !Array.isArray(v);

// The payload as this reader may see it: before and after keep only the names
// whose fields the reader's mask shows. changed is left whole: that a field
// changed is not hidden, only its values. Any other payload passes unchanged.
export function presentEventPayload(p: Principal, entityKind: string, payload: unknown): unknown {
  if (!isView(payload) || (!isView(payload.before) && !isView(payload.after))) return payload;
  const spec = byKind.get(entityKind);
  const shown = spec ? spec.mask(p, payload) : new Set<string>();
  const keep = (values: unknown) => {
    if (!isView(values)) return values;
    const out: View = {};
    for (const [name, value] of Object.entries(values)) {
      if (spec && fieldsOf(spec, name).every((f) => shown.has(f))) out[name] = value;
    }
    return out;
  };
  return { ...payload, before: keep(payload.before), after: keep(payload.after) };
}
