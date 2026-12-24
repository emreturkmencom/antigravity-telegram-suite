# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

### Added
- **Topics for pinned chats (on by default, toggle with `/topics on` / `/topics off`):** every chat pinned in Antigravity gets its own topic in the private chat with the bot, complete with topic-scoped bottom controls (`🧠 Model`, `🚀 Mode`, `📸 Screen`, `📦 Artifacts`, `💬 Latest`, `⏹ Stop`). Messages and conversation commands (`/screenshot`, `/artifacts`, `/model`, `/mode`, `/rename`, `/unpin`, `/latest`, `/stop`, …) operate directly on that topic's chat while global commands (`/quota`, `/status`, `/cmd`, `/file`, …) work right inside the topic too. Unpinning a chat asks before its topic is deleted.

### Fixed
- **Model names without version numbers (Antigravity 2.43):** `/model`, `DEFAULT_MODEL` and work order desks find a model whether or not its name carries a version ("Gemini 4 Carbon" = "Gemini Carbon"). The bot now says so when a model no longer exists, and `/wo` offers the models the app has.

## [3.9.8] - 2026-12-14

### Fixed
- **Fixed Multi-Question (`1/3`) & Multi-Select `ask_question` Support for Antigravity 2.36+ (`src/modal_utils.js`, `src/cdp_controller.js`, `src/index.js`, `src/task_watcher.js`, `src/locators/`)**:
  - **Takeover Card & Multi-Step Wizard Navigation**: Targeted Antigravity 2.36+'s `[data-testid="interaction-takeover-card"]` footer component, supporting `[data-testid="interaction-continue-button"]` across intermediate steps (`"Continue"`) and final steps (`"Submit"`), `[data-testid="interaction-skip-button"]`, `"Previous question"` navigation, automatic expansion of collapsed questionnaires (`[data-testid="ask-question-collapse-button"]`), and exclusion of `[data-testid="battle-winner-survey"]` surveys.
  - **Multi-Select Toggle & Full Option Rendering in Telegram**: Added in-place Telegram checkbox toggling (`qopt_<N>`), compact `[ ⬅️ Back | ➡️ Continue (N) / ✅ Submit (N) | ⏭️ Skip ]` controls (`qact_*`), full numbered option descriptions in the message body (so long options are never unreadable due to Telegram's single-line button truncation), multi-number text selection (`"1, 2, 3"`, `"1-3"`), React `_valueTracker`-safe `"Other"` write-in input, and automatic `<style>` / CSS stripping from `[data-markdown-root]` nodes.
  - **Swipe-Reply Routing, Redux Thread Lookup, & WebContentsView Filtering**: Stripped `[Replying to Agent's message: ...]` prefixes when answering active modals, resolved conversation UUIDs by title from Redux `trajectorySummaries` when sidebar folders are collapsed, filtered out external `WebContentsView` browser tabs from `resolveTargets`, and added `TaskWatcher` notifications for tool-only `ask_question` turns across all 7 locales.

## [3.9.7] - 2026-11-30

### Fixed
- **Fixed `/quota` Raw `Hesap #{id} bulunamadı` Error & Modernized Quota UI for Antigravity 2.36+**:
  - **Live CDP Quota Extraction (`src/cdp_controller.js`)**: Replaced the legacy `ps aux` `--csrf_token` scanner (which always returned `null` on Standalone 2.29+ / 2.36+ due to `--read_host_bridge_token_from_stdin`) with direct CDP `lsClient.getUserStatus` + `lsClient.retrieveUserQuotaSummary({ forceRefresh: true, bypassCache: true })` (plus Redux `userStatus` / `modelQuotaApi` / `credits` fallback and automatic fallback to the active saved OAuth account when Antigravity is closed).
  - **Restored Missing `Gemini Models` Group in `/accounts` & `/getinfo` (`src/account_manager.js`)**: Replaced hardcoded `FALLBACK_VERSION = '2.0.3'` with dynamic `.version` detection (`resolveAntigravityVersion()`, `2.36.0+` fallback) and `daily-cloudcode-pa` endpoint priority so Google Cloud Code's `retrieveUserQuotaSummary` returns both **`Gemini Models`** and **`Claude & GPT Models`** weekly/5-hour buckets along with `availableCredits` (AI Credits) and `bankedResets`.
  - **Unified Quota Card & Accuracy Fixes (`src/quota_formatter.js`, `src/index.js`)**: Added localized group/window headings, `<1%` display for sub-1% non-zero remaining quota, paused `5-Hour Limit` rendering (`⏸`) when a group's `Weekly Limit` reaches `0%` (`disabled: true`) instead of misleadingly showing `100%`, strict HTML entity escaping, one-tap `🔄 Refresh` inline buttons (`quota_refresh` / `acc_info_<id>`), and effort-variant deduplication + stale `QUOTA_DISPLAY_MODELS` resilience.
  - **7-Language Locale Key Separation (`locales/*.json`)**: Separated `quota.not_found` (sent with `parse_mode: 'HTML'`) from `quota.account_not_found` (`#{id}`) across all 7 supported languages (`en`, `tr`, `de`, `es`, `fr`, `ko`, `zh`).

## [3.9.6] - 2026-11-19

### Added
- **Interactive `/live` & `/latest` Viewer with In-Place Refresh (inspired by PR #45 by [@muhsinzyne](https://github.com/muhsinzyne))**:
  - Added `/live` command (registered in Telegram's native `/` menu across all 7 languages) and enhanced `/latest` with a live timestamp header (`⏱️ Updated: HH:MM:SS`) plus a compact `[ 🔄 Refresh | 🛑 Stop ]` inline action bar.
  - Tapping `🔄 Refresh` re-reads the active agent response and updates the existing Telegram message in place via `editMessageText` (with 4096-char safe tail chunking and plain-text HTML fallback) without flooding the chat with duplicate bubbles.
  - Added `@muhsinzyne` to the Contributors / Acknowledgements list across all 7 READMEs.

### Security
- **Patched Transitive Dependency Advisories (`npm audit fix`)**:
  - Updated `undici` (`7.29.0` → `7.30.2`, fixing CVE-2026-109829 while preserving Node 18/20 compatibility), `ws` (`7.5.10` → `7.5.14`), and `source-map-js` (`1.2.1` → `1.2.3`) — `0` production vulnerabilities remaining.

## [3.9.5] - 2026-11-19

### Added
- **Automatic Dynamic Effort Tier Discovery (`Extra` / `XHigh` & Any Future Effort Tiers)**:
  - Replaced hardcoded `Low | Medium | High` effort lists and regexes in `getAvailableModels`, `selectModel`, `getCurrentModel`, `src/model_utils.js`, and `src/index.js` with a **3-layer automatic discovery pipeline**: (1) instant React `SubmenuRoot` extraction (`[data-testid="model-selector-effort-option"]` + `data-effort`), (2) live submenu hover fallback (`[role="menuitemradio"]`), and (3) Redux `cascadeModelConfigData.clientModelConfigs` fallback.
  - Supports `Extra` (`xhigh`) on models like `Gemini 4 Neon` and `Gemini 4 Hydrogen` today, and automatically surfaces any future effort tiers Antigravity introduces (wrapping cleanly onto multi-row Telegram inline keyboards for 5+ tiers with dynamic icons and active `✓` markers).
  - Preserves Antigravity's exact visual model order, hides disabled/unavailable models (`aria-disabled="true"` / `data-disabled`), shows active model (`✅`) and current effort tier in `/model`, supports direct parenthesized models (`Orchestrator (Neon)`, `GPT-OSS 120B (Medium)`), and localizes the effort-selection submenu across all 7 languages (`model.select_effort`, `model.back_to_list`).

## [3.9.4] - 2026-11-17

### Added
- **Crisp Dark-Mode Table-to-Image Cards in Telegram (`src/table_renderer.js`, `RENDER_TABLES_AS_IMAGES=true`)**:
  - Automatically renders Markdown pipe tables and DOM-extracted `<table>` blocks into sharp, dark-mode dashboard PNG cards via off-screen HTML5 `<canvas>` inside the live Antigravity Chromium/Electron CDP target (zero native npm dependencies, zero visible DOM mutation/flicker).
  - Includes preceding-heading title bars with `rows×cols` badges, cyan header accents, zebra rows, auto numeric right-alignment, centered status pills (`AKTİF`/`ACTIVE`, `KAPALI`/`CLOSED`, `BEKLEMEDE`/`PENDING`, `HATA`/`ERROR`), emerald/rose signed delta coloring (`+$...` / `-$...`), automatic 30-row pagination (`(1/N)`), and dynamic HiDPI scaling capped at `2500px` so Telegram `sendPhoto` never blurs wide tables.
  - Integrated across both `sendLongMessage` (chat replies, `/ask`, `/latest`) and `TaskWatcher` proactive notifications with 7-language localized captions/placeholders (`table.image_placeholder`, `table.image_caption`), `sendDocument` fallback, and lossless Markdown text fallback whenever CDP rendering is unavailable or `RENDER_TABLES_AS_IMAGES=false`.

## [3.9.3] - 2026-11-16

### Added
- **Conversation Pin & Unpin (`/pin`, `/unpin` & `/agents` Controls)**:
  - Added `/pin` and `/unpin` commands to instantly pin or unpin the active conversation in both Antigravity Standalone (2.29+) and Antigravity IDE (2.6+) via `updateConversationAnnotations` + Redux `applyOptimisticAnnotation`.
  - Added dynamic `[ ✏️ Rename | 📌 Pin / 📍 Unpin ]` quick-action row for the active conversation on the main `/agents` screen and interactive `📌 Pin / Unpin…` toggle picker inside project views (`▫️` ↔ `📌` live in-place updates), translated across all 7 languages.

## [3.9.2] - 2026-11-16

### Added
- **Conversation Renaming (`/rename` & `/agents` Interactive `✏️` Rename)**:
  - Added `/rename <new title>` to instantly rename the active conversation and `/rename` (or `✏️ Rename Active Chat` / `✏️ Rename a Chat…` inside `/agents`) for guided interactive renaming of active or background conversations across both Antigravity Standalone (2.29+) and Antigravity IDE (2.6+).
  - Localized all new `/agents` pagination and `/rename` prompts across all 7 supported languages (`en`, `tr`, `zh`, `ko`, `de`, `es`, `fr`) and registered `/rename`, `/wo`, and `/wo_stop` in Telegram's native `/` command menu.

### Changed
- **Redesigned & 60x Faster `/agents` Menu**:
  - Replaced the 9-second sidebar scroll scraper with direct in-memory Redux `trajectorySummaries` extraction (`~150ms` even across 500+ conversations), preserving exact `lastModifiedTime` timestamps, `pinned` status, and workspace paths while hiding internal `.agts-work-orders` (`wo-*`) desk sessions.
  - Main `/agents` screen now cleanly displays **Top 5 Pinned (`📌`)** + **Top 5 Truly Most Recent (`💬`)** chats (each with project name and relative age `(5m)`, `(3h)`, `(1d)`), followed by the 12 most recently active workspaces (with `📂 Show All Projects` expansion).
  - Project views now display **at most 10 conversations per page** sorted newest-first with `⬅️ Prev` / `Next ➡️` pagination, and `switchAgentThread` navigates off-screen threads directly via TanStack Router (`router.navigate`) without sidebar scrolling.

## [3.9.1] - 2026-11-16

### Fixed
- **Work Orders Desk Target Isolation in IDE Mode**: Excluded `wo-<desk>` IDE windows/panels from automatic target selection in the main bot process unless explicitly selected via `/window` (`preferredTargetId`) or `/workspace`, while keeping them visible to the Work Orders runner (`WORK_ORDERS_RUNNER=1`).
- **Strict Runner Target Matching & Panel Refresh**: Disabled `filterTargetsById` fallback to unrelated IDE windows inside the Work Orders runner (`TARGET_NOT_FOUND` on vanished targets), and updated `sendToWindow` to refresh the desk's `extensionView` panel ID via `findPanel` before retrying.
- **Smart Default for `WORK_ORDERS_BACKEND`**: Defaulted `WORK_ORDERS_BACKEND` via `resolveBackend(env)` to `ide` when `ANTIGRAVITY_PREFERRED_APP=ide` (otherwise `standalone`), with a console warning on invalid values and updated `.env.example`, `docs/WORK_ORDERS.md`, and 7-language READMEs.
- **Interrupted Order Notification & Standalone Session Recovery on Restart**: Added 7-language Telegram notifications when running orders are interrupted by a bot restart, persisted `originalThread` and `originalModel` in `state.json`, and restored the user's previous Standalone chat thread and AI model on the first post-restart tick.
- **Runner Resilience & Documentation Polish**: Flushed queued user messages on unexpected runner exit, reset the runner restart counter after 10 minutes of healthy uptime, fixed the `WORK_ORDERS_ENABLED` comment in `src/index.js`, and clarified the Standalone non-collision guard in `docs/WORK_ORDERS.md`.

## [3.9.0] - 2026-11-16

### Added
- **Work Orders — Specialist Agent Desks & External Orchestration (`/wo`, `/wo_stop`)**:
  - Create persistent domain-specific agent "desks" (`desks/wo-<desk>/`) from Telegram (`/wo`), each equipped with its own `AGENT.md` instructions & Project Memory and `desk.json` configuration (`approval`, `model`, `threadId`).
  - **Dual Execution Backends (`WORK_ORDERS_BACKEND`)**:
    - `standalone` *(default)*: Runs sequentially on Antigravity Standalone (`AGENT_CDP_PORT`) with a `60s` user-idle guard (`WORK_ORDERS_IDLE_SEC=60`), automatic Telegram message queueing during execution, and full restoration of the user's previous chat thread and AI model when finished.
    - `ide`: Opens each desk in its own isolated **Antigravity IDE 2.6+** window (`IDE_CDP_PORT`) up to `WORK_ORDERS_MAX_WINDOWS`, running multiple different desks **in parallel** without blocking normal Telegram chats.
  - **3-Tier AI Model Selection**: Configure models per order (`model:` YAML frontmatter or `/wo <desk> --model "..." <body>`), per desk (`/wo` → Desk → `🤖 Model` presets + custom name), or globally (`WORK_ORDERS_DEFAULT_MODEL`).
  - **External Script & Orchestrator Protocol**: Drop atomic `.md` files into `.agts-work-orders/inbox/` from Claude Code, cron jobs, or CI pipelines and receive structured `results/<id>.md` outputs + Telegram notifications.
  - **Fast Idle Window Auto-Close**: Idle IDE desk windows without queued orders automatically close after `3` minutes by default (`WORK_ORDERS_IDLE_CLOSE_MIN=3`, or `0` for immediate close upon completion).

### Fixed
- **Full Antigravity IDE 2.6+ (`1.107.0+`) Integration**:
  - Updated `resolveTargets` and `annotateTargetsWithWindows` in `cdp_controller.js` to discover IDE 2.6+'s inner `http://127.0.0.1:<port>/?extensionView=true` React/Lexical agent iframes, walk `parentId` chains to associate each iframe with its owning `workbench.html` window (`windowId`, `windowTitle`, `workspaceUri`), and exclude `/settings-standalone` & `/customizations` editor tabs.
  - Added `HYBRID_IDE_LOCATORS_SCRIPT` and `IDEDriver` delegation so all commands (`/model`, `/new`, `/agents`, `/stop`, `/window`, `/workspace`, `/autoaccept`, `/latest`, and Work Orders) work seamlessly on IDE 2.6+ while retaining backward compatibility with legacy IDE targets.
  - Auto-detected IDE 2.6+'s unified `~/.gemini/antigravity` storage migration (`.ide_migration`) for `TaskWatcher` and transcript extraction.
  - Fixed `getStopButton()` in `standalone_locators.js` to scope to `[data-testid="agent-input-box"]` and match `button[data-testid="input-cancel-button"]`, accurately detecting active agent generation in Standalone 2.29+ and IDE 2.6+.
  - Hardened cold-boot IDE Work Order execution (`isPanelComposerReady`) to wait for Lexical composer mount before prompt injection and guarded `ide_autoaccept.js` against clicking buttons inside Settings/Customizations tabs or composer/sidebar chrome.

## [3.8.7] - 2026-10-14

### Added
- **Antigravity Native Permission Mode Selector (`/turbo`, `/mode`, `/permissions`)**:
  - Replaced the bottom reply-keyboard button (`🚀 Turbo` / `⚡ Auto` / `🛡️ Default` / `🔒 Review`) and `/turbo`, `/mode`, `/permissions` (plus `/autoaccept` in Standalone mode) with a live interactive inline keyboard that reads and switches Antigravity Standalone 2.23.1's native Permissions Preset (`🚀 Turbo`, `⚡ Auto (Preview)`, `🛡️ Default`, `🔒 Request Review`).
  - Added active permission mode indicator (`🛡️ Mode: 🚀 Turbo`) to `/status`.
- **Antigravity Standalone 2.23.1 & Next-Gen Models Support**:
  - Updated default/fallback model lists to support `Gemini 4 Argon`, `Gemini 3.8 Flash`, `Claude Opus 5.5`, `Claude Sonnet 5.5`, and `GPT-OSS 120B (Medium)`.
  - Added `'argon'` keyword detection and new 2.23.1 collapsible thought/tool locators (`[data-testid="thinking-collapsible-trigger"]`, `[data-testid="tool-group-collapsible"]`).
- **macOS Sleep Prevention (`/caffeinate`)**: Added `caffeinate` integration and `/caffeinate` command to prevent macOS from sleeping during long-running agent tasks, plus `AUTO_UPDATE_ENABLED` env setting (#42).

### Changed
- **Removed Legacy Multi-Phase Turbo Orchestrator & Standalone `autoaccept`**:
  - Disabled the legacy DOM MutationObserver `autoaccept` loop (`src/autoaccept/index.js`) when running against Antigravity Standalone App (`agent`), as native `Turbo` / `Auto` permission modes handle tool approvals natively.
  - Removed the legacy multi-model `Turbo Mode` (`turbo_orchestrator.js`) routing from `src/index.js` due to tight Claude quota constraints and replaced it with native Antigravity permission mode selection.

### Fixed
- **Standalone 2.23.1 `/workspace`, `/new`, and `/agents` Navigation**:
  - Fixed `switchStandaloneWorkspace` and `triggerNewChat` where `button[data-testid="project-header"]` is nested inside `[data-testid="lifted-context-menu-trigger"]` and the project's `a[aria-label="New Conversation in Project"]` (`/?section=<id>`) lives in the outer `.group/header` container across the virtualized sidebar (`scrollEl`).
  - Hardened `getNewChatButton` to prioritize `?section=<id>` and `[data-testid="new-conversation-button"]` while excluding existing conversation links (`href*="/c/"`) and composer `Add context` buttons.
  - Fixed `getListAgentThreadsScript` so top-of-sidebar "In Progress / Recent" conversations resolve their actual workspace name from the row's 2nd line instead of being grouped under `"Default"`, and updated `switchAgentThread` to scroll virtualized off-screen threads into view for SPA navigation.
- **Claude 5.5 Effort Tier Model Switching**: Fixed `/model` failing to switch to `Claude Opus 5.5` and `Claude Sonnet 5.5` in Antigravity 2.23.1 where Claude models use nested Base UI effort submenus (`Low` / `Medium` / `High` `menuitemradio`). Removed the Gemini-only effort parsing restriction in `selectModel`, normalized row matching to `closest('[role="menuitem"]')`, and fixed `currentTier` badge extraction across `New` badges in `getAvailableModels`.
- **Long Message Truncation (`<truncated N bytes>`) & `transcript_full.jsonl`**: Fixed long responses having their middle replaced with `<truncated XXXX bytes>` by reading and watching `transcript_full.jsonl` instead of the compact `transcript.jsonl` across `cdp_controller.js` and `task_watcher.js`.
- **Telegram HTML Entity Parsing & Multi-Chunk Delivery (`markdownToTelegramHtml` / `splitTelegramHtmlChunks`)**:
  - Fixed unordered list bullets (`* `) being paired across newlines as multi-line `<i>...</i>` tags, which caused unclosed HTML tags across 3500-char chunk boundaries (`400: Bad Request: can't parse entities`) and forced plain-text fallback.
  - Fixed `<pre>` code block state tracking (`inPre`) occurring before chunk-overflow checks in `sendLongMessage` and updated `TaskWatcher` notifications to chunk long messages instead of truncating at 4096 chars.
- **Standalone 2.23.1 DOM Chat Extraction & Thread Titles**: Updated `getChatExtractExpr()` to support Standalone 2.23.1's unwrapped `[role="article"][aria-label="Agent response"]` structure and stripped `- <workspace> - Antigravity` window title suffixes.

## [3.8.6] - 2026-08-21

### Added
- **1-Tap Force Update & Conflict Recovery (`/force_update`)**:
  - Added 1-click **⚡️ Force Update** inline keyboard button directly to auto-update and manual `/update` error messages when git merge conflicts or diverged branches are detected.
  - Added dedicated `/force_update` command (and `/update force` / `/update zorla` support) to hard-reset the local repository to `origin/main`, install dependencies, and restart cleanly in a single action.
  - Informative conflict warning messages explaining that local modifications will be overwritten to restore standard sync with upstream repository.

## [3.8.5] - 2026-08-21

### Fixed
- **CDP DOM Chat Extraction**: Fixed issue where `.rounded-xl.bg-card-border` (introduced for Standalone 2.0) was matching user prompt bubbles and the composer input in Classic IDE, causing agent responses to be completely bypassed and returning empty/truncated responses or model name pills (`\`Gemini 3.7...\``).
- **Direct Turn Article Selection**: Modernized agent response extraction to query `[role="article"][aria-label="Agent response"]` and its dedicated `.leading-relaxed` markdown container, preserving full formatting, code blocks, and markdown structure without destructive element deletion.
- **Model Selector & Effort Tiers**: Fixed Base UI model dropdown selection for Claude, GPT, and Gemini models with direct clicking, hover simulation, and effort tier submenu handling.
- **Interactive Modals & Questions**: Added strict write-in/modal guards and removed false-positive button matches (such as cancel/stop buttons) from trigger checks.

## [3.8.4] - 2026-08-19

### Added
- **Interactive Skills Menu (`/skill`)**: Replaced the static category list with a fully interactive 3-level inline keyboard menu (Categories → Pagination List → Detail View with 'Run' button).

### Changed
- **Slash Command Menu Cleanup**: Removed the obsolete `/toggleskill` command. The command menu is now cleaner, and all skill operations are routed through `/skill`.

### Fixed
- **Auto-Accept `MutationObserver` Failure**: Fixed a syntax error (missing closing brace) in `ide_autoaccept.js` that caused CDP injection to fail with `result.injected === 0`. The bot now successfully clicks "Accept all" and other target buttons again.
- **Skills Menu `sk_run:` Crash**: Fixed a silent crash when running skills via the interactive menu. Replaced the non-existent `handleCDPMessage` function with the correct `sendViaCDPWithRecovery` invocation.
## [3.8.3] - 2026-08-14

> 💡 **Notice**: *Please update your Antigravity IDE and Standalone applications in order to use all the latest new features.*

### Added
- **2-Stage Model & Effort Tier Selection**: Full support for Base UI dropdown menus with thinking effort tiers (Low / Medium / High) for both Antigravity IDE (2.5.5 / 1.107.0) and Standalone App (2.0). Choosing a model with effort tiers now presents a secondary interactive inline keyboard.
- **Interactive `/agents` Control UI**: Completely redesigned `/agents` from a wall of text to an interactive inline keyboard. Includes quick 1-tap buttons for recent conversations, project folders, instant SPA URL routing (`/c/<uuid>`), and direct keyword search (`/agents <keyword>`).
- **Clean Agent Responses**: Automatically stripped all internal thinking indicators (`Worked for Xs`), tool calls (`Ran command`), and thought tags from Telegram responses, delivering clean, readable final answers. Full thought traces remain available on demand via `/latest`.
- **Standalone 2.0 Multi-Project & Sidebar Discovery**: Added virtualized sidebar scanning to discover all projects and conversations across the entire workspace list without omission.

## [3.8.2] - 2026-08-01

### Fixed
- **Cleanup**: Removed local test files and debug scripts from the repository.
- **Bug Fixes**: Applied recent decoupled parsing bug fixes for standalone agent and ide driver implementations.
## [3.8.0] - 2026-07-31

### Added
- **Dual-Engine Architecture (IDE & Standalone Agent):** Introduced `DriverFactory` to fully isolate UI locators and logic for Classic Monaco IDE and Standalone Agent. Fixes applied to one app will no longer conflict with the other.
- **Seamless App Switching (`/app`):** Switching preferred applications via Telegram now safely terminates (`killIDE`) the background process of the previously active app. This prevents orphaned zombie processes from holding CDP ports hostage and guarantees a clean launch of the new application.
- **Opt-in Project Memory Convention**: New `AUTO_MEMORY_CONVENTION=true` env flag. Ensures the target project contains a lightweight "Project Memory" section (`AGENT.md`), nudging AI agents to record durable decisions/conventions/gotchas/fixes by editing the file directly.
- **`/memory` Command**: Added a Telegram command to check the status of the Project Memory feature, view existing memory files, and toggle the auto-injection feature on or off.

### Changed
- **Decoupled Autoaccept**: Standardized the auto-accept injection loop to explicitly scope observers to their respective app environments rather than relying on CDP port comparisons.

### Fixed
- **Telegraph Publisher State Leaks**: Fixed an issue where switching applications via `/app` without restarting Node.js caused `telegraph_publisher` to leak cached page mappings and credentials between `antigravity-ide` and `antigravity` directories, resulting in broken publishing. State is now securely isolated per driver instance.

## [3.7.1] - 2026-07-29

### Fixed
- **CDP Chat DOM Extraction (`CHAT_EXTRACT_EXPR`)**: Fixed issue where `Runtime.evaluate` returned `undefined` when evaluating DOM extraction scripts containing top-level `var` statements. Wrapped `CHAT_EXTRACT_EXPR` in a returning IIFE arrow function `(() => { ${UI_LOCATORS_SCRIPT} return (function() { ... })(); })()`. This prevents `getFullLatestResponse` from failing DOM extraction and falling back to stale filesystem transcripts.
- **Model Selector & Option Exclusion (IDE & Standalone)**: Fixed `getModelSelectorButton()` and `getModelOptions()` capturing open editor tabs and file explorer tree items (e.g. `model_utils.js`, `CLAUDE.md`, `GEMINI.md`) as model selector buttons. Added strict exclusions for Monaco tree view rows, editor tabs (`.tabs-container`), and file extensions (`.js`, `.jsx`, `.ts`, `.md`, `.json`, etc.).

## [3.7.0] - 2026-07-28

### Added
- **Opt-in Project Memory Convention**: New `AUTO_MEMORY_CONVENTION=true` env flag. When enabled, switching workspace via `/workspace` ensures the target project's `CLAUDE.md`/`AGENT.md`/`GEMINI.md` contains a lightweight "Project Memory" section, nudging agents to record durable decisions/conventions/gotchas/fixes by editing the file directly — no MCP server, vector DB, or mandatory tool-call round trips. Idempotent (skips if already present). Off by default.
- **`/memory` Command**: Added a Telegram command (`/memory`, `/memory on`, `/memory off`) to dynamically check the status of the Project Memory feature for the active workspace, view which memory files exist, and toggle the auto-injection feature on or off for the current session.

### Fixed
- **Standalone App Model Switching**: Fixed Radix UI & Base UI popover interaction in Standalone Agent 2.0. Model selection now dispatches full pointer event sequences (`pointerdown` → `mousedown` → `pointerup` → `mouseup` → `click`) and guards against accidentally closing open dropdowns.
- **Standalone App Workspace Switch (`/workspace`)**: Fixed workspace switching opening new chats in the old active workspace instead of the newly selected target. Now directly targets the project-specific `a[aria-label="New Conversation in Project"]` link within the project card DOM container.
- **Standalone App Agent Thread Scoping (`/agents`)**: Resolved issue where all conversations were duplicated under every workspace card. Rewrote sidebar DOM traversal to walk flat container siblings sequentially, properly attributing threads to their parent project and hiding empty workspaces.
- **Unassigned / Standalone Conversation Grouping**: Fixed global/unassigned conversations falsely attaching to the last project card by detecting section headers (e.g. `Conversations`) and grouping non-project threads under their own `Conversations` section.
- **Standalone App Accordion Toggle Protection**: Prevented `switchStandaloneWorkspace()` from collapsing already-expanded project cards during workspace switching.
- **Graceful Shutdown & Preserved Chat History**: Replaced aggressive termination in `killIDE()` on Linux and Windows. Instead of sending SIGKILL (`pkill -9` / `/F`) after a rigid 3-second sleep, the process now receives SIGTERM (`pkill -15`) to allow Electron to gracefully save databases, followed by polling.
- **Multi-Account Sync Between IDE & Standalone App**: Fixed issue where IDE and Standalone App showed different active accounts after switching.
- **Linux Keyring Write via Python DBus**: Replaced `secret-tool` dependency with a new `keyring_helper.py` using Python's built-in `dbus` module.
- **Graceful Agent SQLite Skip**: `injectTokenIntoIde()` no longer throws when Standalone App's `state.vscdb` doesn't exist.

### Changed
- **Dual-App Account Switching**: `/switchacc` now injects credentials into both IDE and Standalone App simultaneously, syncing global configs and OS keyring in a single operation.

## [3.6.1] - 2026-07-27

### Added
- **Full Standalone App Support**: All major commands now work natively with Antigravity 2.0 Standalone App without requiring the IDE. Tested and confirmed: `/agents`, `/agents_N`, `/latest`, `/model` (list & select), `/new`, `/autoaccept`, message sending.

### Fixed
- **CSS/Style Leaking into Messages**: `<style>` and `<script>` blocks were leaking into Telegram message content when using the Standalone App. These are now stripped during DOM extraction.
- **"Ask anything" Placeholder in Messages**: The IDE input placeholder text (`Ask anything, @ to mention, / for actions`) was appearing in extracted message content. Now filtered out.
- **Auto-accept Numbered Buttons**: Auto-accept was failing to click permission buttons in Standalone App because they have numeric prefixes (e.g. `1 Yes, allow this time`). The matching logic now strips leading numbers before comparison.
- **Auto-accept Observer Re-injection**: After bot restart, the MutationObserver was silently skipping re-injection due to a stale `already-active` guard. Fixed to properly disconnect the old observer and inject fresh code.
- **`/agents` Empty List**: The conversation list extractor was relying on a Tailwind class (`ml-[22px]`) that doesn't exist in Standalone App DOM. Rewritten to walk up 3 levels from `[data-project-card]` and read sibling `span.truncate` elements.
- **`/agents_N` "Could not select conversation"**: Thread switching was using the same broken `ml-[22px]` selector for click targeting. Fixed to use the correct sibling DOM structure with robust `mousedown`/`mouseup`/`click` synthetic events for React compatibility.
- **`/latest` Returns Stale Conversation After Agent Switch**: After switching threads with `/agents_N`, the bot was resolving conversation ID via fuzzy title matching (unreliable). Now reads the conversation UUID directly from the page URL (`/c/<uuid>`) after navigation completes.
- **Model List Missing Gemini 3.6**: `AG_UI.isVisible()` was returning false for model dropdown items in Standalone App. Added a fallback that scans all DOM elements for model-like text when the IDE approach yields fewer than 2 results.
- **Model Selection Broken**: `selectModel` was using `getDropdownOptions()` with a `btn.contains(el)` filter that excluded all options in Standalone. Restored the correct open→wait(600ms)→read→click flow with dual-strategy fallback.
- **PM2 Process Lost on System Restart**: Bot was not configured to survive macOS reboots. Added `pm2 save` and instructions for `pm2 startup launchd`.

## [3.6.0] - 2026-07-08

### Added
- **Multi-Account Switching**: Complete overhaul of the `/accounts` command. You can now authenticate and switch between multiple Google accounts. Accounts are persisted securely in `accounts.json` and credentials are automatically injected into the IDE's SQLite database or OS keychain when switching.
- **Telegraph Publishing**: Task checklists, implementation plans, and walkthroughs (like `/gettask` or `/getplan`) are now automatically published to telegra.ph. Links are shared in Telegram as tap-to-open Instant View articles for better readability.
- **Community Links**: Added Official Telegram Channel (`@agts_updates`) and Discussion Group (`@agts_community`) links to auto-update notifications and README for users to stay connected.

### Changed
- **Account Panel Redesign**: The `/accounts` panel now uses a two-row button layout per account, preventing email truncation while keeping action icons accessible.
- **Active Account Highlight**: The active account is now marked with a 🟢 green indicator, switching to 🔴 if the token is expired, or 🔄 for other registered accounts.

### Fixed
- **Standalone App New Chat Crash**: Fixed a bug where clicking the 'New Chat' button globally without a workspace context caused the Standalone IDE (`ag`) to crash or freeze.
- **Workspace State Persistence**: `switchacc` now remembers the last active workspace and restores it properly after restarting the IDE.
- **SQLite Python Fallback Pathing**: Fixed an issue where the Python SQLite fallback would fail if the IDE directory contained spaces (e.g., `Antigravity IDE`). Used `execFile` with piped standard input to securely execute queries.
- **New IDE Chat DOM Locator**: Updated `ui_locators.js` to correctly locate the active chat container (`.relative.flex.flex-col.gap-y-3.px-4`) in the newer VS Code-based Antigravity IDE, preventing `/latest` from incorrectly reporting "Active chat not found".## [3.5.5] - 2026-06-27

### Fixed
- **CDP Connection Failed — No Longer Requires PC Restart**: Fixed a persistent issue where the bot would report "CDP connection failed" after the IDE was closed or crashed. The root cause was stale Electron `SingletonLock` files left behind in the IDE's data directory, preventing the next instance from properly initializing its debugging port. Both `killIDE()` and `cleanLockFile()` in `platform.js` now automatically clean up `SingletonLock`, `SingletonCookie`, and `SingletonSocket` files.
  > 💡 **If you encounter "CDP connection failed"**: Run `/close_ide` (or `/close_ag`) followed by `/start_ide` (or `/start_ag`) from Telegram. This will clean up stale lock files and restart the IDE with a fresh CDP connection — no PC restart needed.

## [3.5.0] - 2026-06-11

### Added
- **Standalone App Support**: Introduced full support for Standalone Antigravity App via new DOM traversal and workspace switching strategies.
- **Watchdog Monitoring**: Replaced direct `npm start` execution with a robust `watchdog.js` process monitor that automatically detects crash loops and force-restarts frozen bots.
- **Dynamic Model Retrieval**: The `/model` command now dynamically fetches the list of available AI models directly from the UI, removing the need to update the bot when new models are released.
- **Heartbeat Mechanism**: Added a `.heartbeat` file to ensure the bot is actively running and responsive, managed by the new Watchdog.
- **Windows Start/Stop Scripts**: Added `start_bot.bat` and `stop_bot.bat` helper scripts for easier management on Windows.

### Changed
- **Auto-Update Architecture**: The `/update` command now uses a safer `git stash` + `git merge` strategy instead of `git reset --hard`, protecting local modifications while intelligently merging remote updates.

### Fixed
- **Standalone App DOM Locators**: Fallback selectors added to `ui_locators.js` to ensure the bot can successfully interact with newer versions of the Standalone App.
- **Locales Sync**: Updated and validated all 309 translation keys across `en`, `tr`, `de`, `es`, and `fr` locales.

## [3.4.0] - 2026-06-07

### Added
- **Goal Mode** (`/goal <task>`): Send autonomous long-running goals to the IDE agent via the native `/goal` slash command. The agent works independently until the task is complete.
- **Plan Mode** (`/plan <task>`): Generate an implementation plan before coding via the native `/plan` slash command.
- **Schedule Task** (`/schedule_task <task>`): Schedule recurring or one-time tasks in the IDE via the native `/schedule` slash command.
- **TaskWatcher (Proactive Notifications)**: New `task_watcher.js` module monitors the agent's `transcript.jsonl` for unsolicited messages (timer callbacks, sub-agent completions) and forwards them to Telegram as 🔔 notifications.
- **Message Reactions**: Shows 🤔 thinking reaction on user messages during processing, clears on completion.
- **Agent Modes in `/help`**: New "🎯 Agent Modes" section added to help text across all 5 languages.
- **Goal vs Turbo Comparison Table**: All 5 README files now include a detailed comparison between Goal Mode and Turbo Mode.
- **TR Acknowledgments Section**: Added missing acknowledgments and credits section to the Turkish README.

### Fixed
- **`/help` HTML Parse Error**: Fixed Telegram `Bad Request: can't parse entities` error caused by `<task>` being interpreted as HTML tags. Escaped with `&lt;` / `&gt;` across all 5 locales.
- **TaskWatcher False Positives**: Added `USER_INPUT` detection and 10-second busy→idle cooldown to prevent the bot's own responses from being treated as proactive notifications.
- **TaskWatcher Whitespace Cleanup**: Added `\n{3+}` compression to prevent excessive blank lines in forwarded notifications.

### Removed
- **`/browser` Command**: Removed the `/browser` command from handler, menu, all locales, and READMEs — unnecessary since the agent opens the browser itself when needed.

### Changed
- **Acknowledgments**: Added [mine260309](https://github.com/mine260309) (Lei YU) for PR #7 — i18n translations for hardcoded messages.
- **Architecture Docs**: Added `task_watcher.js` to the architecture section of all 5 READMEs.
- **GitHub Repo Description**: Updated to "Antigravity Telegram bot — remote-control your AI agent via Telegram."

## [3.3.1] - 2026-06-03

### Fixed
- **`/agents` Multi-Window Thread Collection**: Rewrote `listAgentThreads` to collect threads from ALL open IDE windows instead of returning from the first one. The history popup shows global recent threads, so workspaces with only older conversations were invisible.
- **Home Screen Thread Extraction**: Added a new extraction path that reads workspace-specific threads directly from the Agent panel's home screen (`button.group.cursor-pointer` inside `.antigravity-agent-side-panel`), catching threads that are too old to appear in the popup.
- **Workspace Name Normalization**: Fixed underscore/hyphen mismatch (e.g. `Dertli_Orman` vs `Dertli Orman`) in `resolveTargets` and `sendViaCDP` by normalizing with `replace(/[-_]/g, ' ')`.
- **`/latest` Workspace Scoping**: When no active chat window exists in the current workspace, the bot now returns a proper i18n warning instead of silently falling back to another workspace's conversation.

### Changed
- **i18n Convention Enforced**: All new UI strings must be added to all 5 locale files (`en`, `tr`, `de`, `es`, `fr`) simultaneously. Added `latest.not_found_active` key across all locales.

## [3.3.0] - 2026-06-03

### Added
- **Expanded Language Support**: The bot now officially supports 5 languages: English, Türkçe, Deutsch (German), Español (Spanish), and Français (French).
- **Dynamic Language Menu**: The `/lang` command automatically detects and offers all available `locales/*.json` translation files.

### Fixed
- **Complete Localization Audit (Phase 2)**: Eliminated all remaining hardcoded Turkish fallback strings scattered across the codebase.
- **Turbo Mode i18n**: The `/turbo` orchestration engine (Phase 1, 2, 3, etc. progress messages) is now fully translatable.
- **CDP Controller i18n**: Hardcoded UI elements like "Quota remaining" or internal console logs have been refactored to use English fallbacks and translation keys.


## [3.2.1] - 2026-05-28

### Fixed
- **Launcher Shortcuts**: Fixed a critical bug in the Linux desktop launcher scripts (`antigravity-ide-launcher.sh` and `antigravity-standalone-launcher.sh`) where opening a new window would aggressively kill existing IDE/Agent processes and the Telegram bot, causing ungraceful exits and chat history loss.
- **Fix Shortcuts Command**: Updated the internal template of the `/fix_shortcuts` bot command to generate the new, safe launcher scripts.
  > ⚠️ **IMPORTANT**: If you have previously used the `/fix_shortcuts` command, please run it again. An important bug has been discovered in the previously generated scripts.
## [3.2.0] - 2026-05-28

### Added
- **Interactive Modals via Inline Keyboards**: The IDE agent's interactive components (like multiple-choice questions or permission requests) are now fully bridged to Telegram natively. The user receives these choices as embedded Inline Keyboard buttons beneath the message, and responses are seamlessly forwarded back to the agent without disrupting the normal conversation flow or main menu.

### Changed
- **Bot Response Formatting**: Interactive questions no longer rely on clunky 'Reply Keyboards' and instead use modern inline buttons with the full text of the option embedded directly on the button.

## [3.1.1] - 2026-05-25

### Fixed
- **macOS Graceful Exit**: Replaced Unix `pkill -15` with `osascript -e 'quit app ...'` for smoother app shutdown and reliable `state.vscdb` persistence on macOS.
- **macOS Shortcut Support**: The `/fix_shortcuts` command now correctly supports macOS, generating `.app` launchers using `osacompile`.
- **Latest Command Truncation**: Removed the erroneous fallback to DOM extraction in `/latest` when encountering `<truncated \d+ bytes>`, fixing the issue of empty responses in Antigravity 2.0.
- **IDE Workspace Button**: Fixed the 🤖 menu button mistakenly triggering the Agents menu in IDE mode; it now correctly triggers the Workspace menu.
- **Agent QuickPick Selection**: Improved the `/agent` switch command to dispatch `mousedown`/`mouseup` events in the IDE, fixing the issue where it got stuck on the "Select where to open the conversation" popup.

## [3.1.0] - 2026-05-21

### Added
- **Multi-User Support**: `ALLOWED_CHAT_ID` now supports a comma-separated list of multiple Telegram Chat IDs, allowing a team to control the same bot.
- **Automated Changelog**: The `/update` command and background update notifications now automatically fetch and display the latest commit message from GitHub.
- **Custom Update Notices**: Added specific advisory notes regarding performance optimization for Antigravity IDE vs the Standalone App.

### Fixed
- **Artifacts Sorting**: Fixed the `/artifacts` command to correctly list files sorted by modification time (newest first).
- **Artifacts Path Targeting**: Fixed the artifacts directory resolution to respect the `ANTIGRAVITY_PREFERRED_APP` environment variable setting.
- **Temp File Leakage**: Globally excluded `test_*`, `dump_*`, and `patch_*` debug files from Git tracking.

## [3.0.0] - 2026-05-20

### Added
- **Dual-Port CDP Support**: Run Antigravity IDE and Standalone App simultaneously with independent CDP ports (`AGENT_CDP_PORT` / `IDE_CDP_PORT`)
- **Default Model Selection**: New `DEFAULT_MODEL` env var — automatically selects your preferred AI model on IDE startup and new chat creation
- **Standalone App Commands**: `/start_ag`, `/close_ag` for independent Standalone App lifecycle management
- **App Switcher** (`/app`): Switch active target between IDE and Standalone App
- **Desktop Shortcut Fixer** (`/fix_shortcuts`): Automatically update desktop shortcuts to include CDP debugging flags

### Fixed
- **Complete i18n Audit**: Eliminated 50+ hardcoded Turkish strings that appeared regardless of `LANGUAGE` setting
- **IDE 2.0 IPC Socket Discovery**: Fixed workspace opening failures caused by changed socket naming convention (`vscode-*-main.sock`)
- **IDE 2.0 DOM Selectors**: Updated history panel selectors for changed placeholder text and CSS classes in Antigravity IDE 2.0
- **Standalone App Launch**: Fixed `cli.js` detection for Electron apps that don't ship a CLI script (Standalone 2.0)

### Changed
- **`.env.example` Updated**: Now includes all current configuration options with documentation
- **Architecture Docs**: README updated with new files, commands, and known issues

### Known Issues
- Some features may not work with Standalone Antigravity App. Antigravity IDE remains fully supported. As a developer, I recommend using the IDE for the best experience.

## [2.2.3] - 2026-05-04

### Fixed
- **One-Way Update Sync**: The auto-updater now forces a one-way sync (`git reset --hard`) instead of standard pulls, eliminating update failures caused by local modifications like `package-lock.json`.
- **macOS Multi-Window IPC**: Corrected the macOS application launch strategy to use the built-in CLI (`bin/antigravity`) instead of the raw binary, ensuring the `--new-window` flag propagates correctly to already running instances.
- **Update Notifications**: Fixed a logic flaw that explicitly suppressed the "Update Successful" Telegram message. Notifications now correctly wait 3 seconds before PM2 restarts the process.
## [2.2.2] - 2026-05-04

### Fixed
- **Updater Notification**: Fixed a bug where the `/update` command failed to send the success notification because the PM2 restart killed the bot process instantly. The restart is now delayed by 3 seconds to ensure the Telegram message is delivered.
- **macOS Multi-Window**: Fixed a bug where switching workspaces via `/workspace` on macOS failed to open a new window if the IDE was already running. The bot now directly executes the binary instead of using `open -a`.

## [2.2.1] - 2026-05-04

### Added
- **Emergency Restart** (`/restart`): Dedicated command to instantly kill the Node process and trigger a PM2 restart, helping recover from system locks.
- **Alphabetical Command Menu**: Telegram bot menu commands are now automatically sorted A-Z for easier navigation.

### Fixed
- **Auto-Accept Infinite Loop**: Fixed a critical bug in `autoaccept.js` where injecting UI DOM elements caused an infinite MutationObserver loop that locked up the Node process and IDE.
- **Agents Popup Fix**: The `/agents` command now successfully closes the Quick Pick popup in the IDE by dispatching an Escape keydown event instead of relying on fragile UI locators.
- **Unauthorized Interaction Handling**: Replaced hard crashes with proper error handling and logging for unauthorized interactions (e.g., when the bot is blocked by an unauthorized user).

### Added
- **Auto-Accept** (`/autoaccept`): Automatically clicks Run, Accept, Always Allow, Allow, Retry, and Continue buttons in the agent panel via CDP MutationObserver injection
  - Toggle on/off/status via Telegram command
  - Inline keyboard buttons for quick toggling
  - Heartbeat monitoring every 10s with auto re-injection for dead observers
  - Built-in safety: 18 blocked dangerous commands (rm -rf, git push --force, etc.)
  - 5s cooldown per button to prevent double-clicks
  - Circuit breaker: stops retry/continue after 3 attempts within 60s
  - Sidebar guard: prevents accidental clicks on chat list items
- Auto-Accept status reporting with click statistics

### Changed
- Message confirmation no longer echoes user text — now shows clean "✅ Message Sent, waiting for response..."
- Updated help text and Telegram menu to include `/autoaccept`

### Architecture
- New module: `src/autoaccept.js` — self-contained auto-accept engine with no external extension dependencies

## [1.0.0] - 2026-04-20

### Added
- Initial release
- Headless chat via Telegram (direct text or `/ask` command)
- File & image upload forwarding to agent
- IDE screenshot capture via CDP
- AI model switching with inline buttons (Gemini, Claude, etc.)
- File explorer with paginated directory browsing
- Workspace switching with automatic IDE restart
- Multi-language support (English, Turkish)
- Typing indicator during agent processing
- Cross-platform support (Linux, macOS, Windows)
- Agent stop command
- CDP-based response extraction with diff filtering
- Terminal command execution via `/cmd`
- Automated IDE lifecycle management (start, stop, trust workspace)
- PM2 production deployment support
