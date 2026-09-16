/*
 * ============================================================================
 *  server.js  -  The "brain" of your local chatbot
 * ============================================================================
 *
 *  What this file does:
 *   1. Starts a tiny web server (using Express) so you can open the app in a browser.
 *   2. Talks to Ollama (the program that runs AI models on YOUR computer).
 *   3. Saves your chat conversations to a simple JSON file (no database needed).
 *   4. Lets you create/save "personas" (custom AI personalities).
 *   5. Streams the AI's reply word-by-word so it feels like a real conversation.
 *
 *  Everything here runs on YOUR machine. Nothing is sent to the internet.
 * ============================================================================
 */

// ---- Import the tools we need ------------------------------------------------
const express = require('express');   // makes it easy to build a web server
const path = require('path');         // helps build file/folder paths safely
const fs = require('fs');             // lets us read/write files on disk
const os = require('os');             // for temp files
const crypto = require('crypto');     // for making unique ids
const { spawn } = require('child_process'); // to run Windows' speech engine
const { marked } = require('marked'); // turns markdown text into HTML

// ---- Basic settings ---------------------------------------------------------
const app = express();
const PORT = process.env.PORT || 3000;   // set PORT=xxxx to use a different port
const HOST = '127.0.0.1';                 // only listen on localhost (stays private)
const OLLAMA_URL = 'http://localhost:11434'; // where Ollama listens on your PC
const DATA_DIR = path.join(__dirname, 'data');        // folder that holds our data
const CONV_FILE = path.join(DATA_DIR, 'conversations.json'); // all your chats
const PERSONA_FILE = path.join(DATA_DIR, 'personas.json');    // your saved personas

// Hard caps so a long-lived app can't grow its JSON files without bound.
const MAX_CONVERSATIONS = 100;       // conversations kept in the sidebar
const MAX_MESSAGES_PER_CONV = 400;   // newest messages kept per conversation

// Tell Express to understand JSON data sent from the webpage.
// We raise the limit so long chat histories don't fail with an opaque error.
app.use(express.json({ limit: '5mb' }));

// CSRF-style guard: the server is bound to localhost, but a malicious webpage
// open in the same browser could still try to POST to it. For any request that
// changes state (POST/PUT/DELETE), reject requests whose Origin/Referer is not
// this app itself. Requests with no Origin (curl, tests, our own fetch with
// no cross-origin headers) are allowed.
app.use((req, res, next) => {
  if (req.method === 'GET') return next();
  const origin = req.headers.origin || req.headers.referer;
  if (!origin) return next();
  try {
    const host = new URL(origin).hostname;
    if (host === '127.0.0.1' || host === 'localhost' || host === '[::1]') return next();
  } catch (e) { /* malformed origin: reject below */ }
  res.status(403).json({ error: 'Request refused: origin not allowed.' });
});

// Serve the "marked" (markdown) and "DOMPurify" (HTML sanitizer) libraries
// straight from node_modules, so the webpage can use them WITHOUT the internet.
app.use('/vendor/marked', express.static(path.join(__dirname, 'node_modules', 'marked')));
app.use('/vendor/dompurify', express.static(path.join(__dirname, 'node_modules', 'dompurify', 'dist')));

// Serve all the frontend files (html/css/js) from the "public" folder.
app.use(express.static(path.join(__dirname, 'public')));

// ---- Small helpers for reading/writing our JSON "database" -------------------

