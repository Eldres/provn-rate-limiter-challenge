export interface ConsumeResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

// Token bucket: holds up to `capacity` tokens, refills continuously at
// `refillPerSecond`. A burst can spend the full capacity at once; sustained
// traffic is capped at the refill rate. This is why it was picked over a
// fixed-window counter, which allows up to 2x the limit across a window
// boundary (see README "Why token bucket").
export class TokenBucket {
  private tokens: number;
  private lastRefillMs: number;

  constructor(
    private readonly capacity: number,
    private readonly refillPerSecond: number,
    nowMs: number = Date.now()
  ) {
    this.tokens = capacity;
    this.lastRefillMs = nowMs;
  }

  private refill(nowMs: number): void {
    const elapsedSeconds = (nowMs - this.lastRefillMs) / 1000;
    if (elapsedSeconds <= 0) {
      return;
    }
    const refillAmount = elapsedSeconds * this.refillPerSecond;
    this.tokens = Math.min(this.capacity, this.tokens + refillAmount);
    this.lastRefillMs = nowMs;
  }

  tryConsume(nowMs: number = Date.now()): ConsumeResult {
    this.refill(nowMs);

    if (this.tokens >= 1) {
      this.tokens -= 1;
      return { allowed: true, remaining: Math.floor(this.tokens), retryAfterSeconds: 0 };
    }

    const deficit = 1 - this.tokens;
    const retryAfterSeconds = Math.ceil(deficit / this.refillPerSecond);
    return { allowed: false, remaining: 0, retryAfterSeconds };
  }
}
