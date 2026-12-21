import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import dotenv from 'dotenv';
import express from 'express';
import {
  cartTotal,
  summarizeCart,
  validateCartItem,
  validateItemChange,
  validateItemRemoval,
} from './cart.js';
import { buildSummary, orderFingerprint, reviewProblems } from './confirmation.js';
import { orderSession } from './order-session.js';
import { ORDER_STATUSES, listOrders, saveOrder, updateOrderStatus } from './orders.js';
import {
  formatAddress,
  isExplicitYes,
  missingDeliveryDetails,
  needsAddressConfirmation,
  repeatsAddress,
  updateDelivery,
} from './delivery.js';
import { cleanName, dayName, missingDetails, pickupProblem, shopNow } from './pickup.js';
import { choosePromotion, eligiblePromotions } from './promotions.js';
import { recommendProducts } from './recommend.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Load .env from the project root, whatever directory the server is started from
dotenv.config({ path: path.join(rootDir, '.env'), quiet: true });

const PORT = Number(process.env.PORT) || 3000;
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-opus-5-5';
// e.g. "America/New_York"; set it where the server's clock isn't the shop's (Vercel runs on UTC)
const SHOP_TIMEZONE = process.env.SHOP_TIMEZONE;
const MAX_TOKENS = 4096;
const MAX_MESSAGE_LENGTH = 2000;
const MAX_HISTORY_MESSAGES = 20;
const MAX_HISTORY_CONTENT_LENGTH = 4000;
const RATE_LIMIT = 20;
const RATE_WINDOW_MS = 60_000;
const MAX_TOOL_ROUNDS = 5;

// Claude calls are off until USE_CLAUDE=true; until then /api/chat returns a placeholder
const USE_CLAUDE = process.env.USE_CLAUDE === 'true';
const PLACEHOLDER_REPLY = 'Hi! I’m BizAgent. My AI brain isn’t connected yet.';

// Models that accept the server-side refusal fallback ("fallbacks: 'default'")
const MODELS_WITH_FALLBACKS = new Set([
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-sonnet-5-5',
  'claude-fable-5-1',
  'claude-fable-5-2',
]);

const FALLBACK_REPLY = 'Sorry, I’m having trouble answering right now. Please try again in a moment, or call us on (555) 012-3456.';
const REFUSAL_REPLY = 'Sorry, I can’t help with that. I’m happy to answer questions about our products, orders and opening hours.';

// The API key is read from ANTHROPIC_API_KEY; it never leaves the server
const anthropic = new Anthropic({ timeout: 30_000, maxRetries: 2 });

function readProjectFile(...segments) {
  return readFileSync(path.join(rootDir, ...segments), 'utf8').trim();
}

// Only active promotions reach the model, so it can never apply an inactive one
function readActivePromotions() {
  const { currency, promotions } = JSON.parse(readProjectFile('data', 'promotions.json'));
  return JSON.stringify({ currency, promotions: promotions.filter((promo) => promo.active === true) }, null, 2);
}

// Fill the prompt template with the real business data once, at startup
const SYSTEM_PROMPT = readProjectFile('prompts', 'system-prompt.md')
  .replace('{{HOURS}}', () => readProjectFile('data', 'hours.json'))
  .replace('{{PROMOTIONS}}', readActivePromotions);

