<script setup>
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { AGENT_ENDPOINT, track } from "../lib/analytics";

const suggestions = [
  "What's his strongest skill?",
  "Tell me about the Iberis Finances project",
  "Is he open to new roles?",
];

// Tawk.to live-chat escalation. Paste your Property ID and Widget ID from the Tawk dashboard
// (Administration → Channels → Chat Widget) to enable the "Chat with Iyed live" hand-off that
// appears when the AI can't answer. Left blank, Tawk is never loaded and the button never shows.
const TAWK_PROPERTY_ID = "6b2d547d6907494429a0b384";
const TAWK_WIDGET_ID = "1kakh42rt";
const tawkEnabled = TAWK_PROPERTY_ID.length > 0;

let tawkLoaded = false;
function loadTawkScript() {
  if (tawkLoaded || typeof document === "undefined") return;
  tawkLoaded = true;
  const s = document.createElement("script");
  s.async = true;
  s.src = `https://embed.tawk.to/${TAWK_PROPERTY_ID}/${TAWK_WIDGET_ID}`;
  s.charset = "UTF-8";
  s.setAttribute("crossorigin", "*");
  document.head.appendChild(s);
}

// Opens the live chat on demand. Tawk is loaded lazily on the first escalation, so visitors who
// never need a human never pull in the third-party script.
function openLiveChat() {
  if (!tawkEnabled) return;
  track("live_chat_escalation");
  // Hand off cleanly: close our panel so the two chat windows don't overlap in the corner.
  isOpen.value = false;
  window.Tawk_API = window.Tawk_API || {};
  // When the visitor closes/minimizes the live chat, hide Tawk's launcher and bring the AI agent
  // conversation back so they return to where they were.
  const backToAgent = () => {
    window.Tawk_API.hideWidget?.();
    isOpen.value = true;
  };
  window.Tawk_API.onChatMinimized = backToAgent;
  window.Tawk_API.onChatEnded = backToAgent;
  if (tawkLoaded && window.Tawk_API.maximize) {
    window.Tawk_API.showWidget?.();
    window.Tawk_API.maximize();
    return;
  }
  window.Tawk_API.onLoad = () => window.Tawk_API.maximize();
  loadTawkScript();
}

// Persisted per-tab so a page refresh doesn't wipe the conversation the visitor was having —
// without this, Iyed's reply could arrive after a reload and have nothing to show up in.
const MESSAGES_KEY = "career-agent-messages";

function loadSavedMessages() {
  try {
    const parsed = JSON.parse(sessionStorage.getItem(MESSAGES_KEY));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

const isOpen = ref(false);
const messages = ref(loadSavedMessages());
const draft = ref("");
const isLoading = ref(false);
const error = ref("");
const rateLimited = ref(false);
const messagesEl = ref(null);
const inputEl = ref(null);

// The live-chat hand-off shows whenever the AI genuinely couldn't answer — a hard error or a
// rate-limit (model skipped) — and only if Tawk is actually configured.
const showEscalation = computed(() => tawkEnabled && (Boolean(error.value) || rateLimited.value));

// Identifies this chat to the worker so Iyed can reply directly via Telegram with
// `/reply <sessionId> <message>` — short on purpose, since he has to type it on his phone.
// Persisted per-tab, carries no personal data on its own.
function getSessionId() {
  const key = "career-agent-session";
  let id = sessionStorage.getItem(key);
  if (!id) {
    const bytes = new Uint8Array(4);
    crypto.getRandomValues(bytes);
    id = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    sessionStorage.setItem(key, id);
  }
  return id;
}
const sessionId = getSessionId();

watch(
  messages,
  (value) => {
    sessionStorage.setItem(MESSAGES_KEY, JSON.stringify(value));
  },
  { deep: true },
);

let humanReplyTimer = null;
let humanReplyDeadline = 0;

// Matches the backend's session-seen/reply-storage window — Iyed replying from his phone
// can easily take longer than a couple minutes, so this needs to outlast that, not just
// cover the time a visitor is actively watching the panel.
const HUMAN_REPLY_WINDOW_MS = 30 * 60 * 1000;

function armHumanReplyPolling() {
  humanReplyDeadline = Date.now() + HUMAN_REPLY_WINDOW_MS;
  if (humanReplyTimer) return;
  humanReplyTimer = setInterval(checkHumanReply, 1500);
}

function stopHumanReplyPolling() {
  if (humanReplyTimer) {
    clearInterval(humanReplyTimer);
    humanReplyTimer = null;
  }
}

async function checkHumanReply() {
  if (Date.now() > humanReplyDeadline) {
    stopHumanReplyPolling();
    return;
  }
  try {
    const res = await fetch(`${AGENT_ENDPOINT}/reply-check`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId }),
    });
    if (!res.ok) return;
    const data = await res.json();
    if (data.reply) {
      messages.value.push({ role: "human", content: data.reply });
      scrollToBottom();
    }
  } catch {
    // best-effort — just try again next tick
  }
}

