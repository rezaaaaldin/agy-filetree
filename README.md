# Live Filetree (`agy-filetree`)

[![CI](https://github.com/rezaaaaldin/agy-filetree/actions/workflows/ci.yml/badge.svg)](https://github.com/rezaaaaldin/agy-filetree/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

A real-time file activity monitor plugin (Side Pane MCP App + Lifecycle Hooks + Split-Pane CLI TUI) for **Google Antigravity**.

See every file and folder Antigravity reads, edits, searches, and commits in real time — **100% local, zero AI calls, zero token cost.**

<!-- Preview: save a screenshot or GIF at docs/preview.gif and uncomment below
![Live Filetree Preview](./docs/preview.gif)
-->

## Features

- **Real-Time Color-Coded Activity**
  - **Purple (`Reading` / `Opened`)** — files read by the Main Agent or any Subagent, plus folders scanned via `list_dir`, `grep_search`, or `find_by_name`.
  - **Amber (`Editing` / `Edited`)** — files modified in the current session (uncommitted) with live `+lines -lines` git diff stats.
  - **Green (`Committed`)** — agent-edited files confirmed in git commit history.
- **Hybrid 2-Stage Live Highlight**
  - **Stage 1 (0–5s):** Active shimmer highlights newly read, edited, committed files and scanned folders.
  - **Stage 2 (While Thinking):** Transitions to a calm focus tint on the agent's active file batch and parent folders while the agent thinks between tool calls, clearing automatically when focus moves or the agent stops (`Stop` hook).
- **Antigravity Side Pane (`aux_pane`)**
  - Live `RIGHT NOW` status banner (`Reading`, `Editing`, `Searching`, `Thinking`, `Command`, `Done`) and git branch summary (`+add -del`, changed count, clean state).
  - Pinned `TOUCHED` list + full collapsible `ALL FILES` workspace tree with search, status filters, hidden dotfiles toggle, and folder navigation.
  - One-click **Open in Antigravity**, inline **Diff / Preview modal**, and **Send to Chat**.
- **Companion CLI TUI (`agy-filetree`)**
  - Lightweight zero-dependency ANSI TUI built to run in a split terminal pane beside `agy`.
  - Keyboard controls: `j/k` navigation, `d` inline diff, `/` live search, `t` touched-only filter, `.` dotfiles, `c` copy path, `q` quit.
- **Non-Blocking Lifecycle Hooks (`hooks.json`)**
  - `SessionStart`, `PreInvocation`, `PostToolUse`, and `Stop` hooks keep the active workspace and session synced without ever blocking or altering tool permissions.

## Prerequisites

- **Node.js** `>= 20`
- **Google Antigravity** (App, IDE, or CLI)

## Quick Install

```bash
git clone https://github.com/rezaaaaldin/agy-filetree.git
cd agy-filetree
npm install
npm run build
npm test
npm run install-plugin
```

This installs a self-contained plugin into `~/.gemini/config/plugins/agy-filetree`.

### Using in Antigravity App / IDE

Open the Side Pane **`+`** menu (or left sidebar) and select **Live Filetree**, or ask the agent:
> "Open Live Filetree"

### Using alongside Antigravity CLI (`agy`)

Run the interactive TUI directly in your **own split terminal pane** (Windows Terminal, VS Code terminal, or `tmux`) — not inside an agent chat command, which has no interactive TTY:

```bash
node ~/.gemini/config/plugins/agy-filetree/dist/cli/agy-filetree.mjs
```

Or link globally from the repo (`npm link`) and run:

```bash
agy-filetree [workspace-dir]
```

CLI options: `--session <id>`, `--touched`, `--hidden`, `--once`, `--json`.

## Uninstall

Remove `~/.gemini/config/plugins/agy-filetree` and restart or refresh MCP servers in Antigravity.

## Related Antigravity Plugins

- **[`agy-flightdeck`](https://github.com/rezaaaaldin/agy-flightdeck)** — Live multi-agent HUD, pixel-art Mochi characters, build progress, and GATE execution telemetry.
- **[`agy-token-tracker`](https://github.com/rezaaaaldin/agy-token-tracker)** — Live Antigravity quota, token analytics, prompt-cache savings radar, and rule-based waste insights.

## License

[MIT](./LICENSE)
