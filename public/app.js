/* ===========================================================================
   app.js  -  All the behavior of the chat page (runs in your browser)
   ===========================================================================
   How streaming works (the important part):
     1. We send your messages to our own server at /api/chat.
     2. Our server asks Ollama and gets back a stream of tiny text pieces.
     3. The server forwards each piece to us as a "Server-Sent Event" (SSE):
            data: {"content":"Hello"}\n\n
     4. We read those pieces one by one and add them to the AI bubble live,
        so the text appears word-by-word, exactly like ChatGPT.
=========================================================================== */

// ---- Grab the page elements we need --------------------------------------
const el = (id) => document.getElementById(id);
const messagesEl = el('messages');
const userInput = el('userInput');
const sendBtn = el('sendBtn');
const modelSelect = el('modelSelect');
const conversationList = el('conversationList');
const personaSelect = el('personaSelect');
const statusDot = el('statusDot');
const statusText = el('statusText');
const typingIndicator = el('typingIndicator');
const micBtn = el('micBtn');
const speakToggleBtn = el('speakToggleBtn');
const stopBtn = el('stopBtn');
const typingLabel = el('typingLabel');

// ---- App state -----------------------------------------------------------
let currentConv = null;   // the conversation we are currently viewing
let isStreaming = false;  // true while the AI is replying
let allPersonas = [];     // cached list of personas (for the change handler)
let activeStream = null;  // AbortController for the reply being generated

// ===========================================================================
//  STEP 1: Load models + check Ollama is alive
// ===========================================================================
async function loadModels() {
  try {
    const res = await fetch('/api/models');
    const data = await res.json();
    if (data.error) throw new Error(data.error);

    // Fill the model dropdown.
    modelSelect.innerHTML = '';
    data.models.forEach(name => {
      const opt = document.createElement('option');
      opt.value = name; opt.textContent = name;
      modelSelect.appendChild(opt);
    });

    // Show "online" status.
    statusDot.className = 'dot online';
    statusText.textContent = 'Ollama connected';

    // Remember which model the current chat used (or pick first).
    if (currentConv && currentConv.model) modelSelect.value = currentConv.model;
    else if (data.models.length) modelSelect.value = data.models[0];
  } catch (err) {
    // Ollama is probably not running.
    statusDot.className = 'dot offline';
    statusText.textContent = 'Ollama offline';
    modelSelect.innerHTML = '<option value="">Ollama not running</option>';
    console.warn(err);
  }
}

// ===========================================================================
//  STEP 2: Conversations (sidebar)
// ===========================================================================
async function loadConversations() {
  try {
    const res = await fetch('/api/conversations');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    renderConversationList(data.conversations || []);
  } catch (err) {
    console.warn('Could not load conversations:', err);
  }
}

function renderConversationList(convs) {
  conversationList.innerHTML = '';
  (convs || []).forEach(conv => {
    const item = document.createElement('div');
    item.className = 'conv-item' + (currentConv && currentConv.id === conv.id ? ' active' : '');
    const titleSpan = document.createElement('span');
    titleSpan.className = 'conv-title';
    titleSpan.textContent = conv.title;
    item.appendChild(titleSpan);

    // Click the row -> open that conversation.
    item.addEventListener('click', () => openConversation(conv.id));

    // A tiny "rename" button that swaps the title for an inline input.
    const rename = document.createElement('button');
    rename.className = 'conv-rename';
    rename.textContent = '✎';
    rename.title = 'Rename';
    rename.addEventListener('click', (e) => {
      e.stopPropagation();
      const titleSpan = item.querySelector('.conv-title');
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'conv-rename-input';
      input.value = conv.title;
      input.setAttribute('aria-label', 'Rename chat');
      titleSpan.replaceWith(input);
      input.focus();
      input.select();

      let done = false;
      const commit = (save) => {
        if (done) return;
        done = true;
        const newTitle = input.value.trim();
        if (save && newTitle && newTitle !== conv.title) {
          conv.title = newTitle;
          // Re-fetch the full list so the sidebar stays correct (no data loss).
          saveConversation(conv, loadConversations);
        } else {
          loadConversations(); // restore the old title without saving
        }
      };
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') commit(true);
        else if (ev.key === 'Escape') commit(false);
      });
      input.addEventListener('blur', () => commit(true));
    });
    item.appendChild(rename);
    conversationList.appendChild(item);
  });
}

