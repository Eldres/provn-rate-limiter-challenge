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