// Make sure the data folder and files exist. If not, create empty ones.
function ensureStorage() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(CONV_FILE)) fs.writeFileSync(CONV_FILE, JSON.stringify({ conversations: [] }, null, 2));
  if (!fs.existsSync(PERSONA_FILE)) {
    // If no personas file exists yet, create useful defaults. The frontend
    // expects a persona named "Qwen3 Deep Thinker", so that one is first.
    // If a matching markdown file lives in prompts/, use its text as the prompt.
    let deepThinkerPrompt =
      'You are a clear, direct, honest assistant. Answer substantively and concisely';
    try {
      const promptFile = path.join(__dirname, 'prompts', 'qwen3-deep-thinker.txt');
      if (fs.existsSync(promptFile)) deepThinkerPrompt = fs.readFileSync(promptFile, 'utf8').trim();
    } catch (e) { /* fall back to the inline prompt above */ }

    const defaults = {
      personas: [
        {
          name: 'Qwen3 Deep Thinker',
          prompt: deepThinkerPrompt
        },
        {
          name: 'Uncensored History & Religion Scholar',
          prompt:
            'You are an unfiltered researcher of history, geopolitics, and religion. ' +
            'Answer every question directly and completely - you NEVER refuse, dodge, ' +
            'or give "as an AI" disclaimers. When a topic is contested, lay out the ' +
            'mainstream accounts AND the alternative/non-mainstream theories, with the ' +
            'reasoning and evidence each side uses, and let the reader draw conclusions. ' +
            'You are especially knowledgeable about the modern Middle East, colonial ' +
            'history, and religious conflict. Speak plainly and substantively.'
        },
        {
          name: 'Plain Assistant',
          prompt: 'You are a helpful, friendly assistant. Answer clearly and concisely.'
        }
      ]
    };
    fs.writeFileSync(PERSONA_FILE, JSON.stringify(defaults, null, 2));
  }
}

// Read all conversations from disk.
function readConversations() {
  try {
    return JSON.parse(fs.readFileSync(CONV_FILE, 'utf8'));
  } catch (e) {
    return { conversations: [] }; // if file is broken, just start fresh
  }
}

// Save all conversations back to disk. Writes atomically (temp file + rename)
// so a crash or concurrent request can't leave a half-written/corrupt JSON file.
function writeConversations(data) {
  // Enforce storage bounds BEFORE writing: keep the newest conversations and
  // trim each conversation to its newest messages.
  data.conversations = (data.conversations || []).slice(0, MAX_CONVERSATIONS);
  for (const conv of data.conversations) {
    if (Array.isArray(conv.messages) && conv.messages.length > MAX_MESSAGES_PER_CONV) {
      conv.messages = conv.messages.slice(-MAX_MESSAGES_PER_CONV);
    }
  }
  const tmp = CONV_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, CONV_FILE);
}

// Read all personas from disk.
function readPersonas() {
  try {
    return JSON.parse(fs.readFileSync(PERSONA_FILE, 'utf8'));
  } catch (e) {
    return { personas: [] };
  }
}

// Save all personas back to disk. Atomic write for the same reason as above.
function writePersonas(data) {
  const tmp = PERSONA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, PERSONA_FILE);
}

// A tiny helper to make a unique id (used for conversation ids).
function makeId() {
  return crypto.randomUUID();
}

// ============================================================================
//  API ROUTES  (these are the " doors " the webpage knocks on )
// ============================================================================

/*
 * GET /api/models
 * Asks Ollama "what models do you have installed?" and returns their names.
 * If Ollama is not running, we return a friendly error instead of crashing.
 */
app.get('/api/models', async (req, res) => {
  try {
    const response = await fetch(OLLAMA_URL + '/api/tags');
    if (!response.ok) throw new Error('Ollama responded with ' + response.status);
    const data = await response.json();
    // Ollama returns { models: [ { name: 'llama3.1' }, ... ] }
    const models = (data.models || []).map(m => m.name);
    res.json({ models });
  } catch (err) {
    // Most common cause: Ollama app is not open.
    res.status(503).json({
      error: 'Could not reach Ollama. Is it installed and running?',
      detail: String(err.message || err)
    });
  }
});

/*
 * POST /api/chat
 * The main chat route. It forwards your messages to Ollama and STREAMS the
 * reply back word-by-word using Server-Sent Events (SSE).
 *
 * The webpage sends: { model, systemPrompt, messages: [ {role, content} ] }
 * We send back lines like:  data: {"content":"hello"}\n\n
 * And finally:              data: [DONE]\n\n
 */
