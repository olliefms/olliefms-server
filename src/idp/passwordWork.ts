let delay: (() => Promise<void>) | undefined;

// Tests stall the compare so a charge that lands after it can miss the
// one-second backoff. Production leaves this unset.
export function setPasswordWorkDelay(next: (() => Promise<void>) | undefined): void {
  delay = next;
}

export async function waitForPasswordWork(): Promise<void> {
  if (delay) await delay();
}

let hashDelay: (() => Promise<void>) | undefined;

// Tests stall the hashing of a new password, to see which locks are held
// while it runs. Production leaves this unset.
export function setPasswordHashDelay(next: (() => Promise<void>) | undefined): void {
  hashDelay = next;
}

// Hashes a new password as better-auth does. Every new password is hashed here.
export async function hashNewPassword(
  ctx: { password: { hash(password: string): Promise<string> } },
  password: string,
): Promise<string> {
  if (hashDelay) await hashDelay();
  return ctx.password.hash(password);
}
