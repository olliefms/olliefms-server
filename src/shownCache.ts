import { currentTenantId, requireTenantId } from "./tenancy/context.js";

// Something of the company's that pages anyone may load show as often as they
// are asked: read at most once every few seconds for each company, and never
// waited on for long. A change made in this process shows at once, one made in
// another within SHOWN_FRESH_MS.
export const SHOWN_FRESH_MS = 5_000;
export const SHOWN_WAIT_MS = 1_000;
const SHOWN_MAX = 10_000;

type Entry<T> = { value: T | undefined; until: number; loading: Promise<T> | null };

export function shownCache<T, Source>(read: (from: Source) => Promise<T>) {
  const entries = new Map<string, Entry<T>>();
  return {
    forget: () => void entries.delete(requireTenantId()),
    // What was read last, however old, without asking the database.
    last: (): T | undefined => entries.get(currentTenantId() ?? "")?.value,
    // Throws when it can't be read in time and never was.
    async get(from: Source): Promise<T> {
      const id = requireTenantId();
      let entry = entries.get(id);
      if (entry?.value !== undefined && Date.now() < entry.until) return entry.value;
      if (!entry) {
        if (entries.size >= SHOWN_MAX) entries.clear();
        entry = { value: undefined, until: 0, loading: null };
        entries.set(id, entry);
      }
      const mine = entry;
      mine.loading ??= read(from)
        .then((value) => {
          mine.value = value;
          mine.until = Date.now() + SHOWN_FRESH_MS;
          return value;
        })
        .finally(() => {
          mine.loading = null;
        });
      // One that is given up on still ends, perhaps by failing.
      mine.loading.catch(() => {});
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          mine.loading,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("no answer in time")), SHOWN_WAIT_MS);
          }),
        ]);
      } catch (err) {
        if (mine.value === undefined) throw err;
        // The one from before, and no more waiting for a while.
        mine.until = Date.now() + SHOWN_FRESH_MS;
        return mine.value;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