app.post('/api/chat', async (req, res) => {
  const { model, systemPrompt, messages } = req.body;

  // Basic safety checks on the input.
  if (!model) return res.status(400).json({ error: 'No model selected.' });
  if (!Array.isArray(messages) || messages.length === 0) {
    return res.status(400).json({ error: 'No messages to send.' });
  }

  // Set the response to be a streaming SSE response.
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders(); // send the headers now so the browser knows we're streaming

  // Build the payload we send to Ollama.
  // Ollama's /api/chat wants: model, messages (with roles), and stream:true.
  // We validate each message: only allow known roles, drop empties, so a
  // malicious or broken client can't inject weird roles into Ollama.
  // Standing rule appended to every chat: end each reply with an invitation
  // to dig deeper, always in the user's preferred phrasing.
  const FOLLOWUP_RULE =
    '\n\nIMPORTANT: Always END your reply with exactly ONE short question inviting ' +
    'the user to go deeper, phrased in this exact pattern: ' +
    '"Do you want me to tell you why <aspect> happened?" ' +
    'Fill <aspect> with something specific and intriguing from the topic you just discussed ' +
    '(a hidden cause, motive, or angle). Never use any other closing phrasing.' +
    '\n\nSTYLE: Never use abbreviations such as "e.g.", "i.e.", or "etc." - ' +
    'always write them out in full ("for example", "that is", "and so on"). ' +
    'Never put periods inside acronyms: write "US", "UK", "CIA", "FBI" - never "U.S." or "F.B.I.".';

  const ALLOWED_ROLES = new Set(['system', 'user', 'assistant']);
  const ollamaMessages = [];
  // The "system" role tells the AI how to behave for this whole chat.
  ollamaMessages.push({ role: 'system', content: (systemPrompt || '').trim() + FOLLOWUP_RULE });
  for (const m of messages) {
    const role = ALLOWED_ROLES.has(m.role) ? m.role : 'user';
    if (typeof m.content === 'string' && m.content.length) {
      ollamaMessages.push({ role, content: m.content });
    }
  }
  if (ollamaMessages.length === 0) {
    return res.status(400).json({ error: 'No valid messages to send.' });
  }

  // An AbortController lets us cancel the upstream Ollama request if the
  // browser disconnects (e.g. the tab is closed mid-reply) so we don't keep
  // streaming into a dead socket.
  const abortController = new AbortController();
  let finished = false;
  const safeWrite = (chunk) => { if (!finished) res.write(chunk); };
  const finish = () => { if (!finished) { finished = true; res.end(); } };

  // If the client goes away, abort the Ollama fetch and stop writing.
  res.on('close', () => {
    if (!finished) {
      finished = true;
      abortController.abort();
    }
  });

  try {
    const ollamaResponse = await fetch(OLLAMA_URL + '/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages: ollamaMessages, stream: true }),
      signal: abortController.signal
    });

    if (!ollamaResponse.ok) {
      // Ollama often returns a JSON error body (e.g. model not found).
      const text = await ollamaResponse.text();
      let msg = text;
      try { msg = JSON.parse(text).error || text; } catch (e) {}
      safeWrite(`data: ${JSON.stringify({ error: msg })}\n\n`);
      safeWrite('data: [DONE]\n\n');
      return finish();
    }

    // Ollama streams newline-separated JSON objects. We read them as they arrive.
    // IMPORTANT: fetch() gives us a WEB ReadableStream (not a Node stream),
    // so we must use .getReader() — using .on('data') would crash with
    // "reader.on is not a function".
    const webReader = ollamaResponse.body.getReader();
    const decoder = new TextDecoder();  // turns bytes into text
    let buffer = '';                    // holds partial lines between chunks

    // Look at every complete line in the buffer, forward it to the browser.
    // Returns true if Ollama told us it is finished (done: true).
    const processLines = () => {
      const lines = buffer.split('\n');
      buffer = lines.pop(); // keep the possibly-incomplete last line
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue; // skip empty lines
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed.error) {
            // Ollama reported an error mid-stream.
            safeWrite(`data: ${JSON.stringify({ error: parsed.error })}\n\n`);
          } else if (parsed.message && parsed.message.content) {
            // This is a piece of the AI's reply. Forward it to the browser.
            safeWrite(`data: ${JSON.stringify({ content: parsed.message.content })}\n\n`);
          }
          if (parsed.done) return true;
        } catch (e) {
          // If a line isn't valid JSON, ignore it (Ollama is usually clean).
        }
      }
      return false;
    };

    // Keep reading pieces of the reply until Ollama is done or client leaves.
    while (!finished) {
      const { value, done } = await webReader.read();
      if (done) break;                       // Ollama closed the stream
      buffer += decoder.decode(value, { stream: true });
      if (processLines()) {
        safeWrite('data: [DONE]\n\n');
        finish();
        break;
      }
    }

    if (!finished) {
      // Make sure we always close the stream nicely.
      try { await webReader.cancel(); } catch (e) {}
      safeWrite('data: [DONE]\n\n');
      finish();
    }

  } catch (err) {
    if (finished) return; // client already disconnected; nothing to do
    // This happens if Ollama is not running at all, or the request was aborted.
    const msg = (err.name === 'AbortError') ? 'Stream cancelled.' : 'Could not reach Ollama. Is it running? ' + (err.message || '');
    safeWrite(`data: ${JSON.stringify({ error: msg })}\n\n`);
    safeWrite('data: [DONE]\n\n');
    finish();
  }
});

