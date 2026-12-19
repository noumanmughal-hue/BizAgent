const MAX_SUGGESTIONS = 2;

// Picks products that go with the cart, newest line first. Only real, orderable catalog
// products are returned, never ones already in the cart or in "exclude".
export function recommendProducts(products, pairings, items, exclude = []) {
  const skip = new Set([...exclude, ...items.map((item) => item.productId)]);
  const ids = [...items].reverse().flatMap((item) => pairings[item.productId] ?? []);

  return [...new Set(ids)]
    .filter((id) => !skip.has(id))
    .map((id) => products.find((product) => product.id === id))
    .filter((product) => product && product.availability !== 'Out of stock')
    .slice(0, MAX_SUGGESTIONS)
    .map(({ id, name, price, priceUnit, minimumOrder }) => ({ productId: id, name, price, priceUnit, minimumOrder }));
}
