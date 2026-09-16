import type { FieldSet } from "./types.js";

declare const internalBrand: unique symbol;
declare const publicBrand: unique symbol;
export type Internal<T> = T & { readonly [internalBrand]: true };
export type Public<T> = Partial<T> & { readonly [publicBrand]: true };

export const internal = <T extends object>(row: T) => row as Internal<T>;
export const fields =
  <Row>() =>
  (...names: (keyof Row & string)[]): FieldSet<Row> =>
    new Set(names);

export function present<T extends object>(row: Internal<T>, mask: FieldSet<T>): Public<T> {
  const out: Partial<T> = {};
  for (const key of mask) if (key in row) out[key] = row[key];
  return out as Public<T>;
}

export function presentList<T extends object>(rows: Internal<T>[], mask: FieldSet<T>): Public<T>[] {
  return rows.map((r) => present(r, mask));
}
