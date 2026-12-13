import { Request, Response, NextFunction } from 'express';
import { EndpointClass, RateLimitConfig } from '../config';
import { BucketStore } from '../rateLimiter/store';

const READ_METHODS = new Set(['GET', 'HEAD']);

function classifyEndpoint(method: string): EndpointClass {
  return READ_METHODS.has(method.toUpperCase()) ? 'read' : 'write';
}

// Rejects unidentified traffic with 401 rather than falling back to an
// anonymous tier. X-Client-Id is treated as a credential here, not a plain
// parameter, so a missing one is an authentication failure, not a malformed
// request. The incident this middleware exists to prevent was one client
// flooding capacity; silently admitting unidentified traffic at any limit
// recreates that risk instead of closing it (Josh's call, not the default
// I'd have reached for).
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