const TOOLS = [
  {
    name: 'getCatalog',
    description:
      'Returns the products BizAgent currently offers, with prices, options, minimum order quantities, specifications and availability. Call it before answering anything about products, prices or orders.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
    strict: true,
  },
  {
    name: 'addItemToCart',
    description:
      'Adds one product to the customer’s cart. Call it only when the customer asks to add or order something, once per product and option combination. Use only options and quantities the customer stated; never pick one for them. If any are missing, the result says what to ask.',
    input_schema: {
      type: 'object',
      properties: {
        productId: { type: 'string', description: 'Product id from getCatalog, such as BZ-001' },
        quantity: { type: 'integer', description: 'Number of units, in the product’s priceUnit' },
        options: {
          type: 'array',
          description: 'One entry per option the customer chose. Empty if the product has no options.',
          items: {
            type: 'object',
            properties: { name: { type: 'string' }, value: { type: 'string' } },
            required: ['name', 'value'],
            additionalProperties: false,
          },
        },
      },
      required: ['productId', 'quantity', 'options'],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: 'modifyItem',
    description:
      'Changes the quantity or options (size, colour and so on) of an item already in the cart. Use only new values the customer stated. It cannot remove items or swap one product for another.',
    input_schema: {
      type: 'object',
      properties: {
        productId: { type: 'string', description: 'Product id of the cart item, from getCatalog' },
        currentOptions: {
          type: 'array',
          description: 'Options the item has now, to tell apart lines of the same product. May be empty.',
          items: {
            type: 'object',
            properties: { name: { type: 'string' }, value: { type: 'string' } },
            required: ['name', 'value'],
            additionalProperties: false,
          },
        },
        line: { type: 'integer', description: 'Cart line number, only if an earlier result listed several matches' },
        quantity: { type: 'integer', description: 'New total quantity. Leave out to keep it.' },
        options: {
          type: 'array',
          description: 'Only the options to change. Empty if only the quantity changes.',
          items: {
            type: 'object',
            properties: { name: { type: 'string' }, value: { type: 'string' } },
            required: ['name', 'value'],
            additionalProperties: false,
          },
        },
      },
      required: ['productId', 'currentOptions', 'options'],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: 'removeItem',
    description:
      'Removes an item from the cart, or reduces its quantity. Call it only when the customer asks to remove something or take some away.',
    input_schema: {
      type: 'object',
      properties: {
        productId: { type: 'string', description: 'Product id of the cart item, from getCatalog' },
        currentOptions: {
          type: 'array',
          description: 'Options the item has now, to tell apart lines of the same product. May be empty.',
          items: {
            type: 'object',
            properties: { name: { type: 'string' }, value: { type: 'string' } },
            required: ['name', 'value'],
            additionalProperties: false,
          },
        },
        line: { type: 'integer', description: 'Cart line number, only if an earlier result listed several matches' },
        removeQuantity: {
          type: 'integer',
          description: 'How many to take away. Leave out to remove the whole line.',
        },
      },
      required: ['productId', 'currentOptions'],
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: 'viewCart',
    description:
      'Returns the current cart: each line’s product name, quantity, unit and chosen options. Call it when the customer asks what is in their cart or order. It gives no prices or totals.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
    strict: true,
  },
  {
    name: 'applyPromotion',
    description:
      'Applies one active promotion to the cart if the cart qualifies. Call it when the customer asks for a discount, accepts one you mentioned, or quotes any code or promotion name. It is the only way to apply a discount.',
    input_schema: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description: 'The code or promotion name exactly as the customer gave it. Leave out to apply the best eligible one.',
        },
      },
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: 'setPickupDetails',
    description:
      'Selects pickup for the order and saves the customer’s name and optional pickup time. Call it when the customer wants to collect or check out, with no arguments to see what is missing, and again whenever they give a detail. Pass only what the customer said.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The customer’s name, as they gave it' },
        pickupTime: { type: 'string', description: 'Shop local time as YYYY-MM-DDTHH:MM, only if they gave a day and time' },
        noPickupTime: { type: 'boolean', description: 'True if the customer doesn’t want to give a pickup time' },
      },
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: 'setDeliveryDetails',
    description:
      'Selects delivery for the order and saves delivery details. Call it when the customer wants delivery, with no arguments to see what is missing, and again whenever they give details. Pass only values the customer typed, in their exact words. Never guess, complete or correct a value.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Customer’s name' },
        phone: { type: 'string', description: 'Phone number' },
        street: { type: 'string', description: 'Building number and street' },
        city: { type: 'string', description: 'City or town' },
        postalCode: { type: 'string', description: 'Postal or ZIP code' },
        unit: { type: 'string', description: 'Apartment or unit, without extra words the customer didn’t type' },
        instructions: { type: 'string', description: 'Delivery instructions, copied from the customer' },
        noUnit: { type: 'boolean', description: 'True only if the customer said there is no apartment or unit' },
        noInstructions: { type: 'boolean', description: 'True only if the customer said they have no instructions' },
      },
      additionalProperties: false,
    },
    strict: true,
  },
  {
    name: 'confirmDeliveryAddress',
    description:
      'Records that the customer confirmed the delivery address. Call it only when their latest message is a clear yes to the full address you just repeated. If they correct anything, call setDeliveryDetails instead.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
    strict: true,
  },
  {
    name: 'reviewOrder',
    description:
      'Prepares the final order summary. Call it once every detail is collected (and the delivery address confirmed), and again after any change. The server adds the summary to your reply itself, so just ask the customer to check it and reply yes to place the order. Never write your own summary or totals.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
    strict: true,
  },
  {
    name: 'confirmOrder',
    description:
      'Places the order. Call it only when the customer’s latest message is a clear yes to the order summary shown in your previous reply. The server rejects anything else. Never call it in the same reply as reviewOrder.',
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
    strict: true,
  },
];

