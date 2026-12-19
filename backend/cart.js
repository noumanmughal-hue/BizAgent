const MAX_QUANTITY = 1000;

// Checks a requested item against the catalog. Returns { item } to store, or { error } for the model.
export function validateCartItem(products, input) {
  const { productId, quantity, options } = input ?? {};
  const product = products.find((entry) => entry.id === productId);

  if (!product) return { error: `There is no product "${productId}". Use an id from getCatalog.` };
  if (product.availability === 'Out of stock') return { error: `${product.name} is out of stock.` };
  if (!Number.isInteger(quantity) || quantity < product.minimumOrder || quantity > MAX_QUANTITY) {
    return {
      error: `Quantity for ${product.name} must be a whole number from ${product.minimumOrder} to ${MAX_QUANTITY}. Ask the customer.`,
    };
  }
  if (!Array.isArray(options)) return { error: '"options" must be an array.' };

  const chosen = {};
  for (const { name, value } of options) {
    if (!Object.hasOwn(product.options, name)) return { error: `${product.name} has no option "${name}".` };
    if (Object.hasOwn(chosen, name)) return { error: `Option "${name}" was given twice.` };

    const match = product.options[name].find((choice) => choice.toLowerCase() === String(value).toLowerCase());
    if (!match) {
      return { error: `"${value}" is not a ${name} for ${product.name}. Choices: ${product.options[name].join(', ')}.` };
    }
    chosen[name] = match;
  }

  const missing = Object.entries(product.options)
    .filter(([name]) => !Object.hasOwn(chosen, name))
    .map(([name, choices]) => `${name} (${choices.join(', ')})`);
  if (missing.length) {
    return { error: `Not added. Ask the customer to choose: ${missing.join('; ')}. Do not choose for them.` };
  }

  return { item: { productId: product.id, quantity, options: chosen } };
}

// Total before discounts, always priced from the catalog
export function cartTotal(products, items) {
  return items.reduce((sum, item) => {
    const product = products.find((entry) => entry.id === item.productId);
    return sum + (product?.price ?? 0) * item.quantity;
  }, 0);
}

const sameText = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
const toPairs = (options) => Object.entries(options).map(([name, value]) => ({ name, value }));

// Returns { index } of the one cart line described, or { error } listing the cart
function findCartLine(items, { productId, currentOptions = [], line }) {
  const lines = items.map((item, index) => ({ line: index + 1, ...item }));
  const matches = lines.filter(
    (entry) =>
      entry.productId === productId &&
      (line === undefined || entry.line === line) &&
      currentOptions.every(({ name, value }) => sameText(entry.options[name], value)),
  );
  if (matches.length === 1) return { index: matches[0].line - 1 };

  const problem = matches.length ? 'More than one cart line matches' : 'No cart line matches';
  return { error: `${problem}. Ask which one they mean if unclear. Cart: ${JSON.stringify(lines)}` };
}

// Finds one cart line and validates it with the changes applied.
// Returns { index, item } to store, or { error } for the model.
export function validateItemChange(products, items, input) {
  const { productId, currentOptions = [], line, quantity, options = [] } = input ?? {};
  if (!Array.isArray(currentOptions) || !Array.isArray(options)) return { error: 'Options must be arrays.' };
  if (quantity === undefined && !options.length) return { error: 'Nothing to change. Ask the customer what to change.' };

  const found = findCartLine(items, { productId, currentOptions, line });
  if (found.error) return found;

  const { index } = found;
  const changed = Object.fromEntries(options.map(({ name, value }) => [name, value]));
  if (Object.keys(changed).length !== options.length) return { error: 'An option was given twice.' };

  const { item, error } = validateCartItem(products, {
    productId,
    quantity: quantity ?? items[index].quantity,
    options: toPairs({ ...items[index].options, ...changed }),
  });
  return error ? { error: error.replace('Not added.', 'Not changed.') } : { index, item };
}

// Returns { index, item } where item is what is left of the line (null if nothing), or { error }
export function validateItemRemoval(products, items, input) {
  const { removeQuantity } = input ?? {};
  if (!Array.isArray(input?.currentOptions ?? [])) return { error: 'Options must be arrays.' };

  const found = findCartLine(items, input ?? {});
  if (found.error) return found;

  const { index } = found;
  const current = items[index];
  if (removeQuantity === undefined) return { index, item: null };
  if (!Number.isInteger(removeQuantity) || removeQuantity < 1 || removeQuantity > current.quantity) {
    return { error: `Nothing removed. The quantity to remove must be from 1 to ${current.quantity}.` };
  }

  const left = current.quantity - removeQuantity;
  if (left === 0) return { index, item: null };

  const minimum = products.find((entry) => entry.id === current.productId)?.minimumOrder ?? 1;
  if (left < minimum) {
    return { error: `Nothing removed. That would leave ${left}, below the minimum order of ${minimum}. Ask whether to remove the whole line.` };
  }
  return { index, item: { ...current, quantity: left } };
}

// Itemised cart for showing the customer; deliberately carries no prices or totals
export function summarizeCart(products, items) {
  return items.map((item, index) => {
    const product = products.find((entry) => entry.id === item.productId);
    return {
      line: index + 1,
      name: product?.name ?? item.productId,
      quantity: item.quantity,
      unit: product?.priceUnit,
      options: item.options,
    };
  });
}
