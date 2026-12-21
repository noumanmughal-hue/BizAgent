import { randomUUID } from 'node:crypto';

const COOKIE_NAME = 'bizagent_session';
const SESSION_TTL_MS = 30 * 60_000;
const MAX_SESSIONS = 1000;

// In-memory only: lost on restart, and not shared between Vercel function instances
const sessions = new Map();

export function createOrderState() {
  return {
    items: [], // { productId, quantity, options }
    orderType: null,
    pickupTime: null, // "YYYY-MM-DDTHH:MM" shop time
    pickupTimeSkipped: false,
    delivery: {}, // { street, city, postalCode, unit, noUnit, instructions, noInstructions, addressConfirmed }
    customer: { name: null, email: null, phone: null },
    discount: null, // { promotionId, amount }
    total: 0,
    offered: [], // product ids not to suggest again
    awaiting: null, // fingerprint of the summary shown in the last reply, if any
    confirmed: false,
    orderId: null, // set once the confirmed order has been saved to data/orders.json
    confirmedFingerprint: null, // the exact order the customer said yes to
    status: 'draft', // 'confirmed' once the customer has said yes
  };
}

function readSessionId(cookieHeader = '') {
  const prefix = `${COOKIE_NAME}=`;
  const match = cookieHeader.split(';').map((part) => part.trim()).find((part) => part.startsWith(prefix));
  return match?.slice(prefix.length);
}

function removeExpired(now) {
  // The map is kept in last-used order, so the oldest sessions come first
  for (const [id, session] of sessions) {
    if (now - session.lastUsed < SESSION_TTL_MS && sessions.size < MAX_SESSIONS) break;
    sessions.delete(id);
  }
}

// Sets req.order to this visitor's order state
export function orderSession(req, res, next) {
  const now = Date.now();
  let id = readSessionId(req.headers.cookie);
  const existing = sessions.get(id);
  const isLive = existing && now - existing.lastUsed < SESSION_TTL_MS;
  const order = isLive ? existing.order : createOrderState();

  sessions.delete(id);
  removeExpired(now);
  // Never adopt an ID the client made up
  if (!isLive) id = randomUUID();
  sessions.set(id, { order, lastUsed: now });

  res.cookie(COOKIE_NAME, id, {
    httpOnly: true,
    sameSite: 'lax',
    secure: Boolean(process.env.VERCEL),
    path: '/api',
    maxAge: SESSION_TTL_MS,
  });
  req.order = order;
  next();
}
