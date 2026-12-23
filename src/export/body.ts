// A download made while it is sent. It ends, and done runs once, when it is all
// sent; when the client goes, or stops reading; when it fails; when it takes
// too long, since it keeps a place, a database connection and an old snapshot
// that others need; when whoever asked may no longer have it; and when the
// server stops. run enters the company's scope, which a response read later is
// outside of.
export type DownloadLimits = {
  // How long the client may take over one piece.
  idleMs: number;
  // How long the whole download may take.
  totalMs: number;
  // How often allowed is asked.
  checkMs: number;
};
export const DOWNLOAD_LIMITS: DownloadLimits = { idleMs: 120_000, totalMs: 3_600_000, checkMs: 30_000 };

const running = new Set<(why: string) => void>();
// Breaks off every download, as the server stops.
export function endDownloads(): void {
  for (const end of [...running]) end("the server is stopping");
}

export function bodyOf(
  source: AsyncGenerator<Uint8Array>,
  opts: {
    run: <T>(fn: () => T) => T;
    done: (broken: boolean) => void;
    allowed?: () => Promise<boolean>;
    failed?: (err: unknown) => void;
    limits?: DownloadLimits;
  },
): ReadableStream<Uint8Array> {
  const limits = opts.limits ?? DOWNLOAD_LIMITS;
  let over = false;
  let idle: NodeJS.Timeout | undefined;
  let checkedAt = Date.now();
  let breakOff: (why: string) => void = () => {};
  const total = setTimeout(() => breakOff("it took too long"), limits.totalMs);
  total.unref();
  const finish = (broken: boolean) => {
    if (over) return;
    over = true;
    clearTimeout(idle);
    clearTimeout(total);
    running.delete(breakOff);
    opts.done(broken);
    // Ends the generator once what it waits for has answered or failed.
    void opts.run(() => source.return(undefined)).catch(() => {});
  };
  return new ReadableStream<Uint8Array>(
    {
      start(controller) {
        breakOff = (why) => {
          if (over) return;
          finish(true);
          controller.error(new Error(`export: ${why}`));
        };
        running.add(breakOff);
      },
      async pull(controller) {
        // The client is waiting now, not the server.
        clearTimeout(idle);
        try {
          if (opts.allowed && Date.now() - checkedAt >= limits.checkMs) {
            const may = await opts.run(opts.allowed);
            if (!may) return breakOff("no longer allowed");
            checkedAt = Date.now();
          }
          const next = await opts.run(() => source.next());
          if (over) return;
          if (next.done) {
            finish(false);
            controller.close();
            return;
          }
          controller.enqueue(next.value);
          idle = setTimeout(() => breakOff("the client stopped reading"), limits.idleMs);
          idle.unref();
        } catch (err) {
          if (over) return;
          opts.failed?.(err);
          finish(true);
          controller.error(err);
        }
      },
      cancel: () => finish(true),
    },
    { highWaterMark: 1 },
  );
}
