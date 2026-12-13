import { TokenBucket } from './tokenBucket';

interface BucketEntry {
  bucket: TokenBucket;
  lastSeenMs: number;
}

const DEFAULT_IDLE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_SWEEP_INTERVAL_MS = 60 * 1000;

// Buckets live only in this process's memory (see README "Failure modes").
// Without the sweep, a client that calls once and never returns keeps its
// bucket forever, so memory grows with every distinct client ID ever seen.
export class BucketStore {
  private readonly buckets = new Map<string, BucketEntry>();
  private readonly sweepTimer: NodeJS.Timeout;

  constructor(
    private readonly idleTtlMs: number = DEFAULT_IDLE_TTL_MS,
    sweepIntervalMs: number = DEFAULT_SWEEP_INTERVAL_MS
  ) {
    this.sweepTimer = setInterval(() => this.sweepIdleBuckets(), sweepIntervalMs);
    this.sweepTimer.unref();
  }

  getOrCreate(key: string, capacity: number, refillPerSecond: number): TokenBucket {
    const nowMs = Date.now();
    const existing = this.buckets.get(key);
    if (existing) {
      existing.lastSeenMs = nowMs;
      return existing.bucket;
    }

    const bucket = new TokenBucket(capacity, refillPerSecond, nowMs);
    this.buckets.set(key, { bucket, lastSeenMs: nowMs });
    return bucket;
  }

  private sweepIdleBuckets(): void {
    const nowMs = Date.now();
    for (const [key, entry] of this.buckets) {
      if (nowMs - entry.lastSeenMs > this.idleTtlMs) {
        this.buckets.delete(key);
      }
    }
  }

  get size(): number {
    return this.buckets.size;
  }

  stop(): void {
    clearInterval(this.sweepTimer);
  }
}