async function openConversation(id) {
  try {
    const res = await fetch('/api/conversations');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    currentConv = (data.conversations || []).find(c => c.id === id);
    if (!currentConv) return;

    // Put its settings into the UI.
    modelSelect.value = currentConv.model || modelSelect.value;
    el('systemPromptInput').value = currentConv.systemPrompt || '';
    renderMessages();
    loadConversations(); // refresh highlight
  } catch (err) {
    console.warn('Could not open conversation:', err);
  }
}

function renderMessages() {
  messagesEl.innerHTML = '';
  if (!currentConv) return;
  currentConv.messages.forEach(m => addMessageBubble(m.role, m.content, false));
  scrollToBottom();
}

// ===========================================================================
//  STEP 3: Sending a message (with live streaming)
// ===========================================================================
async function sendMessage() {
  const text = userInput.value.trim();
  if (!text || isStreaming) return;

  // Stop any reply that is still being spoken when you send something new.
  if (window.speechSynthesis) window.speechSynthesis.cancel();

  // Make sure we have a conversation to put the message in.
  if (!currentConv) await newConversation();

  // Show your message bubble right away.
  addMessageBubble('user', text, true);
  currentConv.messages.push({ role: 'user', content: text });
  userInput.value = '';
  userInput.style.height = 'auto';

  // Create an empty AI bubble that we will fill word-by-word.
  const aiBubble = addMessageBubble('ai', '', true);
  const aiContentEl = aiBubble.querySelector('.content');
  let fullReply = '';
  let lastRender = 0;    // for throttling screen redraws (CPU is precious here)

  // ---- Streaming speech ----------------------------------------------------
  // Instead of waiting for the whole reply, we start reading aloud as soon as
  // TTS_START_SENTENCES complete sentences have arrived, then keep queueing
  // every further sentence live while the rest streams in.
  let ttsQueuedCount = 0;  // completed sentences already handed to the speaker
  let ttsStarted = false;  // has playback begun yet?

  const feedStreamingSpeech = () => {
    if (!speakReplies || !window.speechSynthesis) return;
    const plain = stripMarkdownForSpeech(normalizeAbbreviations(stripThinkBlocks(fullReply)));
    const { sentences } = splitCompletedSentences(plain);
    const fresh = sentences.slice(ttsQueuedCount);
    if (!fresh.length) return;
    if (!ttsStarted) {
      if (sentences.length < TTS_START_SENTENCES) return; // keep buffering
      ttsStarted = true;
    }
    fresh.forEach(speakSentence);
    ttsQueuedCount = sentences.length;
  };

  isStreaming = true;
  typingIndicator.classList.remove('hidden');
  updateTypingIndicator('');            // start as "typing" until we know better
  stopBtn.classList.remove('hidden');   // offer a way to cut the reply short
  activeStream = new AbortController();
  scrollToBottom();

  try {
    // Ask our server to stream a reply from Ollama.
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: modelSelect.value,
        systemPrompt: el('systemPromptInput').value,
        messages: currentConv.messages
      }),
      signal: activeStream.signal   // lets Stop/Esc cancel mid-reply
    });

    // Read the streamed response body piece by piece.
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // SSE lines look like:  data: {...}\n\n
      const lines = buffer.split('\n');
      buffer = lines.pop(); // keep incomplete last line

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim(); // remove "data:"
        if (payload === '[DONE]') continue;

        try {
          const evt = JSON.parse(payload);
          if (evt.error) {
            fullReply += '\n\n⚠️ ' + evt.error;
            aiContentEl.innerHTML = renderMarkdown(normalizeAbbreviations(fullReply));
          } else if (evt.content) {
            fullReply += evt.content;
            updateTypingIndicator(fullReply);
            // CPU SAVER: re-rendering markdown + scrolling for EVERY single
            // token starves the same CPU that has to write the words.
            // Refresh the screen at most ~5 times per second instead.
            const now = Date.now();
            if (now - lastRender > 200) {
              lastRender = now;
              aiContentEl.innerHTML = renderMarkdown(normalizeAbbreviations(fullReply));
              scrollToBottom();
              feedStreamingSpeech();   // speak sentences as they complete
            }
          }
        } catch (e) { /* ignore bad lines */ }
      }
    }

    // Make sure the complete reply is on screen (throttle may have skipped
    // the last few tokens), then save it into the conversation.
    const cleanReply = normalizeAbbreviations(fullReply);
    aiContentEl.innerHTML = renderMarkdown(cleanReply);
    scrollToBottom();
    if (cleanReply.trim()) addBubbleActions(aiBubble, cleanReply);
    currentConv.messages.push({ role: 'assistant', content: cleanReply });
    // Auto-title the chat from the first user message.
    if (currentConv.messages.filter(m => m.role === 'user').length === 1) {
      currentConv.title = text.slice(0, 30);
    }
    await saveConversation(currentConv, loadConversations);

    // Streaming speech already covered the completed sentences - only the
    // final unfinished fragment (after the last period) is left to read.
    if (speakReplies && cleanReply.trim()) {
      const plain = stripMarkdownForSpeech(stripThinkBlocks(cleanReply));
      const { tail } = splitCompletedSentences(plain);
      if (tail.trim()) speakSentence(tail);
    }
  } catch (err) {
    if (err && err.name === 'AbortError') {
      // Stopped on purpose (Stop button / Esc): keep whatever arrived so far.
      const partialReply = normalizeAbbreviations(fullReply);
      aiContentEl.innerHTML = renderMarkdown(partialReply);
      if (partialReply.trim()) {
        currentConv.messages.push({ role: 'assistant', content: partialReply });
        addBubbleActions(aiBubble, partialReply);   // partial answer still usable
        await saveConversation(currentConv, loadConversations);
      }
    } else {
      aiContentEl.innerHTML = '⚠️ Error: ' + err.message;
    }
  } finally {
    isStreaming = false;
    typingIndicator.classList.add('hidden');
    typingLabel.textContent = 'AI is typing…';
    stopBtn.classList.add('hidden');
    activeStream = null;
  }
}