const leadEmail = ref("");
const leadDismissed = ref(false);
const leadStatus = ref("idle"); // idle | sending | sent | error

const showLeadPrompt = computed(
  () => !leadDismissed.value && leadStatus.value !== "sent" && messages.value.some((m) => m.role === "assistant"),
);

async function scrollToBottom() {
  await nextTick();
  if (messagesEl.value) messagesEl.value.scrollTop = messagesEl.value.scrollHeight;
}

async function toggleOpen() {
  isOpen.value = !isOpen.value;
  if (isOpen.value) {
    track("chat_opened");
    // Reopening after the widget was closed for a while (timer already stopped) should
    // resume listening, same as a page refresh does — not force one to pick up a reply.
    if (messages.value.length > 0) armHumanReplyPolling();
    await nextTick();
    inputEl.value?.focus();
  }
}

onMounted(() => {
  // A restored conversation (from a refresh) means a question already went out — resume
  // listening for Iyed's reply instead of waiting for the visitor to send a new message.
  if (messages.value.length > 0) {
    armHumanReplyPolling();
  }
});
onUnmounted(stopHumanReplyPolling);

async function ask(question) {
  track("suggestion_clicked");
  draft.value = question;
  await send();
}

// Grows the textarea with its content (capped by the CSS max-height) instead of leaving it
// pinned at one row, which was clipping wrapped placeholder/input text at the border.
function autoGrowInput() {
  const el = inputEl.value;
  if (!el) return;
  el.style.height = "auto";
  el.style.height = `${el.scrollHeight}px`;
}

async function send() {
  const content = draft.value.trim();
  if (!content || isLoading.value) return;

  track("chat_message_sent");
  messages.value.push({ role: "user", content });
  draft.value = "";
  error.value = "";
  rateLimited.value = false;
  isLoading.value = true;
  await nextTick();
  autoGrowInput(); // collapse back to one row now that draft is empty
  scrollToBottom();

  try {
    const res = await fetch(AGENT_ENDPOINT, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ messages: messages.value.slice(-12), sessionId }),
    });

    if (!res.ok) throw new Error("bad-status");

    const data = await res.json();
    if (data.rateLimited) rateLimited.value = true;
    messages.value.push({ role: "assistant", content: data.reply });
    armHumanReplyPolling();
  } catch {
    error.value = "Couldn't reach the agent right now — email iyed.elghodhben@gmail.com directly.";
  } finally {
    isLoading.value = false;
    scrollToBottom();
  }
}

async function submitLead() {
  const email = leadEmail.value.trim();
  if (!email || leadStatus.value === "sending") return;

  leadStatus.value = "sending";

  try {
    const res = await fetch(`${AGENT_ENDPOINT}/lead`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email, messages: messages.value.slice(-12) }),
    });

    if (!res.ok) throw new Error("bad-status");
    leadStatus.value = "sent";
    track("lead_submitted");
  } catch {
    leadStatus.value = "error";
  }
}
</script>

