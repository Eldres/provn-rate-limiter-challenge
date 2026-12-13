# In-Memory Rate Limiter Middleware

**Approach:** Express middleware enforces per-client and per-endpoint request
limits using a token bucket per `(clientId, read|write)` pair, held in a
single process's memory. Config lives in `config.json` and can change
without a code edit.

This README is structured to satisfy two separate challenge instances with
different submission requirements: the three lettered sections below are
required as their own document on one instance, and fold into "the
README" on the other. Everything after Section C is supporting detail for
whoever is actually reading this at 11pm.

## Section A: Architecture & Trade-offs

**Algorithm choice:** token bucket over a fixed-window counter. A fixed
window lets a client burst up to 2x its stated limit by spending its whole
budget at the end of one window and again at the start of the next, since
the counter resets on a clock tick. A token bucket has no clock tick to
burst across: tokens refill continuously, proportional to elapsed time,
capped at the bucket's capacity. The implementation cost over a fixed
window is small, one extra field tracking the last refill time and one
multiply.

**Trade-offs:** this handles bursty-but-legitimate traffic well (a client
catching up after being idle isn't punished the way a strict per-second cap
would punish it), and gives a simple mental model to anyone adjusting the
config: capacity is the max burst, refill rate is the sustained rate. It
breaks down entirely on the in-memory constraint: the bucket's state lives
in one process, has no visibility into any other process, and disappears
on restart. See Section B1 for specifics.

**How per-client and per-endpoint limiting interact:** not as two separate
checks, but through the bucket key itself. Each client gets two buckets:
one for `read` requests (GET/HEAD), one for `write` requests (everything
else), each sized by that client's tier in `config.json`. A standard
client might get 100 req/min on reads and 20 req/min on writes; premium
gets higher numbers on both. Classifying by HTTP method rather than by
route keeps the middleware generic: adding a new route needs zero new
config, since every route is already a read or a write.

**What I'd change with more time:** put the bucket state behind a small
storage interface now, before adding Redis, so a production migration
swaps only the implementation behind that interface, not the middleware
itself; add the `X-RateLimit-Reset` header; and add real authentication
behind `X-Client-Id`, since nothing currently verifies the header's value,
it's trusted only because this is a proof of concept.

## Section B: Production Readiness Plan

### B1: Failure Modes & Scaling Plan

**(1) Process restart:** every bucket resets to full, so every client gets
a fresh quota. Acceptable for a proof of concept; the real risk is a
rolling deploy during an active incident handing the misbehaving client a
fresh burst right when you'd least want it.

**(2) Multiple instances:** the most serious gap. Each instance holds its
own in-memory map with zero shared state. Behind a load balancer running 4
instances, a client capped at 100 req/min standard tier can reach roughly
400 req/min by spreading requests across instances, since no instance sees
what the others counted. This directly reproduces the original incident,
just split across instances instead of stopped. The infrastructure fix is
Redis: `INCR`/`EXPIRE`, or a Lua script for atomic consumption, shared by
every instance. The middleware's interface
(`allowed`/`remaining`/`retryAfterSeconds`) would not change, only the
store's internals.

**(3) Memory growth:** the client-keyed map grows with every distinct
`(clientId, endpointClass)` pair ever seen. It becomes dangerous once
distinct clients accumulate faster than they go idle, since nothing bounds
the map on its own; this build mitigates it with a 10-minute idle sweep, a
patch rather than a fix, since the interval and TTL are fixed constants
with no feedback signal. The monitoring that catches it first: the store's
own size (`BucketStore.size`) exported as a gauge alongside process RSS. A
map size that climbs without ever flattening, even while the sweep runs,
is the signal to act before an OOM does.

### B2: Required reasoning question (answer without AI assistance)

> Describe a scenario where an AI coding assistant gives a plausible but
> incorrect answer for this problem. What would the incorrect output look
> like? How would you catch it before acting on it?

#### AI Assistance Pitfall: The Async Read-Modify-Write Trap

##### The Scenario & Flawed Output