// ===========================================================================
//  STEP 4: Helpers for bubbles, markdown, scrolling
// ===========================================================================

// Create a chat bubble on screen. Returns the bubble element.
function addMessageBubble(role, content, isNew) {
  const div = document.createElement('div');
  div.className = 'msg ' + role;
  const label = role === 'user' ? 'You' : 'Assistant';
  div.innerHTML = `<div class="role">${label}</div><div class="content"></div>`;
  div.querySelector('.content').innerHTML = renderMarkdown(content);
  // Finished answers get Copy / Replay controls (streaming bubbles get them
  // added later, once the reply is complete).
  if (role === 'assistant' && String(content || '').trim()) {
    addBubbleActions(div, content);
  }
  messagesEl.appendChild(div);
  if (isNew) scrollToBottom();
  return div;
}

// Attach ⧉ Copy and 🔊 Replay buttons under an assistant answer.
// rawContent is the saved message text (may contain <think> blocks - those
// are stripped so you copy/hear only the actual answer).
function addBubbleActions(bubble, rawContent) {
  const clean = stripThinkBlocks(rawContent);

  const bar = document.createElement('div');
  bar.className = 'msg-actions';

  const copyBtn = document.createElement('button');
  copyBtn.className = 'action-btn';
  copyBtn.type = 'button';
  copyBtn.textContent = '⧉ Copy';
  copyBtn.title = 'Copy this answer';
  copyBtn.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(clean.trim());
      copyBtn.textContent = '✓ Copied';
    } catch (e) {
      copyBtn.textContent = '⚠ Failed';
    }
    setTimeout(() => { copyBtn.textContent = '⧉ Copy'; }, 1200);
  });

  const replayBtn = document.createElement('button');
  replayBtn.className = 'action-btn';
  replayBtn.type = 'button';
  replayBtn.textContent = '🔊 Replay';
  replayBtn.title = 'Read this answer aloud again';
  replayBtn.addEventListener('click', () => {
    if (!window.speechSynthesis || !clean.trim()) return;
    window.speechSynthesis.cancel();     // stop anything already playing
    ttsPending = 0;
    speakFullReply(clean);
  });
  if (!window.speechSynthesis) replayBtn.classList.add('hidden');

  bar.appendChild(copyBtn);
  bar.appendChild(replayBtn);
  bubble.appendChild(bar);
}

