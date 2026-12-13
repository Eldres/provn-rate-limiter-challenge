import express from 'express';
import request from 'supertest';
import { createRateLimiter } from '../src/middleware/rateLimit';
import { BucketStore } from '../src/rateLimiter/store';
import { RateLimitConfig } from '../src/config';

// refillPerSecond: 0 keeps these tests deterministic with no time mocking.
// A bucket with no refill only ever shrinks, so capacity alone decides
// pass/fail.
const testConfig: RateLimitConfig = {
  defaultTier: 'standard',
  tiers: {
    standard: {
      read: { capacity: 2, refillPerSecond: 0 },
      write: { capacity: 1, refillPerSecond: 0 },
    },
    premium: {
      read: { capacity: 5, refillPerSecond: 0 },
      write: { capacity: 3, refillPerSecond: 0 },
    },
  },
  clientTiers: { 'premium-client': 'premium' },
};

function buildApp(config: RateLimitConfig, store: BucketStore) {
  const app = express();
  app.use(createRateLimiter(config, store));
  app.get('/orders', (_req, res) => res.json({ ok: true }));
  app.post('/orders', (_req, res) => res.status(201).json({ ok: true }));
  return app;
}

describe('rate limit middleware', () => {
  let store: BucketStore;

  afterEach(() => {
    store.stop();
  });

  it('rejects a request with no client ID header', async () => {
    store = new BucketStore();
    const app = buildApp(testConfig, store);
    await request(app).get('/orders').expect(401);
  });

  it('allows requests under the read limit, then 429s with Retry-After', async () => {
    store = new BucketStore();
    const app = buildApp(testConfig, store);
    await request(app).get('/orders').set('X-Client-Id', 'client-a').expect(200);
    await request(app).get('/orders').set('X-Client-Id', 'client-a').expect(200);
    const res = await request(app).get('/orders').set('X-Client-Id', 'client-a').expect(429);
    expect(res.headers['retry-after']).toBeDefined();
  });

  it('enforces a stricter limit on write endpoints than on reads', async () => {
    store = new BucketStore();
    const app = buildApp(testConfig, store);
    await request(app).post('/orders').set('X-Client-Id', 'client-b').expect(201);
    await request(app).post('/orders').set('X-Client-Id', 'client-b').expect(429);
  });

  it('gives a premium client a higher limit than a standard client', async () => {
    store = new BucketStore();
    const app = buildApp(testConfig, store);
    for (let i = 0; i < 5; i += 1) {
      await request(app).get('/orders').set('X-Client-Id', 'premium-client').expect(200);
    }
    await request(app).get('/orders').set('X-Client-Id', 'premium-client').expect(429);
  });
});
