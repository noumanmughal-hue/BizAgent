import { cleanName } from './pickup.js';

const LIMITS = { phone: 30, street: 200, city: 100, postalCode: 20, unit: 30, instructions: 500 };
const LABELS = { name: 'name', phone: 'phone number', street: 'street address', city: 'city', postalCode: 'postal code', unit: 'apartment/unit', instructions: 'delivery instructions' };

// Lowercase, with punctuation and spacing differences ignored
const normalize = (text) => text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const digits = (text) => text.replace(/\D/g, '');

// True only if the customer typed this value in one of their messages, so it can't be guessed
function wasTyped(field, value, customerMessages) {
  if (field === 'phone') return customerMessages.some((message) => digits(message).includes(digits(value)));
  const wanted = ` ${normalize(value)} `;
  return customerMessages.some((message) => ` ${normalize(message)} `.includes(wanted));
}

// Returns the value to save, or an error for the model
function checkField(field, raw, customerMessages) {
  const text = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  const value = field === 'name' ? cleanName(text) : text;

  if (!value || !normalize(value) || value.length > (LIMITS[field] ?? Infinity)) {
    return { error: `The ${LABELS[field]} is empty or too long.` };
  }
  if (field === 'phone' && (!/^\+?[\d\s().-]+$/.test(value) || digits(value).length < 7 || digits(value).length > 15)) {
    return { error: 'The phone number needs 7 to 15 digits.' };
  }
  if (!wasTyped(field, value, customerMessages)) {
    return { error: `The customer didn't type that ${LABELS[field]}. Ask them; use their exact words.` };
  }
  return { value };
}

// Applies whatever the customer has given. Returns new customer and delivery objects plus any errors.
export function updateDelivery(order, input, customerMessages) {
  const customer = { ...order.customer };
  const delivery = { ...order.delivery };
  const errors = [];

  // A new street is a new address, so the old unit and instructions no longer apply
  const newStreet = input.street !== undefined && delivery.street && normalize(String(input.street)) !== normalize(delivery.street);
  if (newStreet) Object.assign(delivery, { unit: null, noUnit: false, instructions: null, noInstructions: false });

  for (const field of Object.keys(LABELS)) {
    if (input[field] === undefined) continue;
    const { value, error } = checkField(field, input[field], customerMessages);
    if (error) errors.push(error);
    else if (field === 'name' || field === 'phone') customer[field] = value;
    else delivery[field] = value;
  }

  if (input.noUnit && input.unit === undefined) Object.assign(delivery, { unit: null, noUnit: true });
  if (input.noInstructions && input.instructions === undefined) {
    Object.assign(delivery, { instructions: null, noInstructions: true });
  }
  if (formatAddress(delivery) !== formatAddress(order.delivery)) delivery.addressConfirmed = false;
  return { customer, delivery, errors };
}

export function missingDeliveryDetails({ customer, delivery = {} }) {
  return [
    !customer.name && LABELS.name,
    !customer.phone && LABELS.phone,
    !delivery.street && LABELS.street,
    !delivery.city && LABELS.city,
    !delivery.postalCode && LABELS.postalCode,
    !delivery.unit && !delivery.noUnit && `${LABELS.unit} (if there is one)`,
    !delivery.instructions && !delivery.noInstructions && `${LABELS.instructions} (may be none)`,
  ].filter(Boolean);
}

const addressParts = ({ street, unit, city, postalCode }) => [street, unit, city, postalCode].filter(Boolean);

export const formatAddress = (delivery) => addressParts(delivery).join(', ');

export const needsAddressConfirmation = (order) =>
  order.orderType === 'delivery' && !order.delivery.addressConfirmed && !missingDeliveryDetails(order).length;

// True if the text repeats every part of the address
export function repeatsAddress(text, delivery) {
  const haystack = ` ${normalize(text)} `;
  return addressParts(delivery).every((part) => haystack.includes(` ${normalize(part)} `));
}

// Only a plain yes counts; anything with a change, a doubt or a question doesn't
const YES =
  /^(yes|yep|yeah|correct|confirmed|confirm|i confirm|that s (correct|right)|that is (correct|right)|thats (correct|right)|looks (good|right|correct))( (it is|that s (correct|right)|that is (correct|right)|correct|confirmed))?( (place it|place the order|place my order|go ahead|confirm the order|confirm my order))?( (please|thanks|thank you))?$/;

export const isExplicitYes = (message) => !message.includes('?') && YES.test(normalize(message));