// Turn markdown (**, lists, code) into safe HTML using the local "marked" lib,
// then run it through DOMPurify to strip anything dangerous (scripts, event
// handlers). Even "our own" AI output can contain pasted/injected markup, so
// sanitizing is required to avoid XSS.
// Reasoning models' <think>…</think> blocks are removed so only the real
// answer shows in the bubble.
function stripThinkBlocks(text) {
  return String(text)
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/<think>[\s\S]*$/i, '');   // unclosed block = still reasoning now
}

// House style: dotted acronyms are written without periods - "U.S." becomes
// "US", "F.B.I." becomes "FBI", and so on. Applied to everything shown,
// spoken, copied, or saved.
function normalizeAbbreviations(text) {
  return String(text).replace(/\b(?:[A-Z]\.){2,}/g, (dotted) => dotted.replace(/\./g, ''));
}

function renderMarkdown(text) {
  if (!text) return '';
  const rawHtml = marked.parse(stripThinkBlocks(text));
  return DOMPurify.sanitize(rawHtml);
}

// While a reasoning model works, its output starts with <think>…</think>.
// Inside that block show "AI is reasoning…", otherwise "AI is typing…".
function updateTypingIndicator(reply) {
  const open = reply.lastIndexOf('<think>');
  const close = reply.lastIndexOf('</think>');
  typingLabel.textContent =
    (open !== -1 && open > close) ? 'AI is reasoning…' : 'AI is typing…';
}

function scrollToBottom() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

// ===========================================================================
//  STEP 5: Save a conversation to the server
// ===========================================================================
async function saveConversation(conv, after) {
  try {
    const res = await fetch('/api/conversations/' + conv.id, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(conv)
    });
    if (!res.ok) throw new Error('HTTP ' + res.status);
  } catch (err) {
    console.warn('Could not save conversation:', err);
  }
  if (after) after();
}

const DEFAULT_PERSONA = 'Qwen3 Deep Thinker';

async function newConversation() {
  // Start every new chat with the default persona's system prompt.
  const def = allPersonas.find(p => p.name === DEFAULT_PERSONA);
  const res = await fetch('/api/conversations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: 'New Chat',
      model: modelSelect.value,
      systemPrompt: def ? def.prompt : ''
    })
  });
  currentConv = await res.json();
  el('systemPromptInput').value = currentConv.systemPrompt || '';
  if (def) personaSelect.value = def.name;
  await loadConversations();
}

// ===========================================================================
//  STEP 6: Personas (saved AI personalities)
// ===========================================================================
async function loadPersonas() {
  try {
    const res = await fetch('/api/personas');
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    allPersonas = data.personas || []; // remember for the change handler below
    personaSelect.innerHTML = '';
    allPersonas.forEach(p => {
      const opt = document.createElement('option');
      opt.value = p.name; opt.textContent = p.name;
      personaSelect.appendChild(opt);
    });
  } catch (err) {
    allPersonas = [];
    console.warn('Could not load personas:', err);
  }
}

// When a persona is chosen, fill the system prompt box with its text.
// Attached ONCE here (not inside loadPersonas) so it doesn't stack up every
// time personas are reloaded.
personaSelect.addEventListener('change', () => {
  const p = allPersonas.find(x => x.name === personaSelect.value);
  if (p) el('systemPromptInput').value = p.prompt;
});

// ===========================================================================
//  STEP 7: Wire up all the buttons
// ===========================================================================
sendBtn.addEventListener('click', sendMessage);

// ---- Stop the AI mid-reply (button or Esc key) -----------------------------
// Aborting the fetch makes the browser drop the connection; the server then
// cancels its own request to Ollama, so no GPU time is wasted.
function stopGeneration() {
  if (!isStreaming || !activeStream) return;
  if (window.speechSynthesis) window.speechSynthesis.cancel();
  activeStream.abort();
}
stopBtn.addEventListener('click', stopGeneration);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') stopGeneration();
});

// Enter key sends, Shift+Enter makes a new line.
userInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(); }
});
// Auto-grow the text box as you type.
userInput.addEventListener('input', autoGrowInput);

el('newChatBtn').addEventListener('click', newConversation);

