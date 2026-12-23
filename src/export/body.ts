// A download made while it is sent. done runs once, however it ends: sent, the
// client gone, an error, or a client that stopped reading and never left, which
// would otherwise keep its place and its database connection for good. run
// enters the company's scope, which a response read later is outside of.
export function bodyOf(
  source: AsyncGenerator<Uint8Array>,
  opts: {
    run: <T>(fn: () => T) => T;
    done: (broken: boolean) => void;
    failed?: (err: unknown) => void;
    idleMs?: number;
  },
): ReadableStream<Uint8Array> {
  let over = false;
  let idle: NodeJS.Timeout | undefined;
  const finish = (broken: boolean) => {
    if (over) return;
    over = true;
    clearTimeout(idle);
    opts.done(broken);
    // Ends the generator once what it waits for has answered or failed.
    void opts.run(() => source.return(undefined)).catch(() => {});
  };
  const watch = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    clearTimeout(idle);
    idle = setTimeout(() => {
      finish(true);
      controller.error(new Error("export: the client stopped reading"));
    }, opts.idleMs ?? 120_000);
    idle.unref();
  };
  return new ReadableStream<Uint8Array>(
    {
      start: watch,
      async pull(controller) {
        watch(controller);
        try {
          const next = await opts.run(() => source.next());
          if (over) return;
          if (next.done) {
            finish(false);
            controller.close();
          } else controller.enqueue(next.value);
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
