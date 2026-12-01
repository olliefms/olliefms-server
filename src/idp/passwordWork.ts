let delay: (() => Promise<void>) | undefined;

// Tests stall the compare so a charge that lands after it can miss the
// one-second backoff. Production leaves this unset.
export function setPasswordWorkDelay(next: (() => Promise<void>) | undefined): void {
  delay = next;
}

export async function waitForPasswordWork(): Promise<void> {
  if (delay) await delay();
}
