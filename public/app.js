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
  const res = await fetch('/api/conversations');
  const data = await res.json();
  renderConversationList(data.conversations);
}

function renderConversationList(convs) {
  conversationList.innerHTML = '';
  convs.forEach(conv => {
    const item = document.createElement('div');
    item.className = 'conv-item' + (currentConv && currentConv.id === conv.id ? ' active' : '');
    item.innerHTML = `<span class="conv-title">${escapeHtml(conv.title)}</span>`;

    // Click the row -> open that conversation.
    item.addEventListener('click', () => openConversation(conv.id));

    // A tiny "rename" button.
    const rename = document.createElement('button');
    rename.className = 'conv-rename';
    rename.textContent = '✎';
    rename.title = 'Rename';
    rename.addEventListener('click', (e) => {
      e.stopPropagation();
      const newTitle = prompt('Rename chat to:', conv.title);
      if (newTitle) {
        conv.title = newTitle;
        // Re-fetch the full list so the sidebar stays correct (no data loss).
        saveConversation(conv, loadConversations);
      }
    });
    item.appendChild(rename);
    conversationList.appendChild(item);
  });
}

async function openConversation(id) {
  const res = await fetch('/api/conversations');
  const data = await res.json();
  currentConv = data.conversations.find(c => c.id === id);
  if (!currentConv) return;

  // Put its settings into the UI.
  modelSelect.value = currentConv.model || modelSelect.value;
  el('systemPromptInput').value = currentConv.systemPrompt || '';
  renderMessages();
  loadConversations(); // refresh highlight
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

  isStreaming = true;
  typingIndicator.classList.remove('hidden');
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
            aiContentEl.innerHTML = renderMarkdown(fullReply);
          } else if (evt.content) {
            fullReply += evt.content;
            // CPU SAVER: re-rendering markdown + scrolling for EVERY single
            // token starves the same CPU that has to write the words.
            // Refresh the screen at most ~5 times per second instead.
            const now = Date.now();
            if (now - lastRender > 200) {
              lastRender = now;
              aiContentEl.innerHTML = renderMarkdown(fullReply);
              scrollToBottom();
            }
          }
        } catch (e) { /* ignore bad lines */ }
      }
    }

    // Make sure the complete reply is on screen (throttle may have skipped
    // the last few tokens), then save it into the conversation.
    aiContentEl.innerHTML = renderMarkdown(fullReply);
    scrollToBottom();
    currentConv.messages.push({ role: 'assistant', content: fullReply });
    // Auto-title the chat from the first user message.
    if (currentConv.messages.filter(m => m.role === 'user').length === 1) {
      currentConv.title = text.slice(0, 30);
    }
    await saveConversation(currentConv, loadConversations);

    // Speak the finished reply - only AFTER typing is fully done, so the
    // narration runs start-to-finish without any hitches.
    if (speakReplies && fullReply.trim()) speakFullReply(fullReply);
  } catch (err) {
    if (err && err.name === 'AbortError') {
      // Stopped on purpose (Stop button / Esc): keep whatever arrived so far.
      aiContentEl.innerHTML = renderMarkdown(fullReply);
      if (fullReply.trim()) {
        currentConv.messages.push({ role: 'assistant', content: fullReply });
        await saveConversation(currentConv, loadConversations);
      }
    } else {
      aiContentEl.innerHTML = '⚠️ Error: ' + err.message;
    }
  } finally {
    isStreaming = false;
    typingIndicator.classList.add('hidden');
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
  messagesEl.appendChild(div);
  if (isNew) scrollToBottom();
  return div;
}

// Turn markdown (**, lists, code) into safe HTML using the local "marked" lib,
// then run it through DOMPurify to strip anything dangerous (scripts, event
// handlers). Even "our own" AI output can contain pasted/injected markup, so
// sanitizing is required to avoid XSS.
function renderMarkdown(text) {
  if (!text) return '';
  const rawHtml = marked.parse(text);
  return DOMPurify.sanitize(rawHtml);
}

// Stop text from "escaping" the page when we show plain titles.
function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, s => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[s]
  ));
}

function scrollToBottom() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

// ===========================================================================
//  STEP 5: Save a conversation to the server
// ===========================================================================
async function saveConversation(conv, after) {
  await fetch('/api/conversations/' + conv.id, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(conv)
  });
  if (after) after();
}

const DEFAULT_PERSONA = 'Conspiracy Theorist';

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
  const res = await fetch('/api/personas');
  const data = await res.json();
  allPersonas = data.personas; // remember for the change handler below
  personaSelect.innerHTML = '';
  allPersonas.forEach(p => {
    const opt = document.createElement('option');
    opt.value = p.name; opt.textContent = p.name;
    personaSelect.appendChild(opt);
  });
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