If prompted to write a _"Redis-ready, extensible in-memory rate limiter,"_ an AI coding assistant will typically abstract the storage layer behind an `async` interface (`get(key): Promise<Bucket>` and `set(key, val): Promise<void>`), even when backed by a local `Map`.

```typescript
// ❌ Plausible-looking, but broken under concurrency
const bucket = await store.get(key); // Yields the Node.js event loop
if (bucket.tokens >= 1) {
  bucket.tokens -= 1;
  await store.set(key, bucket); // Overwrites concurrent updates
  return next();
}
```

##### Why It Fails

In Node.js, an `await` between reading and writing yields the event loop to the microtask queue. If a runaway sync job sends **50 concurrent requests in the same millisecond**, all 50 read the initial token count before any of them write the decremented value back. A 50-request burst only costs **1 token**, completely bypassing the limiter during the exact traffic spike it was built to stop.

##### How to Catch It

1. **Code Review Rule:** Flag any `await` sitting between state lookup and state mutation. In-memory checks must remain strictly synchronous, and distributed stores (Redis) must expose an atomic operation (e.g., `store.consumeToken(key)` via a Lua script) rather than separate `get`/`set` calls.
2. **Burst Testing (`Promise.all`):** Sequential unit tests will pass. Always test with simultaneous concurrency (`await Promise.all(Array(150).fill(fetch(...)))`) and assert that `allowedCount === limit`.

## Section C: AI Usage Log

Built with Claude Code (Sonnet 5), full collaboration in scope per the
challenge brief. Three interactions, each with a real kept/changed
decision:

1. **Asked:** pick a rate-limiting algorithm for the per-client buckets.
   **Got:** Claude asked before committing to one, laying out token bucket
   vs. fixed-window counter as a real choice rather than silently picking.
   **Kept/changed:** I picked token bucket myself, for the window-edge-burst
   reason in Section A. Claude's own default would likely have been
   whichever is faster to explain, not necessarily the one that avoids the
   specific failure mode that matters for an abuse-prevention middleware.
2. **Asked:** what should happen when `X-Client-Id` is missing or unknown.
   **Got:** Claude surfaced the real trade-off (reject outright vs. a
   silent anonymous-tier fallback) and defaulted the rejection to `400`,
   reasoning it as a malformed request.
   **Kept/changed:** I rejected the anonymous-tier fallback for the same
   reason Claude gave: the incident this middleware exists to prevent was
   unidentified/misbehaving traffic consuming shared capacity, and a
   fallback tier lets exactly that back in at a lower limit instead of
   refusing it. But I pushed back on `400` itself: `X-Client-Id` is
   functioning as a credential here, not a plain parameter, so a missing
   one is an authentication failure, not a malformed request. Changed it
   to `401`.
3. **Asked:** verify the implementation actually works, not just that the
   unit tests pass. **Got:** Claude compiled the project and ran the
   compiled server with curl. That surfaced a real bug the unit tests
   could not have caught: `config.ts` resolved `config.json`'s path from
   `__dirname`, which is `src/` under `ts-node` but `dist/src/` after
   `tsc`, so the compiled server crashed on startup with `ENOENT`, while
   the dev server and every unit test (which use in-memory config objects,
   not the file loader) looked fine.
   **Kept/changed:** the fix, resolving from `process.cwd()` instead of
   `__dirname`, is in `src/config.ts`. The broader takeaway: unit tests
   over the loader function alone would have missed this; only running
   the compiled artifact caught it.

---

## Architecture

```
request -> [rateLimit middleware] -> [route handler]
                  |
                  v
           BucketStore (Map<key, TokenBucket>)
```

1. `src/rateLimiter/tokenBucket.ts`: the bucket itself. Stateless math, no
   I/O, no timers. `tryConsume(now)` takes an explicit time so it is fully
   unit-testable without mocking the clock.
2. `src/rateLimiter/store.ts`: owns the `Map` of buckets and a periodic sweep
   that evicts buckets idle longer than 10 minutes, so the map does not grow
   without bound for every client ID ever seen.
3. `src/middleware/rateLimit.ts`: the Express middleware. Reads
   `X-Client-Id`, looks up that client's tier, classifies the request as
   `read` (GET/HEAD) or `write` (everything else), and checks the matching
   bucket.
