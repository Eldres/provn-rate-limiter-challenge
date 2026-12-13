import express from 'express';
import { loadConfig } from './config';
import { createRateLimiter } from './middleware/rateLimit';
import { BucketStore } from './rateLimiter/store';
import { ordersRouter } from './routes/orders';

const app = express();
app.use(express.json());

// Mounted before the limiter so health checks (load balancers, uptime
// monitors) never compete with client traffic for rate-limit capacity.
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