el('toggleSidebar').addEventListener('click', () => el('sidebar').classList.toggle('hidden'));

// ---- Fullscreen mode -------------------------------------------------------
// Tries the native Fullscreen API first (with old-browser prefixes), and if
// the browser refuses or lacks support, falls back to a CSS "pseudo
// fullscreen" that stretches the app over the whole viewport.
const fullscreenBtn = el('fullscreenBtn');

function isReallyFullscreen() {
  return Boolean(document.fullscreenElement || document.webkitFullscreenElement ||
                 document.mozFullScreenElement  || document.msFullscreenElement);
}
function isFauxFullscreen() {
  return document.documentElement.classList.contains('faux-fullscreen');
}
function updateFullscreenLabel() {
  const on = isReallyFullscreen() || isFauxFullscreen();
  fullscreenBtn.textContent = on ? '⤢ Exit Fullscreen' : '⛶ Fullscreen';
}
// Fallback mode: pure CSS, always allowed.
function setFauxFullscreen(on) {
  document.documentElement.classList.toggle('faux-fullscreen', on);
  updateFullscreenLabel();
}

// ---- Sidebar handling -------------------------------------------------------
// Fullscreen is for reading/chatting, so the sidebar slides away. Whatever
// state it had before is restored on exit.
let sidebarWasVisible = null;
function fullscreenSidebar(on) {
  const sidebar = el('sidebar');
  if (on) {
    if (sidebarWasVisible === null) {
      sidebarWasVisible = !sidebar.classList.contains('hidden');
    }
    sidebar.classList.add('hidden');
  } else if (sidebarWasVisible !== null) {
    sidebar.classList.toggle('hidden', !sidebarWasVisible);
    sidebarWasVisible = null;
  }
}

fullscreenBtn.addEventListener('click', () => {
  const rootEl = document.documentElement;
  if (isReallyFullscreen() || isFauxFullscreen()) {
    const exitFn = document.exitFullscreen || document.webkitExitFullscreen ||
                   document.mozCancelFullScreen || document.msExitFullscreen;
    setFauxFullscreen(false); // harmless if not in faux mode
    fullscreenSidebar(false);
    if (isReallyFullscreen() && exitFn) {
      try {
        const p = exitFn.call(document);
        if (p && p.catch) p.catch(err => console.warn('Exit fullscreen failed:', err));
      } catch (e) { /* ignore */ }
    }
    return;
  }
  // Enter: prefer the real API...
  fullscreenSidebar(true);
  const enterFn = rootEl.requestFullscreen || rootEl.webkitRequestFullscreen ||
                  rootEl.mozRequestFullScreen || rootEl.msRequestFullscreen;
  if (enterFn) {
    try {
      const p = enterFn.call(rootEl);
      if (p && p.catch) p.catch(err => {
        console.warn('Native fullscreen refused - using CSS fallback.', err);
        setFauxFullscreen(true);
      });
      return; // success or promise rejection handled above
    } catch (e) { /* fall through to faux */ }
  }
  setFauxFullscreen(true);
});

// Keep label in sync AND restore the sidebar when the user leaves real
// fullscreen with Esc or F11 (that path never passes through our button).
['fullscreenchange', 'webkitfullscreenchange', 'msfullscreenchange'].forEach(ev =>
  document.addEventListener(ev, () => {
    updateFullscreenLabel();
    if (!isReallyFullscreen()) fullscreenSidebar(false);
  }));

// In faux mode Esc must close it manually (the browser only does this for
// REAL fullscreen).
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && isFauxFullscreen() && !isReallyFullscreen()) {
    setFauxFullscreen(false);
    fullscreenSidebar(false);
  }
});

el('openSystemBtn').addEventListener('click', () => el('systemModal').classList.remove('hidden'));
el('closeSystemBtn').addEventListener('click', () => el('systemModal').classList.add('hidden'));

el('editPersonaBtn').addEventListener('click', () => {
  // Pre-fill the editor with the currently selected persona (if any).
  const name = personaSelect.value;
  el('personaNameInput').value = name || '';
  el('personaPromptInput').value = el('systemPromptInput').value || '';
  el('personaModal').classList.remove('hidden');
});
el('closePersonaBtn').addEventListener('click', () => el('personaModal').classList.add('hidden'));

