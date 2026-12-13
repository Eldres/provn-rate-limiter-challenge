import { TokenBucket } from '../src/rateLimiter/tokenBucket';

describe('TokenBucket', () => {
  it('allows requests up to capacity then blocks', () => {
    const bucket = new TokenBucket(2, 1, 0);
    expect(bucket.tryConsume(0).allowed).toBe(true);
    expect(bucket.tryConsume(0).allowed).toBe(true);
    const third = bucket.tryConsume(0);
    expect(third.allowed).toBe(false);
    expect(third.retryAfterSeconds).toBeGreaterThan(0);
  });

  it('refills tokens over time at the configured rate', () => {
    const bucket = new TokenBucket(1, 1, 0);
    expect(bucket.tryConsume(0).allowed).toBe(true);
    expect(bucket.tryConsume(500).allowed).toBe(false);
    expect(bucket.tryConsume(1000).allowed).toBe(true);
  });

  it('never refills past capacity', () => {
    const bucket = new TokenBucket(3, 10, 0);
    bucket.tryConsume(0);
    const afterLongIdle = bucket.tryConsume(60_000);
    expect(afterLongIdle.remaining).toBeLessThanOrEqual(3);
  });
});