function readCatalog() {
  return JSON.parse(readProjectFile('data', 'catalog.json'));
}

// Every availability except "Out of stock" can still be ordered
function getCatalog() {
  const { products, ...catalog } = readCatalog();
  return { ...catalog, products: products.filter((product) => product.availability !== 'Out of stock') };
}

// New items are collected in "added" and saved to the order only once Claude has replied
function addItemToCart(input, order, added) {
  const { products } = readCatalog();
  const { item, error } = validateCartItem(products, input);
  if (error) return { error };

  added.push(item);
  const cart = [...order.items, ...added];
  return { added: item, cart, totalBeforeDiscounts: cartTotal(products, cart) };
}

// Replaces one line in the pending cart; like new items, it is saved once Claude has replied
function modifyItem(input, order, added) {
  const { products } = readCatalog();
  const { index, item, error } = validateItemChange(products, [...order.items, ...added], input);
  if (error) return { error };

  if (index < order.items.length) order.items[index] = item;
  else added[index - order.items.length] = item;

  const cart = [...order.items, ...added];
  return { updated: item, cart, totalBeforeDiscounts: cartTotal(products, cart) };
}

// Removes or reduces one line in the pending cart
function removeItem(input, order, added) {
  const { products } = readCatalog();
  const { index, item, error } = validateItemRemoval(products, [...order.items, ...added], input);
  if (error) return { error };

  const [list, at] = index < order.items.length ? [order.items, index] : [added, index - order.items.length];
  const [previous] = list.splice(at, 1, ...(item ? [item] : []));

  const cart = [...order.items, ...added];
  const outcome = item ? { reduced: item } : { removed: previous };
  return { ...outcome, cart, totalBeforeDiscounts: cartTotal(products, cart) };
}

// Includes changes made earlier in the same reply
function viewCart(order, added) {
  return { items: summarizeCart(readCatalog().products, [...order.items, ...added]) };
}

function readPromotions() {
  return JSON.parse(readProjectFile('data', 'promotions.json')).promotions;
}

function applyPromotion(input, order, added) {
  const { products } = readCatalog();
  const cart = [...order.items, ...added];
  const { promotion, error } = choosePromotion(readPromotions(), products, cart, input?.code);
  if (error) return { error };

  order.discount = { promotionId: promotion.promotionId, amount: promotion.amount };
  const subtotal = cartTotal(products, cart);
  return { applied: promotion, totalBeforeDiscounts: subtotal, totalAfterDiscount: subtotal - promotion.amount };
}

// The reason a pickup time doesn't work for this cart, or null
function checkPickupTime(time, items) {
  return pickupProblem({
    time,
    now: shopNow(SHOP_TIMEZONE),
    openingHours: JSON.parse(readProjectFile('data', 'hours.json')).openingHours,
    products: readCatalog().products,
    items,
  });
}