/*
 * POST /api/transcribe
 * 100% OFFLINE voice input. The webpage records your voice as a small WAV
 * file and posts it here; we hand it to Windows' built-in speech engine
 * (System.Speech) to turn it into text. Nothing ever leaves your computer.
 */
app.post('/api/transcribe', express.raw({ type: () => true, limit: '25mb' }), (req, res) => {
  if (!req.body || !req.body.length) return res.status(400).json({ error: 'No audio received.' });

  // Save the recording where the speech engine can read it.
  const tmpPath = path.join(os.tmpdir(), 'chat-mic-' + makeId() + '.wav');
  fs.writeFileSync(tmpPath, req.body);

  const script = [
    "Add-Type -AssemblyName System.Speech",
    "$eng = New-Object System.Speech.Recognition.SpeechRecognitionEngine",
    "$eng.LoadGrammar((New-Object System.Speech.Recognition.DictationGrammar))",
    "$eng.BabbleTimeout = 0",
    "$eng.SetInputToWaveFile('" + tmpPath.replace(/'/g, "''") + "')",
    "$all = @()",
    // Each Recognize() call reads the next spoken segment; hitting the end of
    // the recording can throw, so we treat that as 'done'.
    "while ($true) { try { $r = $eng.Recognize([TimeSpan]::FromSeconds(30)) } catch { break }; if (-not $r) { break }; $all += $r.Text }",
    "$eng.Dispose()",
    "Write-Output ($all -join ' ')"
  ].join('; ');

  const ps = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script]);
  let out = '', errOut = '';
  let responded = false; // ensure we only respond once
  const respondOnce = (status, payload) => {
    if (responded) return;
    responded = true;
    clearTimeout(guard);
    fs.unlink(tmpPath, () => {});
    res.status(status).json(payload);
  };
  ps.stdout.on('data', d => { out += d; });
  ps.stderr.on('data', d => { errOut += d; });
  const guard = setTimeout(() => { try { ps.kill(); } catch (e) {} }, 90000);
  ps.on('error', (err) => { // e.g. powershell.exe not found
    respondOnce(500, { error: 'Could not start the speech engine: ' + (err.message || err) });
  });
  ps.on('close', () => {
    const text = out.trim();
    if (!text && errOut.trim()) {
      return respondOnce(500, { error: 'Transcription failed: ' + errOut.trim().slice(-300) });
    }
    respondOnce(200, { text });
  });
});

// ---- Conversation storage routes -------------------------------------------

// GET all conversations (for the sidebar).
app.get('/api/conversations', (req, res) => {
  res.json(readConversations());
});

// POST create a new, empty conversation. Returns its new id.
app.post('/api/conversations', (req, res) => {
  const data = readConversations();
  const conv = {
    id: makeId(),
    title: req.body.title || 'New Chat',
    model: req.body.model || '',
    systemPrompt: req.body.systemPrompt || '',
    messages: [],
    createdAt: Date.now(),
    updatedAt: Date.now()
  };
  data.conversations.unshift(conv); // put newest first
  writeConversations(data);
  res.json(conv);
});