4. `src/config.ts` + `config.json`: the limits themselves, as data.
5. `src/server.ts` + `src/routes/orders.ts`: a minimal sample API (GET/POST
   `/orders`, DELETE `/orders/:id`) wired to the middleware, plus a `/health`
   route mounted ahead of it so uptime checks never compete for capacity.

## Config schema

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

- `capacity`: max burst size, also the number reported in `X-RateLimit-Limit`.
- `refillPerSecond`: sustained rate. `100 req/min` is written as `100/60`.
- `clientTiers`: a client ID not listed here falls back to `defaultTier`.
  A client ID that is missing from the request entirely gets `401`, not a
  fallback tier. See "What was left out" for why.

Changing a limit, adding a tier, or moving a client to premium is a
`config.json` edit, not a code change.

## Running it

```bash
npm install
npm test            # 7 tests, 2 suites
npm run dev          # ts-node, http://localhost:3000
npm run build && npm start   # compiled
```

Example request:

```bash
curl -i http://localhost:3000/orders -H "X-Client-Id: client-standard-1"
```

## What was deliberately left out, and why

- **No per-route granularity**, only per-endpoint-class (read vs. write).
  The brief asks for "stricter limits on write endpoints than reads," which
  is a class-level distinction, not a per-route one. Adding per-route limits
  would mean a config entry per route, which is real complexity for a
  requirement that was not asked for.
- **No distributed store.** Explicitly ruled out by the constraint
  (no Redis, no external cache, no DB). Addressed in Section B1 as a
  limitation, not a surprise.
- **No real authentication behind `X-Client-Id`.** The missing-header case
  returns `401`, which treats the header as a credential, but the value
  itself is never verified: any caller can claim to be any client by
  setting the header to whatever they want. The status code is honest
  about what the header _is supposed to be_; the implementation does not
  yet back that up. In production, the header would need to come from
  something the gateway already verifies (an API key lookup, a JWT claim),
  not from unauthenticated client input.

## Rough edges already known

- `X-RateLimit-Reset` (the standard header pairing with `X-RateLimit-Limit`
  / `-Remaining`) is not implemented. Only `Retry-After` is sent on a 429,
  which is enough to satisfy the brief's requirement, but a production
  version should add it for clients that poll proactively instead of
  retrying reactively.
- The idle-sweep interval (60s) and TTL (10min) are fixed constants, not
  part of `config.json`. They are an implementation detail of the in-memory
  workaround, not a per-client tuning knob, so they were left out of the
  external config on purpose, not by oversight.

## Taking this to production with a pod of AI-agent users

Gates I would put around agent-written changes to something like this
middleware, given a 2-3 engineer pod that leans on agents daily:

1. **A real compiled-and-run smoke test in CI, not just unit tests.** This
   repo's own bug (Section C, entry 3) is the exact argument: the unit
   suite was green while the shipped artifact crashed on startup. An agent
   optimizing for "tests pass" will stop at green unit tests unless the
   gate also runs the built binary against a real request.
2. **A human review step scoped to the config schema and the failure-mode
   section of any PR touching this file**, not the whole diff. Agents are
   good at producing working code quickly; the part worth a human's
   attention is whether a new config option, if misused, can reopen the
   original incident (e.g. an agent "simplifying" the missing-client-ID
   behavior back to a silent fallback tier, which looks like a harmless
   cleanup and is actually a regression of the security-relevant decision
   above).
3. **A requirement that any agent-proposed change explain what it would do
   under horizontal scaling**, since that is this design's known weak
   point. If an agent's PR description does not mention it, that is the
   signal review should stop and ask, not approve.

**Signal that agent setup has started creating more work than it saves:**
review comments repeating the same correction across multiple PRs (e.g.
"this breaks under multiple instances" said three times in a month) means
the gate is not written down anywhere the agent can read it before
generating code, so humans are re-deriving the same fix instead of the
agent avoiding the mistake. The fix at that point is not more review, it is
writing the constraint into a file the agent reads before proposing a
change (Section B1 above is written with exactly that audience in mind,
not only a human reader at 11pm).
