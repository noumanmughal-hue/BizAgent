import { cartTotal } from './cart.js';

// What one promotion takes off this cart; 0 if its eligibility rules aren't met.
// With a minQuantity every listed product must reach it; without one, any of them counts.
function discountFor(promotion, products, items) {
  const { productIds, minQuantity, minOrderTotal } = promotion.eligibility;
  const quantityOf = (id) =>
    items.filter((item) => item.productId === id).reduce((sum, item) => sum + item.quantity, 0);

  const hasProducts = minQuantity
    ? productIds.every((id) => quantityOf(id) >= minQuantity)
    : productIds.some((id) => quantityOf(id) > 0);
  const subtotal = cartTotal(products, items);
  if (!hasProducts || (minOrderTotal && subtotal < minOrderTotal)) return 0;

  const { type, value } = promotion.discount;
  let amount = 0;
  if (type === 'fixed') amount = value;
  if (type === 'percentage') {
    const eligible = items.filter((item) => productIds.includes(item.productId));
    amount = (cartTotal(products, eligible) * value) / 100;
  }
  return Math.min(Math.round(amount * 100) / 100, subtotal);
}

// Active promotions this cart qualifies for, biggest saving first
export function eligiblePromotions(promotions, products, items) {
  return promotions
    .filter((promotion) => promotion.active === true)
    .map((promotion) => ({
      promotionId: promotion.id,
      name: promotion.name,
      rule: promotion.rule,
      amount: discountFor(promotion, products, items),
    }))
    .filter((promotion) => promotion.amount > 0)
    .sort((a, b) => b.amount - a.amount);
}

// Picks the promotion to apply. "code" is whatever the customer quoted, if anything.
// Returns { promotion } or { error } for the model. One promotion per order.
export function choosePromotion(promotions, products, items, code) {
  const eligible = eligiblePromotions(promotions, products, items);

  if (code === undefined || code === '') {
    return eligible.length
      ? { promotion: eligible[0] }
      : { error: 'No active promotion applies to this cart.' };
  }

  const wanted = String(code).trim().toLowerCase();
  const known = promotions.find(
    (promotion) =>
      promotion.active === true &&
      (promotion.id.toLowerCase() === wanted || promotion.name.toLowerCase() === wanted),
  );
  if (!known) return { error: 'That code or promotion is not recognised or not currently available. Nothing was applied.' };

  const promotion = eligible.find((entry) => entry.promotionId === known.id);
  return promotion
    ? { promotion }
    : { error: `The cart doesn't qualify for ${known.name}. ${known.rule} ${known.eligibility.conditions ?? ''}`.trim() };
}
