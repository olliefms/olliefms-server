type Release = () => void;

type Lane = { active: number; waiters: Array<(release: Release) => void> };

function once(release: Release): Release {
  let done = false;
  return () => {
    if (done) return;
    done = true;
    release();
  };
}

function releaseLane(lane: Lane) {
  const next = lane.waiters.shift();
  if (next) next(once(() => releaseLane(lane)));
  else lane.active -= 1;
}

function acquireLane(lane: Lane, slots: number, queue: number): Promise<Release | null> {
  if (lane.active < slots) {
    lane.active += 1;
    return Promise.resolve(once(() => releaseLane(lane)));
  }
  if (lane.waiters.length >= queue) return Promise.resolve(null);
  return new Promise((resolve) => {
    lane.waiters.push(resolve);
  });
}

// Separate from the failure buckets. A refund brings a guess back and must
// not open another bcrypt or another pool checkout.
export class InFlight {
  private readonly hash: Lane = { active: 0, waiters: [] };
  private readonly devices = new Map<string, Lane>();

  constructor(
    private readonly hashSlots = 4,
    private readonly hashQueue = 64,
    private readonly deviceSlots = 1,
    private readonly deviceQueue = 64,
    private readonly maxDevices = 256,
  ) {}

  acquireHash(): Promise<Release | null> {
    return acquireLane(this.hash, this.hashSlots, this.hashQueue);
  }

  async acquireDevice(id: string): Promise<Release | null> {
    let lane = this.devices.get(id);
    if (!lane) {
      if (this.devices.size >= this.maxDevices) return null;
      lane = { active: 0, waiters: [] };
      this.devices.set(id, lane);
    }
    const release = await acquireLane(lane, this.deviceSlots, this.deviceQueue);
    if (!release) {
      this.drop(id);
      return null;
    }
    return once(() => {
      release();
      this.drop(id);
    });
  }

  private drop(id: string) {
    const lane = this.devices.get(id);
    if (lane && lane.active === 0 && lane.waiters.length === 0) this.devices.delete(id);
  }
}

export function guardOf(deps: { inFlight?: InFlight | undefined }): InFlight {
  if (!deps.inFlight) throw new Error("limiter in-flight guard is not configured");
  return deps.inFlight;
}