function setPickupDetails(input, order, added) {
  const cart = [...order.items, ...added];
  if (!cart.length) return { error: 'The cart is empty. Add an item before arranging pickup.' };

  const errors = [];
  order.orderType = 'pickup';

  if (input?.name !== undefined) {
    const name = cleanName(input.name);
    if (name) order.customer = { ...order.customer, name };
    else errors.push('That name is empty or too long.');
  }
  if (input?.pickupTime !== undefined) {
    const problem = checkPickupTime(input.pickupTime, cart);
    if (problem) errors.push(problem);
    else order.pickupTime = input.pickupTime;
  } else if (input?.noPickupTime) {
    order.pickupTime = null;
    order.pickupTimeSkipped = true;
  }

  const stale = order.pickupTime && checkPickupTime(order.pickupTime, cart);
  if (stale) order.pickupTime = null;

  return {
    orderType: order.orderType,
    name: order.customer.name,
    pickupTime: order.pickupTime,
    missing: missingDetails(order, stale),
    ...((errors.length || stale) && { error: [...errors, stale].filter(Boolean).join(' ') }),
  };
}

function setDeliveryDetails(input, order, added) {
  if (!order.items.length && !added.length) {
    return { error: 'The cart is empty. Add an item before arranging delivery.' };
  }

  const { customer, delivery, errors } = updateDelivery(order, input ?? {}, order.customerMessages);
  Object.assign(order, { orderType: 'delivery', customer, delivery });

  return {
    orderType: order.orderType,
    name: customer.name,
    phone: customer.phone,
    ...delivery,
    missing: missingDeliveryDetails(order),
    ...(needsAddressConfirmation(order) && { addressToConfirm: formatAddress(delivery) }),
    ...(errors.length && { error: errors.join(' ') }),
  };
}

// The server checks both halves: the address was read back, and the reply was a clear yes
function confirmDeliveryAddress(order) {
  if (order.orderType !== 'delivery' || missingDeliveryDetails(order).length) {
    return { error: 'Delivery details are incomplete. Use setDeliveryDetails first.' };
  }
  if (order.delivery.addressConfirmed) return { addressConfirmed: true, address: formatAddress(order.delivery) };
  if (!repeatsAddress(order.previousReply, order.delivery) || !isExplicitYes(order.customerMessages.at(-1))) {
    return {
      error: 'Not confirmed. Repeat the full address and ask the customer to reply yes or give a correction.',
      addressToConfirm: formatAddress(order.delivery),
    };
  }
  order.delivery = { ...order.delivery, addressConfirmed: true };
  return { addressConfirmed: true, address: formatAddress(order.delivery) };
}

// The order as it would be placed: saved lines plus any added earlier in this reply
const withAdded = (order, added) => ({ ...order, items: [...order.items, ...added] });

function pickupTimeProblem(order) {
  return order.orderType === 'pickup' && order.pickupTime ? checkPickupTime(order.pickupTime, order.items) : null;
}

// Marks the order as shown. The server appends the summary to the reply, and only
// a clear yes in the very next message can confirm exactly this order.
function reviewOrder(draft, added) {
  const order = withAdded(draft, added);
  const problems = reviewProblems(order, pickupTimeProblem(order));
  if (problems.length) return { error: `Not ready for review. ${problems.join(' ')}` };

  draft.summaryShown = orderFingerprint(order);
  return { summaryReady: true, note: 'The server will show the summary. Ask the customer to check it and reply yes to place the order.' };
}

// Three checks, all made by the server: the order is unchanged since the summary was shown
// in the previous reply, and the customer's latest message is a clear yes
function confirmOrder(draft, added) {
  const order = withAdded(draft, added);
  if (order.confirmed) return { confirmed: true, alreadyPlaced: true };

  const problems = reviewProblems(order, pickupTimeProblem(order));
  if (problems.length) return { error: `Not ready. ${problems.join(' ')}` };

  if (!order.awaiting || order.awaiting !== orderFingerprint(order)) {
    return { error: 'Not confirmed. The customer has not been shown this exact order. Call reviewOrder and ask them to check it.' };
  }
  if (!isExplicitYes(order.customerMessages.at(-1))) {
    return { error: 'Not confirmed. The customer did not clearly say yes. Do not place the order. Ask them to reply yes or tell you what to change.' };
  }

  draft.confirmed = true;
  draft.confirmedFingerprint = orderFingerprint(order);
  return { confirmed: true };
}

