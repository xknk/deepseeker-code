# DeepSeeker-Code

[English](./README.md) | [简体中文](./README_zh-CN.md)

[![npm version](https://img.shields.io/npm/v/deepseeker-code)](https://www.npmjs.com/package/deepseeker-code) [![VS Code Marketplace](https://img.shields.io/visual-studio-marketplace/v/deepseeker-code.deepseeker-code)](https://marketplace.visualstudio.com/items?itemName=deepseeker-code.deepseeker-code) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE) ![Node](https://img.shields.io/badge/node-%E2%89%A520-green)

> A local-first AI agent built on a fully self-developed agentic architecture — DeepSeek by default, pluggable models (Zhipu GLM included): agent loop + tool system + MCP + Hooks + Skills + declarative sub-agents + plan mode + undo.

DeepSeeker-Code is a self-built agentic coding engine with three entry points sharing one core. The core is a streaming agent loop equipped with a complete toolchain (read/write files, run commands, search, web fetch), an approval gateway, context compaction, and session persistence — plus four extension mechanisms (MCP / Hooks / Skills / sub-agents). The three entry points — VS Code extension, terminal CLI, and HTTP server — share the same engine and the same `~/.deepseeker-code/` data directory; sessions can be resumed across entry points within the same project.

![DeepSeeker-Code terminal CLI — a streaming agent loop with tool calls, diff approval, and a live cost / cache status bar](./docs/images/terminal-cli-en.png)

## Positioning

DeepSeeker-Code is a **single-user, local-first AI coding tool** — it runs on the developer's own machine and is driven by DeepSeek. It is not designed for public deployment or multi-tenant scenarios. The "HTTP server" below exists purely as a local programmatic API (binds to `127.0.0.1` by default), not as a multi-user server.

---

## Three ways to use it

| Entry | Best for | Docs |
| --- | --- | --- |
| **VS Code extension** | Everyday coding, chat panel inside the IDE | [src/vscode/README.md](./src/vscode/README.md) (Chinese) |
| **Terminal CLI** | Terminal-native experience (React Ink) | [src/cli/README.md](./src/cli/README.md) (Chinese) |
| **HTTP server** | Programmatic access / SSE streaming | See "HTTP server" below |

All three are feature-equivalent (same core engine, same tools / approvals / plan mode / undo / MCP / Hooks / Skills); they differ only in interaction style.

### VS Code extension

Published on the **VS Code Marketplace**: [deepseeker-code.deepseeker-code](https://marketplace.visualstudio.com/items?itemName=deepseeker-code.deepseeker-code). Search for **"DeepSeeker-Code"** in the Extensions panel (`Ctrl+Shift+X`), or install from the command line:

```bash
# Install from the VS Code Marketplace
code --install-extension deepseeker-code.deepseeker-code

# Fallback: install a local .vsix (offline / pre-release builds)
code --install-extension deepseeker-code-<version>.vsix
```

Set `deepseekerCode.apiKey` in Settings, then run `DeepSeeker-Code: Open Chat` from the Command Palette (or `Ctrl+Esc`). **Self-contained — no separate CLI install needed**; the core engine is bundled into the extension. See the [extension README](./src/vscode/README.md) (Chinese).

![DeepSeeker-Code in VS Code — sidebar chat with side-by-side diffs, the approval gateway, and a cost / context-health HUD on the composer](./docs/images/vscode-panel-en.png)

### Terminal CLI

```bash
npm install -g deepseeker-code
export DEEP_SEEK_API_KEY=sk-your-key
cd your-project && deepseeker-code
```

The CLI drives the engine in-process; tool approvals use native Ink modals. See the [CLI README](./src/cli/README.md) (Chinese).

### HTTP server

```bash
npx tsx --tsconfig src/core/tsconfig.json src/core/src/serve/index.ts
```

Listens on `127.0.0.1:3000` by default; the auth token is printed to stdout on startup (set `DEEPSEEKER_CODE_TOKEN` to keep it stable across restarts, or `DEEPSEEKER_CODE_TOKEN_FILE` to persist it to a file instead of stdout). `HOST` / `PORT` environment variables override the bind address.

---

## Core capabilities

- **Streaming agent loop**: token-by-token output with collapsible thinking; automatic context compaction (repeat-retrieval detection + token-estimate calibration, tuned for DeepSeek models).
- **Compact with recall**: the summary slot has a two-part structure (lossless entity index + compressible narrative); archived messages and oversized tool results are desensitized and archived to disk, and can be fetched back on demand via the `recall` tool (file results carry mtime staleness checks to prevent blind edits on stale data) — long tasks keep their details after compaction, no tool re-runs.
- **Image attachments (multimodal)**: paste screenshots directly into chat (single image ≤ 8MB, requires `DEEP_SEEK_VISION=1`); attachment-free messages behave byte-for-byte identically, and base64 never enters the estimate/index/summary pipeline.
- **Complete toolchain**: file read/write/edit/move/delete + symbol outline (AST), command execution (foreground/background with a watchdog), ripgrep content search + glob file search, Git operations (status/log/diff/commit), web fetch and search, full-method HTTP client (for local integration testing), TypeScript/JS code navigation and type diagnostics, Word/PDF/Excel document reading, dependency manifest checks, worktree management, and sub-agent orchestration (run_workflow).
- **Approval gateway**: SAFE read-only operations run without approval; MUTATION/DANGER operations require an approval prompt. "Always allow" decisions are persisted as glob permission rules.
- **Two-phase plan mode**: read-only research → "Ready to start coding?" plan approval (approve with auto-accepted edits / approve with manual edit approval / revise the plan / no — stay in plan mode) → implementation.
- **Diff views for every change**: file-modifying tools render inline diffs (red/green context style in the CLI, side-by-side grid in VS Code), with click-to-zoom in VS Code and one-click native `vscode.diff`.
- **Undo**: writes are backed up automatically before execution and can be rolled back per operation; sensitive-file policies are configurable (skip/deny/allow).
- **Composer toolbox (VS Code)**: the "/" button opens a unified action panel (Context / Model / Commands groups with fuzzy filter and full keyboard navigation); `@` file mentions with workspace-wide fuzzy search; attachments auto-split by size (small files inline in full text, large ones become `read_file` references); bookmark frequent prompts (`/bookmark`); export sessions to Markdown.
- **Checkpoint rewind (VS Code)**: a checkpoint is recorded before every message is sent; the ⏱ panel rewinds the conversation in place to "before you sent", optionally restoring all files touched since then to their checkpoint-time state via the undo backup system (modal file-list confirm; files restore first, transcript truncates second; reverse backups keep manual edits recoverable).
- **Pinned question card (VS Code)**: while a long answer scrolls, your question stays pinned to the top of the message area — a compact CC-style card with an HH:MM timestamp that clamps to ~2 lines and fades into the background; hovering reveals "expand" (full-screen overlay with the full text) and a per-message ↺ rewind (roll back conversation — and optionally files — to before you sent it, with the original text refilled into the input for a rewrite).
- **Cost trust chain**: every task settles with an itemized receipt at official prices (peak/off-peak rate bands verified against official billing; a visible reminder appears when the price table hasn't been re-verified for 30 days; `DEEP_SEEK_PRICE_*` overridable; token-only display for unpriced models); `/budget` caps per-task spend (soft nudge at the limit, hard stop at the 120% round boundary, subagent costs merged via reportCost); a context-health HUD on the composer shows a fill-level ring (hidden below 50%, orange ≥70%, red ≥90%; hover for window/threshold/compactions, click to compact manually) beside a pill with session spend and last-run cache hit rate; `deepseeker-code batch` runs queued work tickets unattended (worktree isolation, approval auto-response policy, acceptance-command gating, reports under `done/`).
- **Persistent memory**: a cross-session memory system (user/feedback/project/reference); the agent can proactively save and recall facts, and memory indexes are injected at startup.
- **Four extension mechanisms**: MCP (external tools), Hooks (lifecycle events), Skills (on-demand skill packages), and declarative sub-agents / slash commands / output styles.
- **Session persistence**: per-workspace transcripts, resumable via `/sessions`.
- **Bilingual interface (zh/en)**: the entire user-facing surface — CLI local command echoes, the `/usage`-family observability output, batch management/progress/reports, and the full VS Code webview and host UI (command titles, settings descriptions, dialogs) — switches with `/lang zh|en`; the choice persists across restarts, and unlisted strings fall back to Chinese.

![Four extension mechanisms — Hooks inspect the pipeline, Skills open on demand, MCP plugs in peripherals, sub-agents fork parallel work](./docs/images/extensions-en.png)

---

## Configuration (three layers)

Configuration is assembled from three layers, identical between CLI and VS Code extension (see each entry's README for details):

1. **Environment variables**: model/API (`DEEP_SEEK_*`), product behavior (`DEEPSEEKER_CODE_DATA_DIR`, parallelism/workflow, search backend, etc.), HTTP server (`HOST`/`PORT`/`DEEPSEEKER_CODE_TOKEN`). Full list in the [CLI README](./src/cli/README.md) (Chinese).
2. **Declarative config file** `settings.json`: `engine` (engine preference whitelist) / `hooks` / `permissions` / `statusLine`; MCP uses a separate `mcp.json`. Read from `~/.deepseeker-code/` (global) + `<project>/.deepseeker-code/` (project).
3. **Directory-discovered extensions**: `skills/` / `agents/` / `commands/` / `output-styles/` (builtin → global → project; same name = later wins).

The data directory defaults to `~/.deepseeker-code/` (override with `DEEPSEEKER_CODE_DATA_DIR`).

---

## Unattended batch & scheduled sync

![The night shift — a work ticket's frontmatter contract and the four-step unattended pipeline: isolated checkout, layered approval auto-answering, acceptance gate, morning-after report](./docs/images/batch-nightshift-en.png)

`deepseeker-code batch` runs queued work tickets unattended; `batch sync` pulls labeled GitHub/GitLab issues into the local ticket queue. One-time setup:

```bash
# 1. copy the example config into the project and trim to the source you use
cp sync.json.example <project>/.deepseeker-code/batch/sync.json
# 2. self-test first: config / gh auth / repos / labels / token — each ✓/✗ with a fix hint
deepseeker-code batch sync --check
# 3. pull once (--dry-run previews without writing anything)
deepseeker-code batch sync
# 4. run the queue (--max-total-yuan caps total batch spend; --wait-window defers the start)
deepseeker-code batch run --max-total-yuan 5
```

Schedule **detection and work as two separate clocks** (§2.3 of the design doc): sync often, run in your off-peak window. `sync` holds its own lock — an overlapping run just exits — and `batch run --wait-window 01:00-07:00` can also defer a single schedule instead of a second clock.

**`defaultSetup`** (sync.json, optional) — a setup command stamped into every ticket `batch sync` creates (frontmatter `setup:`). With scheduled tickets nobody is around to fill in `setup:`, so a repo that needs `pnpm install` would fail its baseline probe nightly and get cached as `baseline-broken` — the pipeline idles while burning the daily ticket quota. Continuation tickets are unaffected (they inherit the previous ticket's setup).

**Linux (cron)** — `crontab -e`:

```cron
# detection clock: pull tickets every 30 minutes
*/30 * * * * cd /path/to/project && deepseeker-code batch sync >> /tmp/dsc-sync.log 2>&1
# work clock: run the queue nightly at 01:00 (off-peak), capped at ¥5 per batch
0 1 * * * cd /path/to/project && deepseeker-code batch run --max-total-yuan 5 >> /tmp/dsc-run.log 2>&1
```

**macOS (launchd)** — `~/Library/LaunchAgents/com.deepseeker-code.sync.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.deepseeker-code.sync</string>
  <key>ProgramArguments</key><array>
    <string>/bin/bash</string><string>-c</string>
    <string>cd /path/to/project &amp;&amp; deepseeker-code batch sync</string>
  </array>
  <key>StartInterval</key><integer>1800</integer>
  <key>StandardOutPath</key><string>/tmp/dsc-sync.log</string>
  <key>StandardErrorPath</key><string>/tmp/dsc-sync.log</string>
</dict></plist>
```

Load with `launchctl load ~/Library/LaunchAgents/com.deepseeker-code.sync.plist`. For the work clock, duplicate the file as `com.deepseeker-code.run.plist`, replace the command with `batch run --max-total-yuan 5`, and swap `StartInterval` for a calendar trigger: `<key>StartCalendarInterval</key><dict><key>Hour</key><integer>1</integer><key>Minute</key><integer>0</integer></dict>`.

**Windows (Task Scheduler)** — elevated PowerShell:

```powershell
# detection clock: every 30 minutes
schtasks /Create /TN "DeepSeeker sync" /SC MINUTE /MO 30 `
  /TR "cmd /c cd /d D:\path\to\project && deepseeker-code batch sync"
# work clock: nightly 01:00; --wait-window gives a second guard inside the run itself
schtasks /Create /TN "DeepSeeker run" /SC DAILY /ST 01:00 `
  /TR "cmd /c cd /d D:\path\to\project && deepseeker-code batch run --max-total-yuan 5"
```

> To have the machine wake up for the nightly window: open Task Scheduler → the task's Properties → Conditions → tick **"Wake the computer to run this task"**. Keep "Run only when user is logged on" for interactive-safe defaults; `batch run` needs the same environment (API key) your normal shell has.

### Delivery & PR (`batch pr`), ledger (`batch status`), continuations

- **`deepseeker-code batch pr <ticket-id>`** — deliver a finished ticket whose acceptance passed. It rebuilds a review worktree from the artifact branch, re-checks the latest mainline (a mandatory `git fetch` + behind/conflict precheck), pushes the branch as `agent/<ticket-id>`, and opens a **draft** PR (GitHub: `gh pr create --draft` with `fixes #N`; GitLab: a draft MR with `Closes #iid`). Explicit command = explicit approval; nothing is ever pushed automatically. Refusals: ticket not passed, flagged `needs-review` (test files touched / image attachments / repo mismatch — no override), already delivered (idempotent marker `done/<id>.pr.json`), behind mainline (v1 does **not** auto-rebase; it prints manual rebase commands and flags the ticket), or merge conflicts.
- **`deepseeker-code batch status`** — summarizes the last 7 days of the append-only batch ledger (`.deepseeker-code/batch/ledger.jsonl`, one line per run: tickets / passed / failed / cost) plus the live queue.
- **Continuations** — when a synced issue changes after its ticket finished (new comment, reopen, body edit), the next `batch sync` creates a continuation ticket (`continues: <prev-id>`): it inherits the previous ticket's accept/setup/budget and checks out the previous artifact branch as its code base. The previous report summary is embedded; external content stays quoted as data. Fingerprint v2 covers title + body + last 5 comments; P1-era state entries migrate to v2 on first sight without creating continuations (no upgrade flood).
- **`testPathPatterns`** (sync.json, optional) — extends the built-in test-path heuristic (`tests?/`, `__tests__/`, `*.test.*`, `*.spec.*`) with extra regexes; a passed ticket that touched test paths gets flagged `needs-review` and `batch pr` refuses it.
- **Proxy**: `batch pr` push uses your **local git config**. If your network needs a proxy for the remote, configure it yourself, e.g. `git config http.proxy http://127.0.0.1:7897` (or `https.proxy`) — the tool never injects proxy flags into commands by default.

### Webhook entry (L2, advanced)

Intranet CI failure hooks / test pipelines can POST directly to the local serve endpoint `/hooks/:channel` to create tickets (the exact same ticket pipeline as `batch sync`: four-tier accept gate, quote-block boundary, three-state attachments, `.sync.lock` critical section, sync-state dedup, `maxTicketsPerDay` cap). **The endpoint is alive only while the serve process runs**, listening on `127.0.0.1:3000` by default:

```bash
# 1) Start serve at the target project root and pin the auth token (stable across restarts)
export DEEPSEEKER_CODE_TOKEN=some-random-value-you-picked
npx tsx --tsconfig src/core/tsconfig.json src/core/src/serve/index.ts

# 2) Two-line CI-side example (same project root; both created/duplicate return 200, ticket id in ticketId)
curl -s -X POST http://127.0.0.1:3000/hooks/ci-alert -H "Authorization: Bearer $DEEPSEEKER_CODE_TOKEN" -H "Content-Type: application/json" \
  -d '{"title":"login suite failing","body":"3 red, same after retry, logs attached","accept":"npm test","source-url":"https://ci.example.com/runs/42"}'
```

- **Response semantics**: `200 {ok:true,status:"created"|"duplicate",ticketId}`; `400` malformed field / missing acceptance (with a one-line fix hint — **bad input is an explicit 400, never silently ignored**); `401` auth failed; `429` rate limited (5 tickets/min per channel, tunable via `DEEPSEEKER_CODE_WEBHOOK_RATE`) / over `maxTicketsPerDay` / sync lock busy (retry later).
- **Reuses existing sync.json keys** (`defaultAccept`/`defaultSetup`/`defaultBudgetYuan`/`maxTicketsPerDay`/`allowExternalAccept`/`maxBodyLength`/`testPathPatterns`) — **no new keys**; works without any GitHub/GitLab source configured. The request body's `accept` field is ignored by default (same gate as in-issue accept blocks); set `"allowExternalAccept": true` in sync.json to trust it (forcing `needs-review`).
- **Attachments**: request body `attachments: [{url, name?}]` (at most 10), downloaded via plain unauthenticated HTTP GET; three states — text inlined (tail, 8KB) / saved to `batch/attachments/<ticket-id>/` with absolute path / marked "not read + reason"; tickets with images are forced `needs-review`.
- **Delivery**: `batch pr` only accepts tickets sourced from GitHub/GitLab — webhook / Feishu tickets are pushed **manually** after acceptance passes (`batch pr` refuses and says so; IM/CI-sourced content never auto-publishes PRs).
- Zero-protocol fallback: dropping ticket files into `.deepseeker-code/batch/pending/` by hand (format in `batch add` help) still works — no serve, no token needed.

### Feishu entry (L2, advanced: ticket from a phone message + card approvals)

With no computer around, just @-mention the bot in Feishu with "fix the login page date parsing" and a ticket is created; when a batch run hits a risky operation (e.g. `run_command`), an approval card is pushed to your direct chat — **tap "Approve" on your phone to allow it** (30 minutes with no tap = auto-deny, fail-closed). It runs as a resident long connection via `batch listen feishu`, configured in a separate `feishu.json` (**sync.json untouched** — the old global CLI's timer still reads it). Step by step:

```bash
# 1) Create a custom enterprise app: https://open.feishu.cn/app → create, get App ID / App Secret
# 2) Set user-level env vars; credentials live only in env vars, never in files
setx FEISHU_APP_ID "cli_xxx" & setx FEISHU_APP_SECRET "your-secret"

# 3) Grant minimal permissions: "read & send direct/group messages" (im:message)
#    + "read messages users send to the bot in direct chat" + image/file resource upload/download;
#    subscription mode = 【long connection】 (no public callback URL needed)
# 4) Event subscriptions: add im.message.receive_v1 (messages); card callback v4.0: enable your own cards (card.action.trigger)
# 5) Publish an app version (nothing arrives before publishing); add the bot to the target group
# 6) Install the SDK globally (optional dependency — not bundled, not in the vsix)
npm install -g @larksuiteoapi/node-sdk

# 7) Whitelist config: copy feishu.json.example from the repo root to <project>/.deepseeker-code/batch/feishu.json,
#    fill chats (group chat_ids) and users (your open_id). Group messages need @bot by default;
#    budget is forced to min(budgetYuan, sync.defaultBudgetYuan), IM tickets default to a small 0.5 yuan cap
# 8) Start the resident listener (a schtasks auto-start entry is recommended)
deepseeker-code batch listen feishu
```

- **⚠️ Single-client limit (hard constraint)**: multiple long connections on one app **do not broadcast** — messages reach only one random connection. Only **one** `batch listen feishu` process is allowed system-wide: startup takes an exclusive lock (`.listen.lock`, concurrent double-starts are refused outright) plus a fresh-heartbeat check; both refusals report the pid, and a dead lock left by a crash is auto-taken-over on the next start via pid-liveness detection.
- **Whitelist gate**: group messages must have chat_id ∈ `chats` and @bot (`mentionOnlyInGroup`, default true); direct messages must be from an open_id ∈ `users`. Out-of-list messages are always rejected (reason logged — fix the config and resend). `users` doubles as the **card-approver whitelist** — taps from anyone else have no effect.
- **Same ticket pipeline**: identical to sync/webhook — content-hash dedup (resending the same text = duplicate), four-tier accept gate (an IM ticket cannot be created without a configured `defaultAccept` — never guessing), `maxTicketsPerDay` cap, three-state attachments (images/files land via the bot resource API, never silent), quote-block data boundary. A bare image/file message with no one-line description is rejected (no guessing).
- **Card approvals**: the runner only enters the card wait when the listener is alive (90s fresh heartbeat + non-empty `users`); with the listener absent it keeps the current behavior (auto-deny + record — zero behavior change). Approval = **allow-once**, single use, never widens the tool allowlist; cards never contain diffs or acceptance output.
- **Reconcile fallback**: events during a disconnection window are not replayed by the platform — the listener keeps a time cursor (`feishu-cursor.json`) and periodically pulls incremental messages to backfill missed tickets (seen ones dedupe idempotently). Coverage spans the group whitelist **plus registered direct chats** (a p2p chat_id is learned automatically from the first live message and persisted to `feishu-p2p-chats.json`; chats that have never messaged the bot cannot be backfilled). Without the history-read permission it degrades to a visible notice (telling you how to recover), while live messaging keeps working. Logs go to `.deepseeker-code/batch/feishu-listen.log`.
- **Optional LLM gatekeeper** (`feishu.json` `gatekeeper: true`): each message first gets one LLM verdict (work/reject) before the rule gate (needs `DEEP_SEEK_API_KEY`; a failed verdict passes through with a logged warning). Off by default.
- **Health check**: the listener should run resident with the machine; check the process with `tasklist /FI "IMAGENAME eq node.exe"` and the log tail for liveness (a heartbeat every 30s plus periodic reconcile lines).

---

## Architecture (monorepo)

![DeepSeeker-Code architecture — entry layer, agent core, tool layer, and the DeepSeek model base](./docs/images/architecture-en.png)

```text
deepseeker-code/                 # pnpm workspace (src/*)
├── src/core/                    # engine: agent loop + tools + MCP + hooks + skills + serve
│                                #   private (not published separately); inlined into cli/vscode builds via the @/* tsconfig alias
├── src/cli/                     # terminal CLI (React Ink) → published as the npm package deepseeker-code
│   └── README.md                #   npm listing page
└── src/vscode/                  # VS Code extension (uses npm independently; packaged as a .vsix)
    └── README.md                #   marketplace listing page
```

- **core is not published**: it is engine source code, **inlined** by the cli and vscode esbuild builds into their respective artifacts (`dist/cli.mjs` / `dist/extension.js`), referenced via the tsconfig path alias `@/* → core/src/*` — not an npm dependency.
- **Published surfaces**: only the cli package is published (`npm publish` in `src/cli/`); the VS Code extension is packaged as a `.vsix` (`npm run package` inside `src/vscode/`).

### Configuration injection flow

```text
CLI argv / VS Code settings  ──▶  process.env + chdir  ──▶  core (frozen appConfig + file sandbox)
settings.json / mcp.json      ──▶  core loaders (loaded at bootstrap)
```

---

## Development

### Requirements

- Node.js ≥ 20
- pnpm (workspace for core + cli); the VS Code extension directory uses npm

### Common scripts (repo root)

```bash
pnpm install              # install core + cli dependencies (workspace)
pnpm typecheck            # tsc -p src/core/tsconfig.json && tsc -p src/cli/tsconfig.json
pnpm test                 # cd src/core && node --import tsx --test tests/*.test.ts

pnpm cli:dev              # terminal CLI in dev mode (tsx)
pnpm cli:build            # terminal CLI bundle (esbuild → dist/cli.mjs)
```

VS Code extension: `cd src/vscode && npm install && npm run build` (or `npm run dev` to watch, `npm run package` to build the .vsix).

> ⚠️ **The core tsconfig must be specified explicitly**: the `@/` path alias is only configured in `src/core/tsconfig.json`, not in the root `tsconfig.json`. Core-related commands must pass `--tsconfig src/core/tsconfig.json`, otherwise they fail with `Cannot find package '@/tool'`.

### Development rules

- **Prefer arrow functions** (`const fn = (...) => {...}`); use `function` / `class` sparingly (only for hoisting / `this` / constructor semantics).
- Hard convention in the agent loop: `message[0]=system`, `message[1]=summary slot`, strongly depended on by `ensureSummarySlot`/`ensureFitsWindow` — **never change the first two indices**; prompt injection always appends to `message[0].content`.
- Full architecture notes in [CLAUDE.md](./CLAUDE.md) (Chinese).

---

## Documentation

Most project docs are written in Chinese:

| Doc | Contents |
| --- | --- |
| [CLAUDE.md](./CLAUDE.md) | Project instructions: architecture notes, running & debugging, dev rules |
| [src/cli/README.md](./src/cli/README.md) | Terminal CLI usage & configuration (npm listing) |
| [src/vscode/README.md](./src/vscode/README.md) | VS Code extension usage & configuration (marketplace listing) |

> **Building your own agent?** The failure classes behind these mechanisms are packaged as two open Agent Skills — [agent-approval-audit](https://github.com/xknk/agent-builder-skills/blob/main/skills/agent-approval-audit/SKILL.md) (find where a tool call can run without asking) and [agent-silent-failure-triage](https://github.com/xknk/agent-builder-skills/blob/main/skills/agent-silent-failure-triage/SKILL.md) (a symptom-indexed guide for silent runtime failures). Repo: [agent-builder-skills](https://github.com/xknk/agent-builder-skills).

## License

MIT
