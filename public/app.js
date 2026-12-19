// BizAgent chat widget: sends messages to /api/chat and shows the replies
const CHAT_ENDPOINT = '/api/chat';
// Keeps the request within the server's size limits
const MAX_HISTORY_MESSAGES = 10;
const MAX_HISTORY_CONTENT_LENGTH = 4000;
const REQUEST_TIMEOUT_MS = 60_000;
const NETWORK_ERROR_REPLY = 'Sorry, I couldn’t reach BizAgent. Please check your connection and try again.';
const TIMEOUT_REPLY = 'Sorry, that took too long. Please try again in a moment.';
const GENERIC_ERROR_REPLY = 'Sorry, something went wrong. Please try again.';

const chat = document.getElementById('chat');
const chatWindow = document.getElementById('chat-window');
const toggleBtn = document.getElementById('chat-toggle');
const closeBtn = document.getElementById('chat-close');
const form = document.getElementById('chat-form');
const input = document.getElementById('chat-input');
const sendBtn = form.querySelector('.chat-send');
const messages = document.getElementById('chat-messages');

// Completed exchanges only; the opening greeting is not sent to the server
const conversationHistory = [];
let isSending = false;

function setOpen(open) {
  chat.classList.toggle('is-open', open);
  chatWindow.setAttribute('aria-hidden', String(!open));
  chatWindow.inert = !open;
  toggleBtn.setAttribute('aria-expanded', String(open));
  toggleBtn.setAttribute('aria-label', open ? 'Close chat' : 'Open chat');
  if (open) {
    input.focus();
  } else {
    toggleBtn.focus();
  }
}

function addMessage(text, from) {
  const item = document.createElement('li');
  item.className = `chat-msg chat-msg-${from}`;
  item.textContent = text; // never innerHTML for user/bot text
  messages.appendChild(item);
  messages.scrollTop = messages.scrollHeight;
  return item;
}

function setSending(sending) {
  isSending = sending;
  sendBtn.disabled = sending;
  messages.setAttribute('aria-busy', String(sending));
}

// Returns { reply, ok }: ok is false when the reply is an error or fallback message
async function requestReply(message) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(CHAT_ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message,
        conversationHistory: conversationHistory
          .slice(-MAX_HISTORY_MESSAGES)
          .map(({ role, content }) => ({ role, content: content.slice(0, MAX_HISTORY_CONTENT_LENGTH) })),
      }),
      signal: controller.signal,
    });

    const data = await response.json().catch(() => ({}));
    const reply = typeof data.reply === 'string' && data.reply.trim() ? data.reply : GENERIC_ERROR_REPLY;
    return { reply, ok: response.ok };
  } catch (error) {
    return { reply: error.name === 'AbortError' ? TIMEOUT_REPLY : NETWORK_ERROR_REPLY, ok: false };
  } finally {
    clearTimeout(timer);
  }
}

toggleBtn.addEventListener('click', () => {
  setOpen(!chat.classList.contains('is-open'));
});

closeBtn.addEventListener('click', () => setOpen(false));

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && chat.classList.contains('is-open')) {
    setOpen(false);
  }
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = input.value.trim();
  if (!text || isSending) return;

  addMessage(text, 'user');
  input.value = '';
  setSending(true);

  const typing = addMessage('BizAgent is typing…', 'bot');
  typing.classList.add('chat-msg-typing');

  const { reply, ok } = await requestReply(text);

  typing.remove();
  addMessage(reply, 'bot');
  setSending(false);
  input.focus();

  // Keep failed turns out of the history so a retry starts clean
  if (ok) {
    conversationHistory.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
  }
});
