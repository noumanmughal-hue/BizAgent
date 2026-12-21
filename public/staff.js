const TOKEN_KEY = 'bizagent_staff_token';
const REFRESH_MS = 30_000;

const loginForm = document.getElementById('login');
const tokenInput = document.getElementById('token');
const signOutButton = document.getElementById('sign-out');
const message = document.getElementById('message');
const ordersSection = document.getElementById('orders');
const count = document.getElementById('count');
const list = document.getElementById('list');

let statuses = ['NEW', 'PREPARING', 'READY', 'COMPLETED'];
let timer;

const money = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

// Builds an element with text only: order data is never inserted as HTML
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function section(title, ...lines) {
  const box = el('div');
  box.append(el('h3', '', title), ...lines.filter(Boolean).map((line) => el('p', '', line)));
  return box;
}

async function api(path, options = {}) {
  const token = sessionStorage.getItem(TOKEN_KEY);
  const response = await fetch(path, {
    ...options,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(data.error || 'Something went wrong.'), { status: response.status });
  return data;
}

function customerInfo(order) {
  if (order.orderType === 'delivery') {
    const { street, unit, city, postalCode, instructions } = order.delivery ?? {};
    const address = [street, unit && `Unit ${unit}`, city, postalCode].filter(Boolean).join(', ');
    return section(
      'Customer (delivery)',
      order.customer?.name,
      order.customer?.phone,
      address,
      instructions && `Instructions: ${instructions}`,
    );
  }
  const when = order.pickupTime ? `Pickup ${order.pickupTime.replace('T', ' ')}` : 'Pickup, no time given';
  return section('Customer (pickup)', order.customer?.name, when);
}

function itemList(order) {
  const items = el('ul');
  for (const item of order.items) {
    const options = Object.entries(item.options ?? {}).map(([name, value]) => `${name}: ${value}`).join(', ');
    items.append(el('li', '', `${item.quantity} × ${item.name}${options ? ` (${options})` : ''}`));
  }
  const box = el('div');
  box.append(el('h3', '', 'Items'), items);
  return box;
}

async function advance(order, next, button) {
  button.disabled = true;
  try {
    await api(`/api/staff/orders/${encodeURIComponent(order.orderId)}`, {
      method: 'PATCH',
      body: JSON.stringify({ status: next }),
    });
    message.textContent = '';
  } catch (error) {
    message.textContent = error.message;
  }
  await load();
}

function orderCard(order) {
  const index = statuses.indexOf(order.status);
  const next = statuses[index + 1];
  const card = el('li', 'staff-card staff-order');

  const top = el('div', 'staff-order-top');
  const time = el('time', '', new Date(order.createdAt).toLocaleString());
  time.dateTime = order.createdAt;
  top.append(el('h2', '', order.orderId), time);

  const grid = el('div', 'staff-grid');
  grid.append(itemList(order), customerInfo(order));

  const steps = el('div', 'staff-steps');
  steps.setAttribute('aria-label', `Status: ${order.status}`);
  statuses.forEach((status, i) => {
    const state = i < index ? ' is-past' : i === index ? ' is-current' : '';
    steps.append(el('span', `staff-step${state}`, status));
  });

  const actions = el('div', 'staff-actions');
  actions.append(el('span', 'staff-total', `Total ${money.format(order.total)}`));
  if (next) {
    const button = el('button', 'btn btn-small', `Mark ${next}`);
    button.type = 'button';
    button.addEventListener('click', () => advance(order, next, button));
    actions.append(button);
  }

  card.append(top, grid, steps, actions);
  return card;
}

function signOut(text = '') {
  clearInterval(timer);
  sessionStorage.removeItem(TOKEN_KEY);
  ordersSection.hidden = true;
  signOutButton.hidden = true;
  loginForm.hidden = false;
  message.textContent = text;
}

async function load() {
  try {
    const data = await api('/api/staff/orders');
    statuses = data.statuses;
    list.replaceChildren(...data.orders.map(orderCard));
    count.textContent = data.orders.length ? `${data.orders.length} order${data.orders.length === 1 ? '' : 's'}` : 'No orders yet.';
    ordersSection.hidden = false;
    signOutButton.hidden = false;
    loginForm.hidden = true;
    clearInterval(timer);
    timer = setInterval(load, REFRESH_MS);
  } catch (error) {
    if (error.status === 401) signOut('That staff token is not right.');
    else message.textContent = error.message;
  }
}

loginForm.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!tokenInput.value.trim()) return;
  sessionStorage.setItem(TOKEN_KEY, tokenInput.value.trim());
  tokenInput.value = '';
  message.textContent = '';
  load();
});

signOutButton.addEventListener('click', () => signOut());

if (sessionStorage.getItem(TOKEN_KEY)) load();