// Sent with each request so only missing details get asked for. Holds no customer-typed text.
function orderStatus(order) {
  const confirmation = order.confirmed
    ? ' The customer has confirmed this order.'
    : order.awaiting
      ? ' The order summary was just shown and the customer was asked to reply yes.'
      : '';
  return basicStatus(order) + confirmation;
}

function basicStatus(order) {
  const now = shopNow(SHOP_TIMEZONE);
  if (order.orderType === 'delivery') {
    const missing = missingDeliveryDetails(order);
    return [
      `Shop time now: ${dayName(now)} ${now.replace('T', ' ')}.`,
      `Order so far: ${order.items.length} cart lines; delivery selected.`,
      `Delivery details still missing: ${missing.join(', ') || 'none'}. Everything else is saved.`,
      `Address confirmed by the customer: ${order.delivery.addressConfirmed ? 'yes' : 'no'}.`,
    ].join(' ');
  }
  const stale = order.pickupTime && checkPickupTime(order.pickupTime, order.items);
  let time = 'not given';
  if (stale) time = 'no longer valid, ask again';
  else if (order.pickupTime) time = order.pickupTime;
  else if (order.pickupTimeSkipped) time = 'customer chose not to give one';

  return [
    `Shop time now: ${dayName(now)} ${now.replace('T', ' ')}.`,
    `Order so far: ${order.items.length} cart lines; pickup selected: ${order.orderType === 'pickup' ? 'yes' : 'no'};`,
    `customer name: ${order.customer.name ? 'saved' : 'missing'}; pickup time: ${time}.`,
  ].join(' ');
}

function runTool({ id, name, input }, order, added) {
  const result = { type: 'tool_result', tool_use_id: id };
  console.log(`Tool call: ${name}`);
  if (order.orderId && !['getCatalog', 'viewCart', 'confirmOrder'].includes(name)) {
    const error = 'This order has already been placed and can’t be changed here. Suggest calling the shop on (555) 012-3456.';
    return { ...result, content: JSON.stringify({ error }), is_error: true };
  }

  try {
    let output;
    if (name === 'getCatalog') output = getCatalog();
    else if (name === 'addItemToCart') output = addItemToCart(input, order, added);
    else if (name === 'modifyItem') output = modifyItem(input, order, added);
    else if (name === 'removeItem') output = removeItem(input, order, added);
    else if (name === 'viewCart') output = viewCart(order, added);
    else if (name === 'applyPromotion') output = applyPromotion(input, order, added);
    else if (name === 'setPickupDetails') output = setPickupDetails(input, order, added);
    else if (name === 'setDeliveryDetails') output = setDeliveryDetails(input, order, added);
    else if (name === 'confirmDeliveryAddress') output = confirmDeliveryAddress(order);
    else if (name === 'reviewOrder') output = reviewOrder(order, added);
    else if (name === 'confirmOrder') output = confirmOrder(order, added);
    else output = { error: `Unknown tool: ${name}` };

    return { ...result, content: JSON.stringify(output), ...(output.error && { is_error: true }) };
  } catch (error) {
    console.error(`${name} failed:`, error.message);
    return { ...result, content: 'The tool failed. Nothing was changed.', is_error: true };
  }
}

// Attaches suggestions to the last successful add, at most once per reply.
// Returns the suggested ids so they are never offered to this customer again.
function addSuggestions(calls, results, order, added) {
  const at = calls.findLastIndex((call, i) => call.name === 'addItemToCart' && !results[i].is_error);
  if (at === -1) return [];

  try {
    const pairings = JSON.parse(readProjectFile('data', 'recommendations.json'));
    const cart = [...order.items, ...added];
    const suggestions = recommendProducts(readCatalog().products, pairings, cart, order.offered);
    if (suggestions.length) {
      results[at].content = JSON.stringify({ ...JSON.parse(results[at].content), suggestions });
    }
    return suggestions.map((suggestion) => suggestion.productId);
  } catch (error) {
    // A broken pairing file must not stop the order
    console.error('Recommendations failed:', error.message);
    return [];
  }
}

