import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import Anthropic from '@anthropic-ai/sdk';
import dotenv from 'dotenv';
import express from 'express';
import { orderSession } from './order-session.js';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Load .env from the project root, whatever directory the server is started from
dotenv.config({ path: path.join(rootDir, '.env'), quiet: true });

const PORT = Number(process.env.PORT) || 3000;
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-opus-5-5';
const MAX_TOKENS = 4096;
const MAX_MESSAGE_LENGTH = 2000;
const MAX_HISTORY_MESSAGES = 20;
const MAX_HISTORY_CONTENT_LENGTH = 4000;
const RATE_LIMIT = 20;
const RATE_WINDOW_MS = 60_000;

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
  .replace('{{CATALOG}}', () => readProjectFile('data', 'catalog.json'))
  .replace('{{HOURS}}', () => readProjectFile('data', 'hours.json'))
  .replace('{{PROMOTIONS}}', readActivePromotions);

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

async function askClaude(messages) {
  const response = await anthropic.beta.messages.create({
    model: CLAUDE_MODEL,
    max_tokens: MAX_TOKENS,
    output_config: { effort: 'low' },
    system: [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }],
    messages,
    ...(MODELS_WITH_FALLBACKS.has(CLAUDE_MODEL) && {
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
    }),
  });

  if (response.stop_reason === 'refusal') return REFUSAL_REPLY;

  if (response.stop_reason === 'max_tokens') {
    console.warn('Claude reply hit max_tokens and may be cut short');
  }

  const text = response.content
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
    .trim();

  return text || FALLBACK_REPLY;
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
    const reply = await askClaude([...history, { role: 'user', content: message }]);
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
