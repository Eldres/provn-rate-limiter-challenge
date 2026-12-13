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

// Resolved from the working directory, not __dirname: __dirname moves from
// src/ (ts-node) to dist/src/ (compiled), but the project is always run
// from its own root, so cwd is the one path that holds in both.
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