const CART_CHANGES = new Set(['addItemToCart', 'modifyItem', 'removeItem']);

// Re-checks the applied discount after a cart change, and reports newly eligible promotions.
// Returns the recommended ids so they are only recommended once.
function reviewPromotions(calls, results, order, added, offered) {
  const at = calls.findLastIndex((call, i) => CART_CHANGES.has(call.name) && !results[i].is_error);
  if (at === -1) return [];

  const { products } = readCatalog();
  const eligible = eligiblePromotions(readPromotions(), products, [...order.items, ...added]);
  const note = {};

  if (order.discount) {
    const current = eligible.find((promo) => promo.promotionId === order.discount.promotionId);
    if (current) {
      order.discount = { promotionId: current.promotionId, amount: current.amount };
      note.appliedPromotion = current;
    } else {
      note.removedPromotion = 'The cart no longer qualifies, so the discount was taken off. Tell the customer.';
      order.discount = null;
    }
  }

  const skip = new Set([...order.offered, ...offered, order.discount?.promotionId]);
  const fresh = eligible.filter((promo) => !skip.has(promo.promotionId));
  if (fresh.length) note.eligiblePromotions = fresh;

  if (Object.keys(note).length) {
    results[at].content = JSON.stringify({ ...JSON.parse(results[at].content), ...note });
  }
  return fresh.map((promo) => promo.promotionId);
}

// Returns the recent history as API messages, or null if it is malformed
function toApiHistory(history) {
  const isValid = history.every(
    (item) =>
      (item?.role === 'user' || item?.role === 'assistant') &&
      typeof item.content === 'string' &&
      item.content.trim() &&
      item.content.length <= MAX_HISTORY_CONTENT_LENGTH,
  );
  if (!isValid) return null;

  const recent = history
    .slice(-MAX_HISTORY_MESSAGES)
    .map(({ role, content }) => ({ role, content }));

  // The conversation sent to Claude must start with a user message
  while (recent.length && recent[0].role !== 'user') recent.shift();
  return recent;
}

function createMessage(messages, status) {
  return anthropic.beta.messages.create({
    model: CLAUDE_MODEL,
    max_tokens: MAX_TOKENS,
    output_config: { effort: 'low' },
    system: [
      { type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } },
      // After the cache breakpoint because it changes between requests
      { type: 'text', text: status },
    ],
    tools: TOOLS,
    messages,
    ...(MODELS_WITH_FALLBACKS.has(CLAUDE_MODEL) && {
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    }),
  });
}

