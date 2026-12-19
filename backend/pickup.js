const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MAX_NAME_LENGTH = 80;

// The shop's current date and time as "YYYY-MM-DDTHH:MM". An unset timeZone means the server's own.
export function shopNow(timeZone, date = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: timeZone || undefined,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(date)
      .map(({ type, value }) => [type, value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}

export function dayName(dateTime) {
  return DAYS[new Date(`${dateTime.slice(0, 10)}T00:00Z`).getUTCDay()];
}

// "8:30 am" → "08:30"
function to24Hour(text) {
  const [, hour, minute, half] = text.match(/(\d{1,2}):(\d{2})\s*(am|pm)/i);
  const hours = (Number(hour) % 12) + (half.toLowerCase() === 'pm' ? 12 : 0);
  return `${String(hours).padStart(2, '0')}:${minute}`;
}

// The hours.json entry for a weekday, whether listed singly or in a range such as "Monday – Friday"
function hoursFor(openingHours, day) {
  const index = DAYS.indexOf(day);
  return openingHours.find(({ days }) => {
    const [first, last = first] = days.split('–').map((part) => DAYS.indexOf(part.trim()));
    return first !== -1 && index >= first && index <= last;
  })?.hours;
}

// First date a cart with made-to-order items can be collected, counting Monday to Friday
function readyDate(products, items, now) {
  const workingDays = Math.max(
    0,
    ...items.map((item) => {
      const availability = products.find((product) => product.id === item.productId)?.availability;
      return Number(availability?.match(/ready in (\d+) working days/i)?.[1] ?? 0);
    }),
  );

  const date = new Date(`${now.slice(0, 10)}T00:00Z`);
  for (let left = workingDays; left > 0; ) {
    date.setUTCDate(date.getUTCDate() + 1);
    if (date.getUTCDay() % 6 !== 0) left -= 1;
  }
  return date.toISOString().slice(0, 10);
}

// Why a pickup time can't be used, or null if it can. Public holidays aren't known here.
export function pickupProblem({ time, now, openingHours, products, items }) {
  const isReal =
    /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d$/.test(time) &&
    new Date(`${time}Z`).toJSON()?.startsWith(time);
  if (!isReal) return 'The pickup time must be a real date and time, as YYYY-MM-DDTHH:MM.';
  if (time <= now) return 'That pickup time has already passed.';

  const ready = readyDate(products, items, now);
  if (time.slice(0, 10) < ready) return `This order has made-to-order items. The earliest pickup date is ${ready}.`;

  const day = dayName(time);
  const hours = hoursFor(openingHours, day);
  const [open, close] = hours?.match(/\d{1,2}:\d{2}\s*[ap]m/gi)?.map(to24Hour) ?? [];
  if (!open) return `The shop is closed on ${day}.`;
  const clock = time.slice(11);
  if (clock < open || clock > close) return `On ${day} the shop is open ${hours}.`;
  return null;
}

// Returns the trimmed name, or null if it can't be a name
export function cleanName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  return name && name.length <= MAX_NAME_LENGTH && !/\p{Cc}/u.test(name) ? name : null;
}

// What still has to be asked for. The time is optional, so it is dropped once the customer skips it.
export function missingDetails(order, timeProblem) {
  return [
    !order.customer.name && 'name',
    (timeProblem || (!order.pickupTime && !order.pickupTimeSkipped)) && 'pickupTime (optional)',
  ].filter(Boolean);
}
