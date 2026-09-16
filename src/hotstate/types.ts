export type PositionFix = {
  lat: number;
  lng: number;
  speedMps?: number;
  headingDeg?: number;
  accuracyM?: number;
  fixAt: string;
  deviceId: string;
};

export interface HotState {
  setCurrentPosition(assetId: string, fix: PositionFix): Promise<void>;
  getCurrentPosition(assetId: string): Promise<PositionFix | null>;
  publish(channel: string, message: unknown): Promise<void>;
  subscribe(channel: string, fn: (message: unknown) => void): () => void;
  nonceSeen(scope: string, nonce: string, ttlSeconds: number): Promise<boolean>;
  rateLimit(
    key: string,
    limit: number,
    windowSeconds: number,
  ): Promise<{ allowed: boolean; remaining: number }>;
}