el('savePersonaBtn').addEventListener('click', async () => {
  const name = el('personaNameInput').value.trim();
  const prompt = el('personaPromptInput').value;
  if (!name) { alert('Please give the persona a name.'); return; }
  await fetch('/api/personas', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, prompt })
  });
  await loadPersonas();
  personaSelect.value = name;
  el('systemPromptInput').value = prompt;
  el('personaModal').classList.add('hidden');
  alert('Persona saved!');
});

el('deletePersonaBtn').addEventListener('click', async () => {
  const name = el('personaNameInput').value.trim();
  if (!name) return;
  await fetch('/api/personas?name=' + encodeURIComponent(name), { method: 'DELETE' });
  await loadPersonas();
  el('personaModal').classList.add('hidden');
});

el('deleteChatBtn').addEventListener('click', async () => {
  if (!currentConv) return;
  if (!confirm('Delete this chat?')) return;
  await fetch('/api/conversations/' + currentConv.id, { method: 'DELETE' });
  currentConv = null;
  messagesEl.innerHTML = '';
  await loadConversations();
});

el('exportJsonBtn').addEventListener('click', () => {
  if (currentConv) window.open('/api/export/' + currentConv.id + '?format=json');
});
el('exportMdBtn').addEventListener('click', () => {
  if (currentConv) window.open('/api/export/' + currentConv.id + '?format=md');
});

// When the chosen model changes, remember it for the current chat.
modelSelect.addEventListener('change', () => {
  if (currentConv) { currentConv.model = modelSelect.value; saveConversation(currentConv); }
});

// ===========================================================================
//  STEP 7.5: Voice — talk to the AI with your mic 🎤, hear replies 🔊
//  Both features use the speech engines already inside your browser
//  (Chrome/Edge), so no downloads and no extra setup are needed.
// ===========================================================================

// ---- Text-to-speech: the AI speaks its answers out loud -------------------
let speakReplies = localStorage.getItem('speakReplies') === 'on';

function updateSpeakButton() {
  speakToggleBtn.textContent = speakReplies ? '🔊 Speak: On' : '🔈 Speak: Off';
  speakToggleBtn.classList.toggle('speaking-on', speakReplies);
}

speakToggleBtn.addEventListener('click', () => {
  speakReplies = !speakReplies;
  localStorage.setItem('speakReplies', speakReplies ? 'on' : 'off');
  if (!speakReplies && window.speechSynthesis) window.speechSynthesis.cancel();
  updateSpeakButton();
});

// Hide the button completely if this browser cannot speak.
if (!window.speechSynthesis) speakToggleBtn.classList.add('hidden');
updateSpeakButton();

// ---- Picking ONE consistent deep-male voice ---------------------------------
// We score every installed voice (preferring male ones), sort deterministically,
// and save the winner's name - so you get the exact same voice every session.
let bestVoice = null;
const VOICE_CACHE_KEY = 'preferredVoiceName';
function pickBestVoice() {
  const voices = window.speechSynthesis.getVoices();
  if (!voices.length) return;
  const MALE   = /\b(guy|brian|christopher|eric|davis|andrew|roger|thomas|george|daniel|alex|james|ryan|william|fred|ralph|david|mark|male|man)\b/;
  const FEMALE = /\b(aria|jenny|zira|hazel|susan|michelle|emma|ava|sonia|libby|natasha|ana|sara|female|woman)\b/;
  const score = (v) => {
    let s = 0;
    const n = v.name.toLowerCase();
    if (/natural/.test(n)) s += 100;          // Windows neural voices sound most real
    if (/neural|online/.test(n)) s += 60;
    if (/google/.test(n)) s += 40;
    if (FEMALE.test(n)) s -= 200;             // hard skip: we want a male voice
    else if (MALE.test(n)) s += 150;
    if (/^en(-|_)?(us|gb)/i.test(v.lang)) s += 20; else if (/^en/i.test(v.lang)) s += 10;
    return s;
  };
  // Deterministic order (score, then name): same PC -> same voice, always.
  const ranked = voices.slice().sort((a, b) => (score(b) - score(a)) || a.name.localeCompare(b.name));
  // Reuse the previously saved voice while it still exists (consistency).
  const saved = localStorage.getItem(VOICE_CACHE_KEY);
  bestVoice = (saved && voices.find(v => v.name === saved)) || ranked[0] || null;
  if (bestVoice && bestVoice.name !== saved) localStorage.setItem(VOICE_CACHE_KEY, bestVoice.name);
}
pickBestVoice(); // voices load asynchronously; run now and again when ready
if (window.speechSynthesis) window.speechSynthesis.onvoiceschanged = pickBestVoice;

