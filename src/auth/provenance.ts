import { AsyncLocalStorage } from "node:async_hooks";

// The device session that is making the current request. better-auth inserts
// read this from the same call stack and write it on the INSERT, not after.
const mintedBy = new AsyncLocalStorage<string>();

export function mintedByDevice(): string | undefined {
  return mintedBy.getStore();
}

export function withMintedBy<T>(deviceSessionId: string, fn: () => Promise<T>): Promise<T> {
  return mintedBy.run(deviceSessionId, fn);
}
