const DEFAULT_MAX_ENTRIES = 1000;

// Bounded set of delivered event ids. Events can arrive out of id order (each
// NOTIFY does its own DB round trip), so a monotonic high-water mark drops
// events with a lower id than one already sent. This tracks individual ids
// instead, evicting the oldest once the cap is reached.
export class DeliveredSet {
  private readonly ids = new Set<number>();
  private readonly order: number[] = [];
  private readonly max: number;

  constructor(max = DEFAULT_MAX_ENTRIES) {
    this.max = max;
  }

  add(id: number): boolean {
    if (this.ids.has(id)) return false;
    this.ids.add(id);
    this.order.push(id);
    if (this.order.length > this.max) {
      const oldest = this.order.shift();
      if (oldest !== undefined) this.ids.delete(oldest);
    }
    return true;
  }
}
