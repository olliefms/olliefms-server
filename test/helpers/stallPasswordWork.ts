import { setLimiterClock } from "../../src/auth/accountLimit.js";
import { setPasswordWorkDelay } from "../../src/auth/passwordWork.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The first compare waits until a second one is also inside the hook, so both
// have already passed the admit check. The rest then wait past the backoff
// the first compare records. A single compare, which is what a pre-charge
// admits, gives up after the cap and does not stall the suite.
export function stallPasswordWork(): () => void {
  const frozen = new Date();
  setLimiterClock(() => frozen);
  let entered = 0;
  let openSecond: () => void = () => {};
  const secondEntered = new Promise<void>((resolve) => {
    openSecond = resolve;
  });
  let finishFirst: () => void = () => {};
  const firstFinishedWaiting = new Promise<void>((resolve) => {
    finishFirst = resolve;
  });
  setPasswordWorkDelay(async () => {
    const n = ++entered;
    if (n === 1) {
      await Promise.race([secondEntered, sleep(500)]);
      finishFirst();
      return;
    }
    if (n === 2) openSecond();
    await firstFinishedWaiting;
    await sleep(2500);
  });
  return () => {
    setPasswordWorkDelay(undefined);
    setLimiterClock(undefined);
  };
}
