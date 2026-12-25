import type { Db, Tx } from "../db/client.js";
import { enqueue } from "../jobs/queue.js";

export const PER_DIEM_JOB = "per_diem.count";
// full: as far back as days are counted, not the last week only. after: goes
// on with the drivers after this one.
export type CountPayload = { full?: boolean; after?: string };

export const queuePerDiemCount = (tx: Tx | Db, payload: CountPayload = {}) =>
  enqueue(tx, {
    kind: PER_DIEM_JOB,
    payload,
    dedupeKey: [
      PER_DIEM_JOB,
      ...(payload.full ? ["full"] : []),
      ...(payload.after ? [payload.after] : []),
    ].join("."),
    maxAttempts: 5,
  });