<template>
  <div class="agent-widget">
    <button
      v-if="!isOpen"
      class="agent-toggle"
      type="button"
      aria-expanded="false"
      aria-controls="career-agent-panel"
      @click="toggleOpen"
    >
      <span aria-hidden="true">💬</span>
      <span>Ask my AI agent</span>
    </button>

    <Transition name="agent-panel">
      <div
        v-if="isOpen"
        id="career-agent-panel"
        class="agent-panel"
        role="dialog"
        aria-label="AI career agent chat"
        @keydown.esc="isOpen = false"
      >
        <header class="agent-header">
          <div class="agent-header-text">
            <p class="eyebrow">AI Career Agent</p>
            <h3>Ask about Iyed's work</h3>
          </div>
          <button class="agent-close" type="button" aria-label="Close chat" @click="isOpen = false">✕</button>
        </header>

        <div ref="messagesEl" class="agent-messages">
          <p v-if="messages.length === 0" class="agent-intro">
            I know Iyed's experience, projects, and skills in detail — ask me anything a resume can't answer quickly.
          </p>
          <div v-for="(m, i) in messages" :key="i" class="agent-message" :class="m.role">
            <div v-if="m.role === 'human'" class="agent-human-meta">
              <span class="agent-avatar" aria-hidden="true">EI</span>
              <span class="agent-human-badge">Iyed, personally</span>
            </div>
            <p>{{ m.content }}</p>
          </div>
          <div v-if="isLoading" class="agent-message assistant agent-typing">
            <p>
              Thinking<span class="agent-dots" aria-hidden="true"><span>.</span><span>.</span><span>.</span></span>
            </p>
          </div>
          <p v-if="error" class="agent-error">{{ error }}</p>
          <button v-if="showEscalation" class="agent-live-btn" type="button" @click="openLiveChat">
            💬 Chat with Iyed live
          </button>
        </div>

        <div v-if="messages.length === 0" class="agent-suggestions">
          <button v-for="q in suggestions" :key="q" class="tag" type="button" @click="ask(q)">
            {{ q }}
          </button>
        </div>

        <div v-if="showLeadPrompt" class="agent-lead">
          <p>Want me to notify Iyed you're interested? Drop your email and I'll pass it along.</p>
          <form class="agent-lead-form" @submit.prevent="submitLead">
            <input
              v-model="leadEmail"
              type="email"
              required
              placeholder="you@company.com"
              :disabled="leadStatus === 'sending'"
            />
            <button class="btn btn-primary" type="submit" :disabled="leadStatus === 'sending' || !leadEmail.trim()">
              Notify Iyed
            </button>
          </form>
          <div class="agent-lead-footer">
            <p v-if="leadStatus === 'error'" class="agent-error">Couldn't send that — try again, or email him directly.</p>
            <button type="button" class="agent-lead-dismiss" @click="leadDismissed = true">No thanks</button>
          </div>
        </div>
        <p v-else-if="leadStatus === 'sent'" class="agent-lead-success">✓ Done — Iyed will reach out to you directly.</p>

        <form class="agent-input" @submit.prevent="send">
          <textarea
            ref="inputEl"
            v-model="draft"
            rows="1"
            maxlength="500"
            placeholder="Ask about his work…"
            @input="autoGrowInput"
            @keydown.enter.exact.prevent="send"
          ></textarea>
          <button class="btn btn-primary" type="submit" :disabled="isLoading || !draft.trim()">Send</button>
        </form>
      </div>
    </Transition>
  </div>
</template>

<style scoped>
.agent-widget {
  position: fixed;
  right: clamp(16px, 4vw, 32px);
  bottom: clamp(16px, 4vw, 32px);
  z-index: 60;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 12px;
}

.agent-toggle {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  font-family: var(--font-mono);
  font-size: 0.82rem;
  letter-spacing: 0.02em;
  padding: 12px 20px;
  background: var(--green-900);
  color: var(--paper-raised);
  border: 1px solid var(--green-900);
  border-radius: var(--radius);
  cursor: pointer;
  transition: background 0.18s ease, transform 0.18s ease;
}

.agent-toggle:hover {
  background: var(--green-600);
  transform: translateY(-1px);
}

.agent-panel {
  width: min(380px, calc(100vw - 32px));
  max-height: min(560px, 70vh);
  display: flex;
  flex-direction: column;
  background: var(--paper-raised);
  border: 1px solid var(--rule-strong);
  border-radius: var(--radius);
  box-shadow: 0 20px 48px -20px rgba(15, 51, 34, 0.35);
  overflow: hidden;
  transform-origin: bottom right;
}

.agent-panel-enter-active,
.agent-panel-leave-active {
  transition: opacity 0.2s ease, transform 0.2s ease;
}

.agent-panel-enter-from,
.agent-panel-leave-to {
  opacity: 0;
  transform: translateY(8px) scale(0.98);
}

.agent-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 16px 14px 14px 18px;
  border-bottom: 1px solid var(--rule);
}

.agent-header h3 {
  font-size: 1.05rem;
  margin-top: 4px;
}

.agent-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 26px;
  height: 26px;
  border: 1px solid var(--rule-strong);
  border-radius: var(--radius);
  background: var(--paper-raised);
  color: var(--ink-soft);
  font-size: 0.78rem;
  line-height: 1;
  cursor: pointer;
  transition: background 0.18s ease, color 0.18s ease, border-color 0.18s ease;
}

.agent-close:hover {
  background: var(--ink-900);
  border-color: var(--ink-900);
  color: var(--paper-raised);
}

.agent-messages {
  flex: 1;
  overflow-y: auto;
  padding: 14px 18px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  scrollbar-width: thin;
  scrollbar-color: var(--rule-strong) transparent;
}

.agent-messages::-webkit-scrollbar {
  width: 6px;
}

.agent-messages::-webkit-scrollbar-track {
  background: transparent;
}

.agent-messages::-webkit-scrollbar-thumb {
  background: var(--rule-strong);
}

.agent-intro {
  color: var(--ink-soft);
  font-size: 0.92rem;
}

.agent-message {
  max-width: 88%;
  animation: agent-msg-in 0.18s ease;
}

