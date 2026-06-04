# Doubao CDP Runner

This is the first Doubao automation scaffold, modeled after `D:\CursorProjects\deepseek-cdp-test`.

It connects to an already logged-in Chrome through CDP, asks Doubao questions, waits for the answer to stabilize, extracts the latest question/answer/source links from the DOM, and writes one aggregate JSON file.

## Prerequisites

Start Chrome with CDP enabled and log in to Doubao manually:

```powershell
& "C:\Program Files\Google\Chrome\Application\chrome.exe" `
  --remote-debugging-port=9222 `
  --user-data-dir="D:\chrome-profiles\doubao-cdp" `
  "https://www.doubao.com/"
```

The runner does not handle login, captcha, or blocking dialogs. If those appear, it saves a screenshot and HTML snapshot, then marks the item as blocked or failed.

## Run

```bat
cd /d D:\CursorProjects\doubao-cdp-test
npm install
node doubao-cdp-runner.js --task doubao-task.example.json
```

From OpenCode / WSL:

```bash
cmd.exe /c "cd /d D:\CursorProjects\doubao-cdp-test && node doubao-cdp-runner.js --task doubao-task.example.json"
```

Default CDP endpoint is `http://127.0.0.1:9222`. Override it with `--cdp`.

## Task JSON

The shape mirrors the DeepSeek runner. Default behavior is one new Doubao conversation per session. Put multiple questions in one session only when you want same-conversation follow-ups.

If `output` is omitted, the runner writes `results/doubao-run-{timestamp}.json`.

## Current status

This is an initial architecture scaffold. Doubao-specific selectors for search/deep-thinking/source panels still need live-page tuning. The runner already includes conservative generic selectors, DOM scoping, debug snapshots, URL filtering, and `--dry-run` validation.

## Validation

```bat
cd /d D:\CursorProjects\doubao-cdp-test
node --check doubao-cdp-runner.js
npm test
node doubao-cdp-runner.js --task doubao-task.example.json --dry-run
```
