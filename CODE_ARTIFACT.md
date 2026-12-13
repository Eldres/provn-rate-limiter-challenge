# Code Artifact: In-Memory Rate Limiter Middleware

Full repository (tests, README, git history):
**https://github.com/Eldres/provn-rate-limiter-challenge**

This document contains the middleware, the configuration schema, and the
sample integration routes inline, for upload where only a document is
accepted.

## Middleware

`src/middleware/rateLimit.ts`:

```typescript
import { Request, Response, NextFunction } from 'express';
import { EndpointClass, RateLimitConfig } from '../config';
import { BucketStore } from '../rateLimiter/store';

const READ_METHODS = new Set(['GET', 'HEAD']);

function classifyEndpoint(method: string): EndpointClass {
  return READ_METHODS.has(method.toUpperCase()) ? 'read' : 'write';
}

export function createRateLimiter(config: RateLimitConfig, store: BucketStore) {
  return function rateLimit(req: Request, res: Response, next: NextFunction): void {
    const clientId = req.header('x-client-id');
    if (!clientId) {
      res.status(401).json({ error: 'missing_client_id', message: 'X-Client-Id header is required.' });
      return;
    }

    const tierName = config.clientTiers[clientId] ?? config.defaultTier;
    const tier = config.tiers[tierName];
    const endpointClass = classifyEndpoint(req.method);
    const limits = tier[endpointClass];
    const key = `${clientId}:${endpointClass}`;

    const bucket = store.getOrCreate(key, limits.capacity, limits.refillPerSecond);
    const result = bucket.tryConsume();

    res.setHeader('X-RateLimit-Limit', String(limits.capacity));
    res.setHeader('X-RateLimit-Remaining', String(result.remaining));

    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfterSeconds));
      res.status(429).json({
        error: 'rate_limit_exceeded',
        message: `Rate limit exceeded for ${endpointClass} requests on tier "${tierName}".`,
        retryAfterSeconds: result.retryAfterSeconds,
      });
      return;
    }

    next();
  };
}
```

`src/rateLimiter/tokenBucket.ts`:

```typescript
export interface ConsumeResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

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
```

`src/rateLimiter/store.ts`:

```typescript
import { TokenBucket } from './tokenBucket';

interface BucketEntry {
  bucket: TokenBucket;
  lastSeenMs: number;
}

const DEFAULT_IDLE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_SWEEP_INTERVAL_MS = 60 * 1000;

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
```

## Configuration schema

`src/config.ts`:

```typescript
import fs from 'fs';
import path from 'path';

export type EndpointClass = 'read' | 'write';

export interface BucketLimits {
  capacity: number;
  refillPerSecond: number;
}

export interface TierLimits {
  read: BucketLimits;
  write: BucketLimits;
}

export interface RateLimitConfig {
  defaultTier: string;
  tiers: Record<string, TierLimits>;
  clientTiers: Record<string, string>;
}

export function loadConfig(
  configPath: string = path.join(process.cwd(), 'config.json')
): RateLimitConfig {
  const raw = fs.readFileSync(configPath, 'utf-8');
  const config = JSON.parse(raw) as RateLimitConfig;
  if (!config.tiers[config.defaultTier]) {
    throw new Error(`defaultTier "${config.defaultTier}" is not defined in tiers`);
  }
  return config;
}
```

`config.json`:

```json
{
  "defaultTier": "standard",
  "tiers": {
    "standard": {
      "read": { "capacity": 100, "refillPerSecond": 1.6667 },
      "write": { "capacity": 20, "refillPerSecond": 0.3333 }
    },
    "premium": {
      "read": { "capacity": 500, "refillPerSecond": 8.3333 },
      "write": { "capacity": 100, "refillPerSecond": 1.6667 }
    }
  },
  "clientTiers": {
    "client-standard-1": "standard",
    "client-premium-1": "premium"
  }
}
```

## Integration example (sample routes)

`src/server.ts`:

```typescript
import express from 'express';
import { loadConfig } from './config';
import { createRateLimiter } from './middleware/rateLimit';
import { BucketStore } from './rateLimiter/store';
import { ordersRouter } from './routes/orders';

const app = express();
app.use(express.json());

app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

const config = loadConfig();
const store = new BucketStore();
app.use(createRateLimiter(config, store));
app.use(ordersRouter);

const PORT = process.env.PORT ? Number(process.env.PORT) : 3000;

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Listening on port ${PORT}`);
  });
}

export { app };
```

`src/routes/orders.ts`:

```typescript
import { Router } from 'express';

export const ordersRouter = Router();

ordersRouter.get('/orders', (_req, res) => {
  res.json({ orders: [] });
});

ordersRouter.post('/orders', (_req, res) => {
  res.status(201).json({ id: 'order-123', status: 'created' });
});

ordersRouter.delete('/orders/:id', (_req, res) => {
  res.status(204).send();
});
```

Full architecture notes, failure-mode analysis, production readiness plan,
and AI usage log: see `README.md` in the repository linked above.