@keyframes agent-msg-in {
  from {
    opacity: 0;
    transform: translateY(4px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.agent-message p {
  margin: 0;
  padding: 9px 12px;
  border-radius: var(--radius);
  font-size: 0.92rem;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: break-word;
}

.agent-message.user {
  align-self: flex-end;
}

.agent-message.assistant,
.agent-message.human {
  align-self: flex-start;
}

.agent-message.user p {
  background: var(--green-900);
  color: var(--paper-raised);
}

.agent-message.assistant p {
  background: var(--paper);
  border: 1px solid var(--rule);
  color: var(--ink);
}

.agent-message.human p {
  background: var(--green-tint);
  border: 1px solid var(--green-600);
  color: var(--ink);
}

.agent-human-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 4px;
}

.agent-avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  flex-shrink: 0;
  border: 1px solid var(--green-600);
  font-family: var(--font-mono);
  font-size: 0.6rem;
  font-weight: 500;
  color: var(--green-600);
}

.agent-human-badge {
  font-family: var(--font-mono);
  font-size: 0.72rem;
  letter-spacing: 0.03em;
  color: var(--green-600);
}

.agent-typing p {
  color: var(--ink-faint);
  font-style: italic;
}

.agent-dots span {
  display: inline-block;
  opacity: 0.2;
  animation: agent-dot-fade 1.1s infinite;
}

.agent-dots span:nth-child(2) {
  animation-delay: 0.15s;
}

.agent-dots span:nth-child(3) {
  animation-delay: 0.3s;
}

@keyframes agent-dot-fade {
  0%,
  60%,
  100% {
    opacity: 0.2;
  }
  30% {
    opacity: 1;
  }
}

.agent-error {
  color: var(--amber);
  font-size: 0.85rem;
  font-family: var(--font-mono);
}

.agent-live-btn {
  align-self: flex-start;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-top: 2px;
  padding: 8px 14px;
  font-family: var(--font-mono);
  font-size: 0.78rem;
  border: 1px solid var(--green-900);
  border-radius: var(--radius);
  background: var(--green-900);
  color: var(--paper-raised);
  cursor: pointer;
  transition: background 0.18s ease;
}

.agent-live-btn:hover {
  background: var(--green-600);
}

.agent-suggestions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 0 18px 12px;
}

.agent-suggestions .tag {
  cursor: pointer;
  background: var(--paper-raised);
}

.agent-suggestions .tag:hover {
  border-color: var(--green-600);
  color: var(--green-600);
}

.agent-lead {
  padding: 12px 18px;
  border-top: 1px solid var(--rule);
  background: var(--green-tint);
}

.agent-lead p {
  margin: 0 0 8px;
  font-size: 0.85rem;
  color: var(--ink-soft);
}

.agent-lead-form {
  display: flex;
  gap: 8px;
}

.agent-lead-form input {
  flex: 1;
  min-width: 0;
  font-family: var(--font-body);
  font-size: 0.88rem;
  padding: 8px 10px;
  border: 1px solid var(--rule-strong);
  border-radius: var(--radius);
  background: var(--paper-raised);
  color: var(--ink);
}

.agent-lead-form input:focus-visible {
  outline: 2px solid var(--green);
  outline-offset: 1px;
}

.agent-lead-form .btn {
  padding: 8px 14px;
  font-size: 0.78rem;
}

.agent-lead-footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  margin-top: 6px;
}

.agent-lead-dismiss {
  background: none;
  border: none;
  padding: 0;
  font-family: var(--font-mono);
  font-size: 0.76rem;
  color: var(--ink-faint);
  cursor: pointer;
  text-decoration: underline;
  margin-left: auto;
}

.agent-lead-success {
  margin: 0;
  padding: 10px 18px;
  font-size: 0.85rem;
  color: var(--green-600);
  font-family: var(--font-mono);
  border-top: 1px solid var(--rule);
}

.agent-input {
  display: flex;
  align-items: flex-end;
  gap: 8px;
  padding: 12px 14px;
  border-top: 1px solid var(--rule);
}

.agent-input textarea {
  flex: 1;
  min-width: 0;
  resize: none;
  font-family: var(--font-body);
  font-size: 0.92rem;
  line-height: 1.4;
  padding: 10px 12px;
  border: 1px solid var(--rule-strong);
  border-radius: var(--radius);
  background: var(--paper-raised);
  color: var(--ink);
  min-height: 42px;
  max-height: 100px;
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: var(--rule-strong) transparent;
}

.agent-input textarea::-webkit-scrollbar {
  width: 6px;
}

.agent-input textarea::-webkit-scrollbar-thumb {
  background: var(--rule-strong);
}

.agent-input textarea:focus-visible {
  outline: 2px solid var(--green);
  outline-offset: 1px;
}

.agent-input .btn {
  padding: 9px 16px;
  min-height: 42px;
  align-self: flex-end;
}

@media (max-width: 480px) {
  .agent-widget {
    right: 12px;
    bottom: 12px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .agent-panel-enter-active,
  .agent-panel-leave-active,
  .agent-message,
  .agent-dots span {
    animation: none;
    transition: none;
  }
}
</style>
