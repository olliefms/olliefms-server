import type { ServerResponse } from "node:http";
import type { Context } from "hono";
import { type SSEStreamingApi, streamSSE } from "hono/streaming";
import {
  errorCodeOrName,
  type PrincipalEnv,
  type SignedIn,
  signInRequired,
  streamPrincipalLive,
} from "../core/auth/principal.js";
import type { AppDeps } from "../core/http/deps.js";
import { invalidToken, Problem } from "../http/problems.js";
import { currentTenantId } from "../tenancy/context.js";
import { servedInFull } from "../tenancy/service.js";
import { DeliveredSet } from "./dedup.js";

// The lifecycle every server-sent stream shares: the events stream and the
// notifications stream. A stream belongs to the caller's principal, re-checks
// it on each heartbeat, ends at the credential's expiry, replays from the
// table after Last-Event-ID, and ends when the bus reports a gap. What differs
// is the source: the rows after a cursor, which of them the caller may see,
// and how one is written as a frame.

const HEARTBEAT_MS = 25_000;
// setTimeout runs a longer delay at once.
const MAX_TIMER_MS = 2 ** 31 - 1;
// One page. A full page ends the stream once a visible id from it has been
// sent, and the client resumes after the page's last row. The live buffer held while pages
// load is capped at the same size. Overflow discards that buffer and ends the
// stream even when no visible id has been sent, so a later live id cannot
// move Last-Event-ID past the dropped rows.
export const REPLAY_LIMIT = 500;
const LIVE_BUFFER_LIMIT = REPLAY_LIMIT;
// Full pages of rows the caller cannot see that one request scans before it
// ends with an id-only frame at the last row scanned (#12), so a caller who
// sees little of a large table pays for the scan a slice at a time.
export const HIDDEN_PAGE_LIMIT = 10;
// Live frames written but not yet taken by the client. A client that reads
// this slowly is ended, and resumes from Last-Event-ID (#26).
export const PENDING_WRITE_LIMIT = 100;
// How long an ended stream may take to send what it has written. A client that
// has stopped reading would otherwise hold its rows and its socket for ever.
const DRAIN_MS = 5_000;
// Open streams per principal on this instance when the config says nothing.
export const DEFAULT_STREAMS_PER_PRINCIPAL = 20;
const STREAMS_PER_DEMO = 40;

// How to end each of a principal's open streams, oldest first, per app (keyed
// by its deps object, so apps in one process, as tests build them, count apart).
const openStreams = new WeakMap<object, Map<string, Set<() => void>>>();
// How to end the open stream of a single source, by principal and name.
const singles = new WeakMap<object, Map<string, () => void>>();

// onGap means the bus lost rows it cannot redeliver. The subscriber ends, and
// the client resumes from the table with Last-Event-ID.
// A subscriber gets the rows of the tenant it subscribed as (src/events/bus.ts);
// one with no tenant gets every tenant's, and the tenant.
export type RowBus<R> = {
  subscribe(fn: (r: R, tenantId?: string) => void, onGap?: () => void): () => void;
};

export type StreamSource<R extends { id: number }> = {
  // "events", "notifications" or "changes".
  name: string;
  // One of these per caller: a new one ends the last, which may be a dead
  // connection, rather than counting beside it.
  single?: boolean;
  bus: RowBus<R>;
  // Up to limit rows with an id above after, in id order. Filters the source
  // can express in SQL go here; visible() still decides each row.
  page(after: number, limit: number): Promise<R[]>;
  // The highest id of the rows page() reads, or 0 when there are none: where
  // a stream opened with no cursor starts.
  head(): Promise<number>;
  // Whether this caller may be sent the row, live or replayed.
  visible(r: R): boolean;
  frame(r: R): string;
};

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

function poolAlreadyEnded(err: unknown): boolean {
  const seen: unknown[] = [err];
  for (let i = 0; i < seen.length && i < 4; i++) {
    const current = seen[i];
    if (!(current instanceof Error)) continue;
    if (current.message.includes("after calling end on the pool")) return true;
    if (current.cause !== undefined) seen.push(current.cause);
  }
  return false;
}

function rejectLastEventId(header: string): void {
  if (!/^\d{1,16}$/.test(header) || !Number.isSafeInteger(Number(header))) {
    throw new Problem(400, "validation", "Validation Failed", "last-event-id is out of range");
  }
}

