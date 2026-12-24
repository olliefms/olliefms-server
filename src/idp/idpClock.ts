// The IdP's clock, apart from the sessions so that what they are judged by can
// read it too.
let clock: (() => Date) | undefined;
// Tests move time. Production leaves this unset.
export function setIdpSessionClock(next: (() => Date) | undefined): void {
  clock = next;
}
export const idpNow = (): Date => clock?.() ?? new Date();
