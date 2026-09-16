# 🤖 Local AI Chatbot (runs 100% on your computer)

This is a chat app that talks to **Ollama** — a program that runs AI models
right on your own PC. No internet needed after setup. No OpenAI, no Claude,
no cloud. Your chats stay on your machine.

---

## 🧰 What you need to install (only once)

1. **Node.js** (the program that runs our app)
   - Go to https://nodejs.org
   - Click the big **LTS** button and install it (keep clicking Next).
2. **Ollama** (the program that runs the AI brain)
   - Go to https://ollama.com/download
   - Click the **Windows** button and install it.
   - After installing, **open the Ollama app once** so it starts running
     (you'll see a little llama icon in your taskbar).

---

## 🚀 How to start the app (every time)

**The easy way:** double-click `start.bat`.
It will install the small app pieces, download the default AI model, and open
the chatbot.

**The manual way** (if you like terminals):
```powershell
npm install
ollama pull dolphin-mistral
node server.js
```

Then open your browser and go to:
```
http://localhost:3000
```

> 💡 Keep the black terminal window open while you chat. Close it when you're done.

---

## 🎮 How to use it

- **Pick a model** from the dropdown at the top (top-right).
- **Type a message** at the bottom and press Enter.
- Watch the AI answer **word-by-word** (streaming).
- **New Chat** button starts a fresh conversation.
- Click a chat on the left to reopen it. Click **✎** to rename it.
- **System Prompt** button lets you tell the AI how to act.
- **Persona** dropdown (left) saves personalities you can switch between.
  Click **Edit / Save Persona** to make your own.
- **Export JSON / Export MD** downloads the current chat.
- **Delete Chat** removes the current conversation.

---

## 🧠 About the default model

`dolphin-mistral` is an **uncensored** open model — it won't refuse topics the
way big company chatbots do. It's also good with history and general knowledge.

Want a different model? Open Ollama and run, for example:
```powershell
ollama pull llama3.1
```
Then refresh the model dropdown in the app.

---

## 🗂️ Project structure

```
local-ai-chatbot/
├─ start.bat            # one-click launcher (Windows)
├─ server.js            # the brain: talks to Ollama, saves chats
├─ package.json         # lists the small tools we use
├─ prompts/             # ready-made persona prompts (loaded when needed)
│  └─ qwen3-deep-thinker.txt
├─ public/              # the webpage you see
│  ├─ index.html        # page layout
│  ├─ style.css         # dark-mode colors
│  └─ app.js            # chat behavior + streaming
└─ data/                # your chats + personas (created automatically)
   ├─ conversations.json
   └─ personas.json
```

---

## 🔧 Troubleshooting

- **"Ollama offline" / red dot:** the Ollama app isn't running. Open it.
- **Model fails to load:** run `ollama pull dolphin-mistral` yourself.
- **Port 3000 already used:** close the other program, or change `PORT` in
  `server.js`.
- **Nothing shows up:** make sure you opened http://localhost:3000 in a browser.

Everything is stored locally. To remove the app, just delete this folder.