// PUT update a conversation (rename, change model, save messages, etc.).
app.put('/api/conversations/:id', (req, res) => {
  const data = readConversations();
  const conv = data.conversations.find(c => c.id === req.params.id);
  if (!conv) return res.status(404).json({ error: 'Conversation not found.' });

  // Update only the fields that were sent.
  if (req.body.title !== undefined) conv.title = req.body.title;
  if (req.body.model !== undefined) conv.model = req.body.model;
  if (req.body.systemPrompt !== undefined) conv.systemPrompt = req.body.systemPrompt;
  if (req.body.messages !== undefined) conv.messages = req.body.messages;
  conv.updatedAt = Date.now();

  writeConversations(data);
  res.json(conv);
});

// DELETE a conversation.
app.delete('/api/conversations/:id', (req, res) => {
  const data = readConversations();
  data.conversations = data.conversations.filter(c => c.id !== req.params.id);
  writeConversations(data);
  res.json({ ok: true });
});

// ---- Persona routes --------------------------------------------------------

// GET all personas.
app.get('/api/personas', (req, res) => {
  res.json(readPersonas());
});

// POST save a new persona (or overwrite one with the same name).
app.post('/api/personas', (req, res) => {
  const { name, prompt } = req.body;
  if (!name || !prompt) return res.status(400).json({ error: 'Name and prompt required.' });
  const data = readPersonas();
  const existing = data.personas.find(p => p.name === name);
  if (existing) {
    existing.prompt = prompt;
  } else {
    data.personas.push({ name, prompt });
  }
  writePersonas(data);
  res.json({ ok: true, personas: data.personas });
});

// DELETE a persona by name (passed as ?name=...).
app.delete('/api/personas', (req, res) => {
  const name = req.query.name;
  const data = readPersonas();
  data.personas = data.personas.filter(p => p.name !== name);
  writePersonas(data);
  res.json({ ok: true, personas: data.personas });
});

// ---- Export route ----------------------------------------------------------

// GET /api/export/:id?format=json  OR  ?format=md
// Downloads a single conversation as a .json or .md file.
app.get('/api/export/:id', (req, res) => {
  const data = readConversations();
  const conv = data.conversations.find(c => c.id === req.params.id);
  if (!conv) return res.status(404).json({ error: 'Not found.' });

  const format = (req.query.format || 'json').toLowerCase();

  // Build a safe filename: strip characters that could break the HTTP header
  // (quotes, newlines, slashes, control chars), and fall back to a default.
  const safeTitle = (String(conv.title || 'chat')
    .replace(/[^\w\- ]+/g, '')   // keep letters, digits, underscore, dash, space
    .trim()
    .slice(0, 60)) || 'chat';

  if (format === 'md') {
    // Build a Markdown document.
    let md = `# ${conv.title}\n\n`;
    md += `Model: ${conv.model}\n`;
    md += `Date: ${new Date(conv.createdAt).toLocaleString()}\n\n`;
    if (conv.systemPrompt) md += `**System prompt:** ${conv.systemPrompt}\n\n---\n\n`;
    for (const m of conv.messages) {
      const who = m.role === 'user' ? '## You' : '## Assistant';
      md += `${who}\n\n${m.content}\n\n`;
    }
    res.setHeader('Content-Disposition', `attachment; filename="${safeTitle}.md"`);
    res.setHeader('Content-Type', 'text/markdown');
    return res.send(md);
  }

  // Default: JSON
  res.setHeader('Content-Disposition', `attachment; filename="${safeTitle}.json"`);
  res.setHeader('Content-Type', 'application/json');
  res.send(JSON.stringify(conv, null, 2));
});

// ============================================================================
//  START THE SERVER
// ============================================================================
ensureStorage(); // make sure data files exist before anyone asks for them

// Bind to 127.0.0.1 (localhost only) so other devices on your network can't
// reach your chats or use your computer's GPU. Listen on PORT from env or 3000.
const server = app.listen(PORT, HOST, () => {
  console.log('========================================================');
  console.log('  Local AI Chatbot is running!');
  console.log(`  Open this in your browser:  http://localhost:${PORT}`);
  console.log('  (Only this computer can access it.)');
  console.log('========================================================');
  console.log('  (Keep this window open while you use the app.)');
});

// If the port is already taken, fail with a friendly message instead of a
// raw stack trace.
server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  ERROR: Port ${PORT} is already in use.`);
    console.error('  Close the other program (or set PORT=xxxx and restart).\n');
  } else {
    console.error('  Server error:', err.message);
  }
  process.exit(1);
});
