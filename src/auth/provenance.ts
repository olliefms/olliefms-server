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

// The caller's device during a sign-in that mints a session. Unlike mintedBy,
// this does not stamp the insert by itself. The session hook stamps only when
// the signing-in user owns the device.
const signInDevice = new AsyncLocalStorage<string>();

export function signInDeviceCandidate(): string | undefined {
  return signInDevice.getStore();
}

export function withSignInDevice<T>(deviceSessionId: string, fn: () => Promise<T>): Promise<T> {
  return signInDevice.run(deviceSessionId, fn);
}