async function askClaude(history, order) {
  const messages = [...history];
  const added = [];
  // Tools edit this copy, so a failed request leaves the saved cart untouched
  const saved = [...order.items];
  // customerMessages lets delivery details be checked against what was actually typed
  const customerMessages = history.filter((entry) => entry.role === 'user').map((entry) => entry.content);
  const previousReply = history.findLast((entry) => entry.role === 'assistant')?.content ?? '';
  const draft = { ...order, items: [...saved], customerMessages, previousReply, summaryShown: null };
  let deliveryTouched = false;
  const offered = [];
  const status = orderStatus(order);
  let response = await createMessage(messages, status);

  // Run the requested tools and send the results back until Claude answers
  for (let round = 0; response.stop_reason === 'tool_use' && round < MAX_TOOL_ROUNDS; round += 1) {
    const calls = response.content.filter((block) => block.type === 'tool_use');
    const results = calls.map((block) => runTool(block, draft, added));
    deliveryTouched ||= calls.some((call) => call.name === 'setDeliveryDetails' || call.name === 'confirmDeliveryAddress');
    if (!offered.length) offered.push(...addSuggestions(calls, results, draft, added));
    offered.push(...reviewPromotions(calls, results, draft, added, offered));
    messages.push({ role: 'assistant', content: response.content }, { role: 'user', content: results });
    response = await createMessage(messages, status);
  }

  if (response.stop_reason === 'tool_use') {
    console.warn('Claude was still calling tools after the round limit');
    return FALLBACK_REPLY;
  }

  if (response.stop_reason === 'refusal') return REFUSAL_REPLY;

  if (response.stop_reason === 'max_tokens') {
    console.warn('Claude reply hit max_tokens and may be cut short');
  }

  const text = response.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
    .trim();

  if (!text) return FALLBACK_REPLY;

  const changed = draft.items.length !== saved.length || draft.items.some((item, i) => item !== saved[i]);
  const detailsChanged = ['discount', 'orderType', 'customer', 'pickupTime', 'pickupTimeSkipped', 'delivery'].filter(
    (key) => draft[key] !== order[key],
  );
  if (added.length || changed || detailsChanged.length) {
    order.items = [...draft.items, ...added];
    order.offered = [...new Set([...order.offered, ...offered, ...saved.map((item) => item.productId)])];
    for (const key of detailsChanged) order[key] = draft[key];
    order.total = cartTotal(readCatalog().products, order.items) - (order.discount?.amount ?? 0);
  }

  // The confirmation gate. An order counts as confirmed only if it is still exactly what the
  // customer said yes to, and a summary only counts as shown for the very next message.
  const fingerprint = orderFingerprint(order);
  order.confirmed = Boolean(draft.confirmed) && draft.confirmedFingerprint === fingerprint;
  order.confirmedFingerprint = order.confirmed ? fingerprint : null;
  order.status = order.confirmed ? 'confirmed' : 'draft';
  // Saved once, only now that the customer's yes is on record and the reply is ready to send
  if (order.confirmed && !order.orderId) {
    try {
      order.total = cartTotal(readCatalog().products, order.items) - (order.discount?.amount ?? 0);
      order.orderId = saveOrder(path.join(rootDir, 'data', 'orders.json'), order, readCatalog().products);
      console.log(`Order saved: ${order.orderId}`);
      return `${text}\n\nYour order number is ${order.orderId}.`;
    } catch (error) {
      console.error('Saving the order failed:', error.message);
      Object.assign(order, { confirmed: false, confirmedFingerprint: null, status: 'draft', awaiting: null });
      return 'Sorry, I couldn’t place your order just now, so it has not been placed. Please try again in a moment, or call us on (555) 012-3456.';
    }
  }
  const summaryShown = draft.summaryShown === fingerprint && !order.confirmed;
  order.awaiting = summaryShown ? fingerprint : null;
  if (summaryShown) {
    // Built by the server from saved data, so the model can't misstate what is being confirmed
    return `${text}\n\n${buildSummary(order, readCatalog())}\n\nReply “yes” to place this order, or tell me what to change.`;
  }
  // Don't rely on the model to read the address back
  if (deliveryTouched && needsAddressConfirmation(draft) && !repeatsAddress(text, draft.delivery)) {
    return `${text}\n\nPlease check your delivery address: ${formatAddress(draft.delivery)}. Reply “yes” to confirm, or tell me what to change.`;
  }
  return text;
}

function logClaudeError(error) {
  if (error instanceof Anthropic.AuthenticationError) {
    console.error('Claude API: ANTHROPIC_API_KEY is missing or invalid');
  } else if (error instanceof Anthropic.RateLimitError) {
    console.error('Claude API: rate limited');
  } else if (error instanceof Anthropic.APIConnectionError) {
    console.error('Claude API: could not connect');
  } else if (error instanceof Anthropic.APIError) {
    console.error(`Claude API error ${error.status}: ${error.message}`);
  } else {
    console.error('Chat request failed:', error);
  }
}

// Requests for the same cart run in turn, so one can't overwrite another's changes
const cartQueues = new WeakMap();

function inTurn(order, task) {
  const result = (cartQueues.get(order) ?? Promise.resolve()).then(task);
  cartQueues.set(order, result.catch(() => {}));
  return result;
}

const app = express();

app.disable('x-powered-by');
// On Vercel the client address arrives through its proxy
if (process.env.VERCEL) app.set('trust proxy', 1);

// In-memory, so on Vercel the limit applies per function instance
const requestLog = new Map();