// The checks a stream route makes before it streams, then the stream. since is
// the query's starting cursor, if the route has one; Last-Event-ID wins over it.
export function serveStream<R extends { id: number }>(
  c: Context<PrincipalEnv>,
  deps: Pick<AppDeps, "db" | "sseHeartbeatMs" | "stopping"> & Partial<Pick<AppDeps, "config">>,
  source: (principal: SignedIn) => StreamSource<R>,
  since?: number,
) {
  // A stream gets no leeway on exp. A token accepted only by the leeway is
  // refused here, so the client is told to get a new one.
  const principal = c.get("principal");
  // An access token or a device bearer: each authorises the stream until it
  // expires. Every signed-in caller has one; the route needs a caller.
  if (principal.kind === "anonymous") throw signInRequired(c);
  const expiry = principal.expiresAt;
  if (Date.now() >= expiry.getTime()) {
    throw invalidToken("token expired");
  }
  // HEAD runs this GET handler. Validate the cursor before the early return
  // so a bad Last-Event-ID is 400 on HEAD, the same as GET. The return is
  // what keeps streamSSE from leaving a subscriber and a heartbeat behind.
  const lastHeader = c.req.header("last-event-id");
  if (lastHeader !== undefined) rejectLastEventId(lastHeader);
  if (c.req.method === "HEAD") {
    return c.body(null, 200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    });
  }
  // Undefined: the stream has no cursor and starts from the present.
  let lastId: number | undefined = since;
  if (lastHeader !== undefined) lastId = Number(lastHeader);
  const src = source(principal);
  let holders = singles.get(deps);
  if (!holders) {
    holders = new Map();
    singles.set(deps, holders);
  }
  const single = src.single ? `${principal.principalId} ${src.name}` : undefined;
  if (single) holders.get(single)?.();
  // At most so many streams per principal on this instance: one more ends the
  // oldest. A proxy in front (Cloud Run's does) may not say that a client has
  // gone, so the oldest is likely a closed page, and refusing the new one
  // would keep a live page out until the dead streams' tokens expire.
  // In a visitor's demo also so many in all, since its tablets are callers too.
  let byPrincipal = openStreams.get(deps);
  if (!byPrincipal) {
    byPrincipal = new Map();
    openStreams.set(deps, byPrincipal);
  }
  const all = byPrincipal;
  const limits: Array<[string, number]> = [
    [principal.principalId, deps.config?.streamsPerPrincipal ?? DEFAULT_STREAMS_PER_PRINCIPAL],
  ];
  if (c.get("visitorDemo")) limits.push([`demo ${currentTenantId()}`, STREAMS_PER_DEMO]);
  const groups = limits.map(([key, limit]) => {
    const open = all.get(key) ?? new Set<() => void>();
    for (const endOldest of open) {
      if (open.size < limit) break;
      endOldest();
    }
    // Set after the loop: ending the last one drops the emptied set.
    all.set(key, open);
    return { key, open };
  });
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    deps.stopping?.removeEventListener("abort", replace);
    if (single && holders.get(single) === replace) holders.delete(single);
    for (const { key, open } of groups) {
      open.delete(replace);
      if (open.size === 0 && all.get(key) === open) all.delete(key);
    }
  };
  // Ended for a newer stream or because the server is stopping, maybe before
  // the callback below has run.
  let replaced = false;
  let endNow: (() => void) | undefined;
  const replace = () => {
    replaced = true;
    release();
    endNow?.();
  };
  for (const { open } of groups) open.add(replace);
  if (single) holders.set(single, replace);
  if (deps.stopping?.aborted) replace();
  else deps.stopping?.addEventListener("abort", replace, { once: true });
  const writeFrame = (stream: SSEStreamingApi, r: R) => stream.write(src.frame(r));

  const heartbeatMs = deps.sseHeartbeatMs ?? HEARTBEAT_MS;
  return streamSSE(c, async (stream) => {
    // Subscribe before the replay so an insert that commits while a query
    // is in flight is not lost. The buffer is capped. If it overflows, the
    // buffer is discarded and the stream ends when this scan stops, whether
    // or not a visible replay id has been sent. No live frame is written
    // after that. Emitting one would move Last-Event-ID past rows the
    // buffer dropped. The client resumes from the last id it was sent. A
    // short page that did not overflow drains the buffer and the stream
    // stays open. A full page that sent a visible id also ends the stream,
    // and that buffer is discarded rather than drained. A full page that
    // sent no visible id does not end the stream by itself, even when the
    // buffer overflowed while that page was read. The client would reconnect
    // with the same cursor. Those pages keep being read from the table,
    // yielding between them, until a visible id goes out or the page comes
    // back short or empty. If the buffer overflowed, that close then runs
    // and the buffered live rows are not written. After HIDDEN_PAGE_LIMIT
    // full pages with nothing visible, the stream ends with an id-only frame
    // at the last row read; the other id-only frames are a no-cursor stream's start
    // and the end of a full page whose last rows are hidden.
    // An access token authorises the stream until its exp, and a device
    // bearer until its expiry, with no leeway. The client reconnects with a
    // new one and Last-Event-ID.
    const expiresAt = expiry.getTime();
    const expired = () => Date.now() >= expiresAt;
    let buffering = true;
    let stop = false;
    // A no-cursor stream's start id, once its start frame is out. Rows at or
    // below it precede the stream, and one arriving late is not written: it
    // would move Last-Event-ID back behind the start frame.
    let floor = 0;
    // Tracks every id already delivered. Live rows arrive in id order, but
    // the buffer and the replay overlap, so membership, not a high-water
    // mark, decides whether a row still needs to go out.
    const delivered = new DeliveredSet();
    const buffered: R[] = [];
    let bufferOverflow = false;
    // Live writes the client has not taken yet.
    let pending = 0;
    const unsubscribe = src.bus.subscribe(
      (r) => {
        // A row after exp is not sent, so Last-Event-ID stays before it.
        if (stop || expired() || !src.visible(r) || r.id <= floor) return;
        if (buffering) {
          if (buffered.length >= LIVE_BUFFER_LIMIT) {
            bufferOverflow = true;
            return;
          }
          buffered.push(r);
          return;
        }
        if (!delivered.add(r.id)) return;
        if (pending >= PENDING_WRITE_LIMIT) {
          end();
          return;
        }
        pending++;
        void writeFrame(stream, r).finally(() => {
          pending--;
        });
      },
      () => end(),
    );

    // Registered before any await. A cancel that arrives during replay, or
    // before this callback starts, still has to drop the subscriber. Abort
    // does not replay listeners that subscribe after it has already run.
    let resolveWait: (() => void) | undefined;
    let heartbeat: ReturnType<typeof setTimeout> | undefined;
    const end = () => {
      if (stop) return;
      stop = true;
      release();
      if (heartbeat) clearTimeout(heartbeat);
      unsubscribe();
      resolveWait?.();
      const outgoing = (c.env as { outgoing?: ServerResponse } | undefined)?.outgoing;
      if (outgoing) {
        setTimeout(() => {
          if (!outgoing.writableFinished) outgoing.destroy();
        }, DRAIN_MS).unref();
      }
    };
    // One indexed lookup, which also re-resolves the principal's scopes. A
    // lost scope, or a failure including a thrown read, is not live.
    // A closed pool during abort is the same end, without a log line.
    // Hono's write swallows writer errors, so a dead client is not visible
    // here. onAbort runs end() and drops this timer.
    const principalStillLive = async (): Promise<boolean> => {
      if (stop || expired()) return false;
      try {
        // A company closed or suspended since the stream opened ends it too.
        return (await servedInFull(deps.db)) && (await streamPrincipalLive(deps, principal));
      } catch (err) {
        // The code only: a query error carries its parameters, a token's subject among them.
        if (!stop && !poolAlreadyEnded(err)) {
          console.error(`${src.name} stream principal check failed: ${errorCodeOrName(err)}`);
        }
        return false;
      }
    };
    // One timer at a time: the next heartbeat, or the token's exp when that
    // comes first. A timer that fires before exp (they can fire a little
    // early) only schedules the next one.
    const schedule = () => {
      if (stop) return;
      const untilExpiry = expiresAt - Date.now();
      if (untilExpiry <= heartbeatMs) {
        heartbeat = setTimeout(
          () => {
            if (expired()) end();
            else schedule();
          },
          Math.min(Math.max(untilExpiry, 0), MAX_TIMER_MS),
        );
      } else {
        heartbeat = setTimeout(tick, Math.min(heartbeatMs, MAX_TIMER_MS));
      }
      heartbeat.unref?.();
    };
    // The next timer is armed first, so a slow check or write never delays
    // the one after it, nor the end at exp. A tick whose check is still
    // running from the last one is skipped, so a slow database never piles
    // checks up (#12).
    let checking = false;
    const tick = () => {
      if (stop) return;
      schedule();
      if (checking) return;
      checking = true;
      void (async () => {
        try {
          const live = await principalStillLive();
          if (stop) return;
          if (!live) {
            end();
            return;
          }
          await stream.write(": keepalive\n\n");
        } finally {
          checking = false;
        }
      })();
    };
    stream.onAbort(end);
    endNow = end;
    if (stream.aborted || replaced) end();
    // Armed before replay, not after it. The replay loop stops when this
    // fires, so a revoke during the page is observed within one heartbeat.
    schedule();
    if (stop || stream.aborted || expired()) {
      if (heartbeat) clearTimeout(heartbeat);
      end();
      return;
    }

    let replayed = false;
    try {
      let lastVisible: number | undefined;
      let hiddenPages = 0;
      let closeAndResume = false;
      // A stream with no cursor starts at the highest id there is, read after
      // subscribing, and replays after it like any cursor. It sends that id as
      // an id-only frame (no data, so no event is dispatched, but the
      // client's Last-Event-ID is set), so a stream that ends before its first
      // event (a bus gap, an expiry) still gives its client a place to resume
      // from (#19). Buffered rows at or below it are written first, so every
      // id the stream sends is higher than the one before, and the frame goes
      // out before the replay. The id may be a row this caller cannot see; it
      // says only how far the ids have reached, as a list cursor does.
      let cursor = lastId ?? 0;
      if (lastId === undefined) {
        const start = await src.head();
        if (stop) return;
        cursor = start;
        const early = buffered.filter((r) => r.id <= start);
        const later = buffered.filter((r) => r.id > start);
        buffered.length = 0;
        buffered.push(...later);
        for (const r of early) {
          if (stop) break;
          if (delivered.add(r.id)) await writeFrame(stream, r);
        }
        if (stop) return;
        floor = start;
        await stream.write(`id: ${start}\n\n`);
      }
      if (!stop) {
        let firstPage = true;
        while (!stop) {
          if (!firstPage) {
            await yieldEventLoop();
            if (stop || stream.aborted) break;
            const live = await principalStillLive();
            if (stop || !live) {
              if (!stop) end();
              break;
            }
          }
          firstPage = false;
          const missed = await src.page(cursor, REPLAY_LIMIT);
          if (stop) break;
          if (missed.length === 0) break;
          for (const r of missed) {
            if (stop) break;
            cursor = r.id;
            if (src.visible(r) && delivered.add(r.id)) {
              await writeFrame(stream, r);
              lastVisible = r.id;
            }
          }
          if (stop) break;
          const full = missed.length === REPLAY_LIMIT;
          // Close-and-resume only once the client has a new id. A full page
          // of hidden rows would otherwise reconnect at the same cursor. When
          // the page's last rows are hidden, an id-only frame moves the client
          // past them, so they are not read again, and a client can tell a
          // page of a replay from an early end by how far its ids went.
          if (full && lastVisible !== undefined) {
            if (lastVisible !== cursor) await stream.write(`id: ${cursor}\n\n`);
            closeAndResume = true;
            break;
          }
          if (!full) break;
          // Rows commit in id order, so every row at or below the cursor has
          // been read: an id-only frame moves the client's Last-Event-ID past
          // them without dispatching an event, and it resumes there.
          if (++hiddenPages >= HIDDEN_PAGE_LIMIT) {
            await stream.write(`id: ${cursor}\n\n`);
            closeAndResume = true;
            break;
          }
        }
      }
      // Returning ends the SSE response normally (no error frame). The
      // client reconnects with Last-Event-ID set to the last id it was sent.
      // The loop above stops on an empty page, a short page, or a full page
      // that sent a visible id. bufferOverflow closes on those exits too,
      // including a hidden backlog that filled the buffer before a visible
      // id was sent. The buffer is dropped, not drained.
      if (stop || closeAndResume || bufferOverflow) {
        buffered.length = 0;
        replayed = true;
        end();
        return;
      }

      buffering = false;
      for (const r of buffered) {
        if (stop) break;
        if (r.id > floor && delivered.add(r.id)) await writeFrame(stream, r);
      }
      buffered.length = 0;
      replayed = true;
    } finally {
      if (!replayed) end();
    }
    if (stop || stream.aborted) {
      end();
      return;
    }

    await new Promise<void>((resolve) => {
      resolveWait = resolve;
      stream.onAbort(resolve);
    });
    end();
  });
}