// ---- Speech-to-text: 100% OFFLINE voice input ------------------------------
// The browser records your voice into a small WAV file, and OUR OWN server
// transcribes it using Windows' built-in speech engine. No internet needed.
if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
  let mediaStream = null, audioCtx = null, sourceNode = null, processorNode = null;
  let recordedChunks = [], recSampleRate = 16000;
  let listening = false;
  let finishing = false;   // true once a submit has been triggered (no doubles)

  // Turns raw microphone samples into a proper 16-bit WAV file.
  function encodeWav(samples, sampleRate) {
    const buffer = new ArrayBuffer(44 + samples.length * 2);
    const view = new DataView(buffer);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
    writeStr(0, 'RIFF'); view.setUint32(4, 36 + samples.length * 2, true); writeStr(8, 'WAVE');
    writeStr(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true);
    view.setUint16(22, 1, true); view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
    writeStr(36, 'data'); view.setUint32(40, samples.length * 2, true);
    let off = 44;
    for (let i = 0; i < samples.length; i++, off += 2) {
      const s = Math.max(-1, Math.min(1, samples[i]));
      view.setInt16(off, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
    }
    return new Blob([view], { type: 'audio/wav' });
  }

  async function startListening() {
    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true }
      });
    } catch (e) {
      alert('Microphone blocked. Allow microphone access for this page (icon near the address bar), then click the mic again.');
      return;
    }
    audioCtx = new AudioContext({ sampleRate: 16000 });
    recSampleRate = audioCtx.sampleRate;
    sourceNode = audioCtx.createMediaStreamSource(mediaStream);
    processorNode = audioCtx.createScriptProcessor(4096, 1, 1);
    recordedChunks = [];
    finishing = false;

    // PATIENT LISTENING: keep recording through short pauses so every
    // instruction is captured. Only when you've said something and then
    // stayed quiet for a few seconds does it finish by itself and submit.
    let heardSpeech = false;       // captured actual sound yet?
    let silenceMs = 0;             // how long the room has been quiet
    const SILENCE_LIMIT_MS = 3000; // patience between/after instructions
    const QUIET_LEVEL = 0.01;      // RMS below this counts as silence

    processorNode.onaudioprocess = (e) => {
      const ch = e.inputBuffer.getChannelData(0);
      recordedChunks.push(new Float32Array(ch));

      // Measure how loud this chunk is.
      let sum = 0;
      for (let i = 0; i < ch.length; i++) sum += ch[i] * ch[i];
      const rms = Math.sqrt(sum / ch.length);

      if (rms > QUIET_LEVEL) {
        heardSpeech = true;
        silenceMs = 0;             // you're talking - reset the patience timer
      } else if (heardSpeech) {
        silenceMs += (ch.length / recSampleRate) * 1000; // chunk length in ms
        if (silenceMs >= SILENCE_LIMIT_MS && listening && !finishing) {
          finishing = true;        // quiet long enough -> you must be done
          stopListeningAndTranscribe();
        }
      }
    };

    sourceNode.connect(processorNode);
    processorNode.connect(audioCtx.destination); // keeps older Chrome recording
    listening = true;
    micBtn.classList.add('listening');
    userInput.value = '';
    userInput.placeholder = 'Listening… take your time; it sends itself shortly after you finish (or click 🎤 to send now).';
  }

  async function stopListeningAndTranscribe() {
    listening = false;
    micBtn.classList.remove('listening');
    const chunks = recordedChunks, rate = recSampleRate;
    try { processorNode.disconnect(); } catch (e) {}
    try { sourceNode.disconnect(); } catch (e) {}
    try { await audioCtx.close(); } catch (e) {}
    try { mediaStream.getTracks().forEach(t => t.stop()); } catch (e) {}

    userInput.placeholder = 'Transcribing offline…';
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const merged = new Float32Array(total);
    chunks.reduce((off, c) => { merged.set(c, off); return off + c.length; }, 0);

    if (total < rate * 0.4) {          // less than half a second of audio
      statusText.textContent = 'Mic heard nothing — try again';
      userInput.placeholder = 'Type your message… (Enter to send, Shift+Enter for new line)';
      return;
    }

    try {
      const res = await fetch('/api/transcribe', {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: encodeWav(merged, rate)
      });
      const data = await res.json();
      if (data.text && data.text.trim()) {
        userInput.value = data.text.trim();
        sendMessage();                 // hands-free, like before
      } else if (data.error) {
        statusText.textContent = data.error;
      } else {
        statusText.textContent = 'Mic heard nothing — try again';
      }
    } catch (e) {
      statusText.textContent = 'Transcription error: ' + e.message;
    }
    userInput.placeholder = 'Type your message… (Enter to send, Shift+Enter for new line)';
  }

  micBtn.addEventListener('click', () => {
    if (isStreaming) return;                 // wait for the current reply

    if (listening) { finishing = true; stopListeningAndTranscribe(); return; }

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
  // Browser without microphone capture support: hide the mic.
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