function rateLimit(req, res, next) {
  const now = Date.now();
  for (const [ip, entry] of requestLog) {
    if (now >= entry.resetAt) requestLog.delete(ip);
  }

  const entry = requestLog.get(req.ip) ?? { count: 0, resetAt: now + RATE_WINDOW_MS };
  requestLog.set(req.ip, entry);
  entry.count += 1;

  if (entry.count > RATE_LIMIT) {
    const reply = 'You’re sending messages too quickly. Please wait a minute and try again.';
    return res.status(429).json({ reply, error: reply });
  }
  next();
}

app.use('/api', rateLimit);
app.use('/api', orderSession);
app.use(express.json({ limit: '50kb' }));
app.use(express.static(path.join(rootDir, 'public')));

const ORDERS_FILE = path.join(rootDir, 'data', 'orders.json');

// Staff routes hold customer details, so they need STAFF_TOKEN (sent as a Bearer token)
function staffOnly(req, res, next) {
  const expected = process.env.STAFF_TOKEN;
  if (!expected) return res.status(503).json({ error: 'Staff access is not set up. Set STAFF_TOKEN on the server.' });

  const given = Buffer.from((req.headers.authorization ?? '').replace(/^Bearer /, ''));
  const wanted = Buffer.from(expected);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) {
    return res.status(401).json({ error: 'Wrong staff token.' });
  }
  next();
}

app.get('/api/staff/orders', staffOnly, (req, res) => {
  try {
    res.json({ statuses: ORDER_STATUSES, orders: listOrders(ORDERS_FILE) });
  } catch (error) {
    console.error('Reading orders failed:', error.message);
    res.status(500).json({ error: 'Could not read the orders.' });
  }
});

app.patch('/api/staff/orders/:orderId', staffOnly, (req, res) => {
  const status = req.body?.status;
  if (!ORDER_STATUSES.includes(status)) return res.status(400).json({ error: 'Unknown status.' });

  try {
    const { order, error, code } = updateOrderStatus(ORDERS_FILE, req.params.orderId, status);
    if (error) return res.status(code).json({ error });
    res.json({ order });
  } catch (error) {
    console.error('Updating the order failed:', error.message);
    res.status(500).json({ error: 'Could not update the order.' });
  }
});

app.post('/api/chat', async (req, res) => {
  const { message, conversationHistory = [] } = req.body ?? {};

  if (typeof message !== 'string' || !message.trim()) {
    return res.status(400).json({ error: 'A non-empty "message" string is required.' });
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    return res.status(400).json({ error: `"message" must be ${MAX_MESSAGE_LENGTH} characters or fewer.` });
  }
  if (!Array.isArray(conversationHistory)) {
    return res.status(400).json({ error: '"conversationHistory" must be an array.' });
  }

  const history = toApiHistory(conversationHistory);
  if (!history) {
    return res.status(400).json({
      error: `Each "conversationHistory" item must be { role: "user" | "assistant", content: string } with up to ${MAX_HISTORY_CONTENT_LENGTH} characters.`,
    });
  }

  if (!USE_CLAUDE) {
    return res.json({ reply: PLACEHOLDER_REPLY });
  }

  try {
    const reply = await inTurn(req.order, () =>
      askClaude([...history, { role: 'user', content: message }], req.order),
    );
    res.json({ reply });
  } catch (error) {
    logClaudeError(error);
    const status = error instanceof Anthropic.RateLimitError ? 429 : 502;
    res.status(status).json({ reply: FALLBACK_REPLY });
  }
});

// Malformed or oversized JSON bodies get a JSON error instead of Express's HTML page
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Request body must be valid JSON.' });
  }
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request body is too large.' });
  }
  console.error(err);
  res.status(500).json({ error: 'Something went wrong. Please try again.' });
});

// Vercel runs the exported app as a serverless function; locally we listen on PORT
if (!process.env.VERCEL) {
  app.listen(PORT, () => {
    const mode = USE_CLAUDE ? `model: ${CLAUDE_MODEL}` : 'Claude off, placeholder replies';
    console.log(`BizAgent running at http://localhost:${PORT} (${mode})`);
  });
}

export default app;
