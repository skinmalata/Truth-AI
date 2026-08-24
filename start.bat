@echo off
REM ===========================================================================
REM  start.bat  -  One command to install everything and launch the chatbot
REM  (Double-click this file, or run it from a terminal)
REM ===========================================================================

echo.
echo  ============================================================
echo   Local AI Chatbot  -  Starting up...
echo  ============================================================
echo.

REM ---- 1. Make sure Node.js is installed -----------------------------------
where node >nul 2>nul
if errorlevel 1 (
  echo  ERROR: Node.js is not installed.
  echo  Please go to https://nodejs.org and install the "LTS" version.
  echo  Then run this file again.
  pause
  exit /b 1
)

REM ---- 2. Install the app's dependencies (only once) ------------------------
if not exist "node_modules" (
  echo  Installing app dependencies (this may take a minute)...
  call npm install
) else (
  echo  Dependencies already installed.
)

REM ---- 3. Check that Ollama exists ------------------------------------------
where ollama >nul 2>nul
if errorlevel 1 (
  echo.
  echo  Ollama was NOT found on your computer.
  echo  Please install it from https://ollama.com/download (Windows button).
  echo  After installing Ollama, open it once so it starts running, then
  echo  run this file again.
  pause
  exit /b 1
)

REM ---- 4. Make sure at least one AI model is available ----------------------
REM (Skips downloading if you already have any model installed.)
echo.
ollama list | find ":" >nul 2>nul
if errorlevel 1 (
  echo  No AI model found yet. Downloading the small model "smollm2"...
  echo  ^(About 700 MB. It only happens once.^)
  ollama pull smollm2:360m
  if errorlevel 1 (
    echo.
    echo  Could not download the model. Please make sure the Ollama app
    echo  is OPEN and running, then run this file again.
    pause
    exit /b 1
  )
) else (
  echo  An AI model is already installed - skipping download.
)

REM ---- 5. Start the chatbot server ------------------------------------------
echo.
echo  ============================================================
echo   Everything is ready!
echo   Open your browser and go to:  http://localhost:3000
echo   (Keep this window open while you chat.)
echo  ============================================================
echo.
node server.js
