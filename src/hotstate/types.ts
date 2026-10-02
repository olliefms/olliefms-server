export interface HotState {
  rateLimit(
    key: string,
    limit: number,
    windowSeconds: number,
  ): Promise<{ allowed: boolean; remaining: number }>;
  // Gives back one attempt that rateLimit allowed for key.
  refund(key: string): Promise<void>;
}
