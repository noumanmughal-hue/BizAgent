import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';

// Local development storage only; see the README before using anything like this in production
export function saveOrder(file, order, products, now = new Date()) {
  // Never write a draft or an order the customer has not confirmed
  if (!order.confirmed || order.status !== 'confirmed') throw new Error('Refusing to save an unconfirmed order');

  const orders = JSON.parse(readFileSync(file, 'utf8'));
  if (!Array.isArray(orders)) throw new Error('orders.json must hold an array');

  const saved = {
    orderId: `BZ-${now.toISOString().slice(0, 10).replaceAll('-', '')}-${randomBytes(4).toString('hex').toUpperCase()}`,
    createdAt: now.toISOString(),
    status: 'NEW',
    orderType: order.orderType,
    customer: {
      name: order.customer.name,
      ...(order.orderType === 'delivery' && { phone: order.customer.phone }),
    },
    items: order.items.map(({ productId, quantity, options }) => {
      const product = products.find((entry) => entry.id === productId);
      return { productId, name: product?.name, quantity, unitPrice: product?.price, options };
    }),
    discount: order.discount,
    total: order.total,
    ...(order.orderType === 'pickup'
      ? { pickupTime: order.pickupTime }
      : { delivery: { ...order.delivery, addressConfirmed: true } }),
  };

  // Write a temporary file first so a crash can't leave orders.json half-written
  const temp = `${file}.tmp`;
  writeFileSync(temp, `${JSON.stringify([...orders, saved], null, 2)}\n`);
  renameSync(temp, file);
  return saved.orderId;
}
