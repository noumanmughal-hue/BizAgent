/*
 * Order storage in a local JSON file (data/orders.json).
 *
 * For development and demo purposes only. Vercel's serverless functions do not
 * guarantee persistent file writes in production, so orders saved this way can
 * fail to save or be lost. Use a database or other durable store for real orders.
 *
 * If the file's folder is read-only, orders go to the system temp folder instead.
 * That copy is temporary and is not shared between serverless instances.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const FALLBACK_FILE = path.join(tmpdir(), 'bizagent-orders.json');
const READ_ONLY_ERRORS = new Set(['EROFS', 'EACCES']);
// Set after the first refused write, so later reads see the temp copy
let useFallback = false;

function readOrders(file) {
  const orders = JSON.parse(readFileSync(useFallback ? FALLBACK_FILE : file, 'utf8'));
  if (!Array.isArray(orders)) throw new Error('orders.json must hold an array');
  return orders;
}

// Writes a temporary file first so a crash can't leave the orders half-written
function replaceFile(file, text) {
  writeFileSync(`${file}.tmp`, text);
  renameSync(`${file}.tmp`, file);
}

function writeOrders(file, orders) {
  const text = `${JSON.stringify(orders, null, 2)}\n`;
  if (!useFallback) {
    try {
      replaceFile(file, text);
      return;
    } catch (error) {
      if (!READ_ONLY_ERRORS.has(error.code)) throw error;
      console.warn('Orders file is read-only; using the temp folder. Orders will not persist.');
    }
  }
  replaceFile(FALLBACK_FILE, text);
  useFallback = true;
}

// Local development storage only; see the README before using anything like this in production
export function saveOrder(file, order, products, now = new Date()) {
  // Never write a draft or an order the customer has not confirmed
  if (!order.confirmed || order.status !== 'confirmed') throw new Error('Refusing to save an unconfirmed order');

  const orders = readOrders(file);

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

  writeOrders(file, [...orders, saved]);
  return saved.orderId;
}

export const ORDER_STATUSES = ['NEW', 'PREPARING', 'READY', 'COMPLETED'];

export function listOrders(file) {
  // Newest first
  return readOrders(file).toReversed();
}

// Orders only move forward, one step at a time
export function updateOrderStatus(file, orderId, status) {
  const orders = readOrders(file);
  const order = orders.find((entry) => entry.orderId === orderId);
  if (!order) return { error: 'Order not found.', code: 404 };

  const next = ORDER_STATUSES[ORDER_STATUSES.indexOf(order.status) + 1];
  if (status !== next) {
    return { error: `An order that is ${order.status} can only move to ${next ?? 'nothing further'}.`, code: 409 };
  }

  order.status = status;
  order.updatedAt = new Date().toISOString();
  writeOrders(file, orders);
  return { order };
}
