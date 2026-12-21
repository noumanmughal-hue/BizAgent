import { createHash } from 'node:crypto';
import { cartTotal } from './cart.js';
import { formatAddress, missingDeliveryDetails } from './delivery.js';
import { missingDetails } from './pickup.js';

const money = (amount, currency) =>
  new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(amount);

// Identifies everything the customer is agreeing to. Any change gives a different value,
// so a confirmation can only ever apply to the exact order that was shown.
export function orderFingerprint(order) {
  const { delivery = {}, customer } = order;
  const details = {
    items: order.items.map(({ productId, quantity, options }) => ({
      productId,
      quantity,
      options: Object.entries(options ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    })),
    orderType: order.orderType,
    name: customer.name,
    phone: customer.phone,
    pickupTime: order.pickupTime,
    pickupTimeSkipped: order.pickupTimeSkipped,
    address: formatAddress(delivery),
    instructions: delivery.instructions ?? null,
    noInstructions: Boolean(delivery.noInstructions),
    discount: order.discount ? [order.discount.promotionId, order.discount.amount] : null,
  };
  return createHash('sha256').update(JSON.stringify(details)).digest('hex');
}

// What still has to happen before the order can be shown for confirmation
export function reviewProblems(order, pickupTimeProblem) {
  if (!order.items.length) return ['The cart is empty.'];
  if (!order.orderType) return ['Ask whether the order is for pickup or delivery.'];

  if (order.orderType === 'delivery') {
    const missing = missingDeliveryDetails(order);
    if (missing.length) return [`Delivery details missing: ${missing.join(', ')}.`];
    if (!order.delivery.addressConfirmed) return ['The delivery address has not been confirmed yet.'];
    return [];
  }

  const missing = missingDetails(order, pickupTimeProblem).filter((entry) => !entry.endsWith('(optional)'));
  if (missing.length) return [`Missing: ${missing.join(', ')}.`];
  if (pickupTimeProblem) return [`The pickup time no longer works: ${pickupTimeProblem}`];
  if (!order.pickupTime && !order.pickupTimeSkipped) return ['Ask for a pickup time, or whether they would rather not give one.'];
  return [];
}

// Built from saved data only, so the customer sees exactly what would be placed
export function buildSummary(order, { products, currency }) {
  const lines = order.items.map((item, index) => {
    const product = products.find((entry) => entry.id === item.productId);
    const options = Object.entries(item.options ?? {}).map(([name, value]) => `${name}: ${value}`).join(', ');
    const price = money((product?.price ?? 0) * item.quantity, currency);
    return `${index + 1}. ${product?.name ?? item.productId} × ${item.quantity}${options ? ` (${options})` : ''} — ${price}`;
  });

  const subtotal = cartTotal(products, order.items);
  const discount = order.discount?.amount ?? 0;
  const details =
    order.orderType === 'delivery'
      ? [
          `Delivery to: ${formatAddress(order.delivery)}`,
          `Name: ${order.customer.name}, phone: ${order.customer.phone}`,
          order.delivery.instructions ? `Instructions: ${order.delivery.instructions}` : 'Instructions: none',
        ]
      : [
          'Pickup at the shop',
          `Name: ${order.customer.name}`,
          `Pickup time: ${order.pickupTime ? order.pickupTime.replace('T', ' ') : 'no time given'}`,
        ];

  return [
    'Order summary',
    ...lines,
    ...(discount ? [`Discount (${order.discount.promotionId}): −${money(discount, currency)}`] : []),
    `Total: ${money(subtotal - discount, currency)}`,
    ...details,
  ].join('\n');
}