// How many spoken pieces are still queued/playing right now.
let ttsPending = 0;
// True while the computer's own voice is (or may still be) audible.
function ttsBusy() {
  return !!(window.speechSynthesis &&
    (window.speechSynthesis.speaking || window.speechSynthesis.pending || ttsPending > 0));
}

const clampNum = (x, lo, hi) => Math.min(hi, Math.max(lo, x));

// Start reading a reply aloud once this many sentences have streamed in.
const TTS_START_SENTENCES = 4;

// Splits text into COMPLETE sentences only. Anything after the last sentence
// mark is returned separately as "tail" (it may still be growing mid-stream).
function splitCompletedSentences(text) {
  const s = String(text || '');
  const matches = s.match(/[^.!?]+[.!?]+["')\]]*\s*/g) || [];
  let covered = 0;
  matches.forEach(m => { covered += m.length; });
  return { sentences: matches.map(x => x.trim()), tail: s.slice(covered) };
}

// Reads a whole FINISHED reply: splits it into sentences and queues them
// back-to-back, so playback is continuous from the first word to the last.
function speakFullReply(text) {
  if (!window.speechSynthesis || !text.trim()) return;
  window.speechSynthesis.cancel();   // make sure nothing stale is queued
  ttsPending = 0;
  const plain = stripMarkdownForSpeech(text);
  const sentences = plain.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+\S+$/g) || [plain];
  sentences.forEach(s => speakSentence(s));
}

// Speaks ONE sentence with the calm deep delivery.
function speakSentence(rawPiece) {
  if (!window.speechSynthesis) return;
  const s = stripMarkdownForSpeech(rawPiece).trim();
  if (!s || !s.replace(/[^A-Za-z0-9]/g, '')) return; // skip pure symbols/whitespace
  const u = new SpeechSynthesisUtterance(s);
  if (bestVoice) { u.voice = bestVoice; u.lang = bestVoice.lang; }

  // Calm, deep, steady narration - only gentle shading from punctuation,
  // so it sounds like a real person quietly talking, not an actor.
  const asking   = /\?/.test(s);                     // slight lift on questions
  const trailing = /(\.\.\.|…)$/.test(s);            // tiny slow-down for suspense

  let pitch = 0.85, rate = 0.96;
  if (asking)   { pitch += 0.05; }
  if (trailing) { rate -= 0.06; }
  if (s.length > 180) rate -= 0.04;                  // long lines relax a bit

  // Whisper-level variation only - enough to stay organic, never theatrical.
  u.pitch = clampNum(pitch + (Math.random() - 0.5) * 0.02, 0, 2);
  u.rate  = clampNum(rate  + (Math.random() - 0.5) * 0.015, 0.1, 10);
  u.volume = 1;
  ttsPending++;
  const done = () => { ttsPending = Math.max(0, ttsPending - 1); };
  u.onend = done;
  u.onerror = done;
  window.speechSynthesis.speak(u);
}

// Markdown is full of symbols (** ## ```) that sound terrible when read
// aloud. This turns the reply into clean plain words for the speaker.
function stripMarkdownForSpeech(md) {
  return String(md)
    .replace(/<think>[\s\S]*?(<\/think>|$)/gi, ' ') // never read thinking aloud
    .replace(/```[\s\S]*?```/g, ' (code block) ')   // drop whole code blocks
    .replace(/`([^`]+)`/g, '$1')                    // unwrap inline code
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')          // images -> nothing
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')        // [text](url) -> text
    .replace(/https?:\/\/\S+/g, ' ')                // bare links -> nothing
    .replace(/^\s*#{1,6}\s*/gm, '')                 // heading marks
    .replace(/(\*\*|__|\*|_|~~)/g, '')              // bold/italic/strike marks
    .replace(/^\s*>\s?/gm, '')                      // quote marks
    .replace(/^\s*[-*+]\s+/gm, ', ')                // list items -> commas
    .replace(/\|/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

// ---- Speech-to-text: talk to the AI with your mic 🎤 ------------------------
// Uses your browser's speech recognition (Chrome/Edge), which is FAR more
// accurate than Windows' offline engine. Words appear live in the typing box;
// a few seconds of silence finishes it automatically, and you can always
// edit the text before pressing Enter / Send.
if ('webkitSpeechRecognition' in window || 'SpeechRecognition' in window) {
  const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  let recognition = null;
  let listening = false;
  let finishing = false;   // guards against double stop
  let finalText = '';      // words the recognizer has confirmed so far
  let stopTimer = null;
  const SILENCE_LIMIT_MS = 2500;   // quiet time after which we finish for you

  function clearStopTimer() {
    if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; }
  }

  // Every recognized word resets this timer; only REAL silence lets it fire.
  function armSilenceTimer() {
    clearStopTimer();
    stopTimer = setTimeout(() => {
      if (listening && !finishing) { finishing = true; finishListening(); }
    }, SILENCE_LIMIT_MS);
  }

  function startListening() {
    recognition = new Recognition();
    recognition.lang = 'en-US';
    recognition.interimResults = true;   // show words as they are recognized
    recognition.continuous = true;       // keep going across sentences/pauses
    finalText = '';
    finishing = false;

    recognition.onresult = (event) => {
      let interim = '';
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const t = event.results[i][0].transcript;
        if (event.results[i].isFinal) finalText += t + ' ';
        else interim += t;
      }
      userInput.value = (finalText + interim).trim();
      autoGrowInput();
      armSilenceTimer();               // heard something -> restart patience
    };

    // Chrome ends sessions on its own now and then; restart while listening.
    recognition.onend = () => {
      if (listening && !finishing) { try { recognition.start(); } catch (e) {} }
    };

    recognition.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        alert('Microphone blocked. Allow microphone access for this page (icon near the address bar), then click the mic again.');
        clearStopTimer();
        listening = false;
        micBtn.classList.remove('listening');
      }
      // 'no-speech' and friends are harmless - the silence timer decides.
    };

    listening = true;
    micBtn.classList.add('listening');
    userInput.value = '';
    userInput.placeholder = 'Listening… pauses are fine; it finishes on its own, then you can edit.';
    try { recognition.start(); } catch (e) {}
  }

  // Stop capturing. The transcript stays in the typing box for REVIEW -
  // nothing is sent until you confirm with Enter or the Send button.
  function finishListening() {
    clearStopTimer();
    listening = false;
    micBtn.classList.remove('listening');
    try { recognition.stop(); } catch (e) {}  // flushes any last pending words
    userInput.placeholder = 'Type your message… (Enter to send, Shift+Enter for new line)';
    userInput.focus();
  }

  micBtn.addEventListener('click', () => {
    if (isStreaming) return;                 // wait for the current reply

    if (listening) { finishing = true; finishListening(); return; }

    // If the AI's voice is still playing, stop it and WAIT until the speaker
    // is truly silent before listening - otherwise the mic transcribes the
    // computer's own answer as if you had said it.
    if (ttsBusy()) {
      window.speechSynthesis.cancel();
      ttsPending = 0;
      userInput.value = '';
      userInput.placeholder = 'Waiting for the answer to stop speaking…';
      const waitForSilence = setInterval(() => {
        if (window.speechSynthesis.speaking || window.speechSynthesis.pending) return;
        clearInterval(waitForSilence);
        setTimeout(startListening, 350);     // small buffer after the last word
      }, 250);
      return;
    }

    startListening();
  });
} else {
  // Browser without speech recognition support: hide the mic.
  micBtn.classList.add('hidden');
}

// Small helper shared with the typing box: grow/shrink as text changes.
function autoGrowInput() {
  userInput.style.height = 'auto';
  userInput.style.height = Math.min(userInput.scrollHeight, 200) + 'px';
}

// ===========================================================================
//  STEP 8: Start everything when the page loads
// ===========================================================================
(async function init() {
  await loadPersonas();
  await loadModels();
  await newConversation();      // start with a fresh chat
  await loadConversations();
  userInput.focus();
})();
