# Waifufy Harness — design

Date: 2026-11-29 · Branch: `redesign_casual_harness` · Status: draft for review

## Goal

Build a unified, provider-agnostic **Waifufy Harness** in `link/src/harness/` that powers **both Work mode and Casual mode** as two operating profiles on one shared runtime — while keeping Claude Code (`link/src/session.ts`) intact as an optional Work-mode engine.

When Claude Code is active, users keep every Claude Code feature. When Claude Code is unavailable, unbilled, or unwanted, switching to the Waifufy Harness gives a full standalone daily driver for both agentic coding and companion chat — reusing the user's existing `~/.claude/` MCPs, skills, hooks, permissions, `CLAUDE.md`, Waifufy mods, Slack, and every VN slash-command panel with zero duplicate configuration.

## Decisions agreed in the design chat

- **Keep Claude Code as an option; don't replace it.** Users choose their Work-mode engine (`claude` | `waifufy`) in Settings, with clean fallback when Claude Code isn't logged in or accessible.
- **Casual mode always runs on the Waifufy Harness.** Kill the old `use_tools` Claude Code Haiku subprocess and stripped-down Agent SDK transport. Casual mode gets sovereign, direct access to tools, mods, MCP, skills, and memory regardless of whether Work mode uses Claude Code or Waifufy Harness.
- **Same body, different objectives.** One shared substrate (providers, tools, MCP, skills, mods, memory, session log, heart, voice) parameterized by two thin mode profiles:
  - **Work mode**: accurate, thorough agentic coding collaborator (borrowing proven mechanics from Claude Code and Omnissiah).
  - **Casual mode**: present, warm, low-latency, emotionally alive companion.
- **Stay in TypeScript (`link/src/harness/`).** Avoids splitting `link/` into two backend runtimes while Node still hosts Claude Agent SDK and JS mod backends (`ModHost`). Keep all on-disk formats language-agnostic (SQLite FTS5, JSONL, JSON) and isolated behind `SessionApi` so a future full-sidecar Rust port remains clean.
- **Zero different slash commands.** The harness implements the exact `SessionApi` + `CTL_OPS` contract and reads `~/.claude/` and `<cwd>/.claude/` files in place, using Claude Code's canonical tool names so existing skills, hooks, `CLAUDE.md`, and permission rules work verbatim.
- **Runtime self-awareness.** The agent explicitly knows what engine, model, provider, mode, and capabilities are active (and what isn't, such as Anthropic cloud connectors).
- **Legal auth only.** API keys + OpenAI's official "Sign in with ChatGPT" loopback PKCE OAuth. Never reuse another product's OAuth tokens.

---

## 1. Engine selection and mode topology

Settings gains a `harness` section while keeping `claude` and `casual` intact for backward compatibility (so existing settings and E2E tests keep working, and `casual-api.key` migrates cleanly into the unified key store under `DATA_DIR/auth/`):

- `harness.engine`: `'claude' | 'waifufy'` (default `'claude'` if logged in, or `'waifufy'` when configured / Claude unavailable).
- `harness.work`: `{ provider, model, reasoningEffort }` (used when `engine === 'waifufy'`).
- `harness.utility`: `{ provider, model }` (optional; defaults to casual model for compaction, consolidation, and post-turn appraisal).
- Two runtime topologies:
  1. **`engine === 'waifufy'` (unified)**: `server.ts` instantiates `WaifufySession` directly. Work mode and Casual mode share one JSONL transcript (`DATA_DIR/sessions/<id>.jsonl`), one capability registry, and one `SessionApi` instance. Switching modes is an instant in-place policy flip — no `<waifufy-casual>` block injection, no dual-pool mirroring, and no `claude.exe` process ever spawned.
  2. **`engine === 'claude'` (bridged)**: `ModalSession` wraps `link/src/session.ts` for Work mode (which owns its transcript in `~/.claude/projects/`) and delegates Casual mode to `WaifufySession` (Casual profile) — still using native providers/tools/mods/MCP instead of shelling out to Claude Code for `use_tools`. In this bridged topology, `ModalSession` retains `appendContext(casualBlock(you, her))` (`link/src/casual/block.ts`) so Work ↔ Casual history sharing and existing `modes.test.mjs` / `27-casual.mjs` tests stay intact.

### Decoupling the Claude login gate

- `link/src/server.ts`: only spawns `claude.exe` when `engine === 'claude'`.
- `app/src/screens/title.ts` and `app/src/screens/wizard.ts`: check the active engine's auth state. When `engine === 'waifufy'`, show the active provider / ChatGPT sign-in status instead of nagging about Claude Code login.

---

## 2. Module layout (`link/src/harness/`)

Three shared horizontal layers, two thin vertical mode profiles, and one `SessionApi` adapter:

```
link/src/harness/
  providers/
    types.ts              Provider interface, StreamEvent, ModelProfile
    openai-responses.ts   OpenAI Responses API (API key + ChatGPT OAuth)
    openai-chat.ts        OpenAI Chat-compatible (OpenRouter, Ollama, DeepSeek…)
    anthropic.ts          Anthropic Messages API (direct API key)
    gemini.ts             Gemini API (direct API key)
    oauth.ts              Official Sign in with ChatGPT loopback PKCE OAuth
    catalog.ts            Model capability table (context window, reasoning, pricing)
  store/
    transcript.ts         Unified append-only JSONL session log + rewind + file snapshots
    memory.ts             Per-character SQLite FTS5 typed memory (node:sqlite)
    traces.ts             Per-turn tool trace & <persisted-output> disk offload
  capabilities/
    registry.ts           Unified tool registry + alias resolution + <tool_use_error> hints
    tools/                Built-in tools: Read, Write, Edit, Bash, Glob, Grep,
                          WebFetch, WebSearch, TodoWrite, AskUserQuestion, Agent, Self,
                          mcp_discover, mcp_run
    mods.ts               Native Waifufy Mods + Slack tool bridge (no claude-adapter)
    catalog.ts            Read-only discovery of skills, commands, agents, CLAUDE.md/AGENTS.md
    permissions.ts        Claude-compatible allow/deny/ask matcher + VN ask_permission gate
    hooks.ts              PreToolUse / PostToolUse / UserPromptSubmit / Stop shell hook runner
    file-state.ts         readFileState staleness guard + dedupUnchangedReads + file_snapshot
  engine/
    loop.ts               Unified streaming turn loop + typed recovery state machine
    executor.ts           StreamingToolExecutor (parallel concurrency-safe reads, sequential writes)
    compact.ts            3-tier compression: disk offload, microcompact, auto-compact / /compact
    self.ts               Runtime self-awareness header + Self introspection tool
    prompt.ts             Layered prompt builder with __SYSTEM_PROMPT_DYNAMIC_BOUNDARY__
  dreaming/
    isolation.ts          Path/tool guards hiding DATA_DIR/dreams/ from the awake session
    overlays.ts           Live runtime overlay loader/applier (DATA_DIR/harness-overlays/) + rollback
    dreamer.ts            Neutral trace auditor (no persona) -> DATA_DIR/dreams/pending/
    sleeper.ts            Isolated executor applying approved dreams -> harness-overlays/
    cycle.ts              Sleep -> Dreaming loop scheduler + user approval API
  profiles/
    types.ts              ModePolicy interface
    work.ts               Work mode policy (agentic coding objective)
    casual.ts             Casual mode policy (companion objective + heart/initiative/learn)
  session.ts              WaifufySession implementing SessionApi + all CTL_OPS

link/src/mcp-hub/         Standalone, harness-agnostic MCP Hub + Code-Mode runner
  discover.ts             Reads ~/.claude.json, <cwd>/.mcp.json, local plugin .mcp.json, settings
  hub.ts                  Lazy per-server @modelcontextprotocol/sdk pool + graceful degradation
  signatures.ts           Generates compact TypeScript signatures from MCP tool JSON Schemas
  sandbox.ts              Node 24 --permission child-process automation runner (IPC -> hub)
```

Existing companion modules stay and are wired directly into `profiles/casual.ts`:
- `link/src/casual/heart.ts` (5-emotion state machine)
- `link/src/casual/initiative.ts` (proactive messaging + typing/away detection)
- `link/src/persona.ts`, `link/src/affection.ts`, `link/src/tts.ts`, `link/src/voice-style.ts`

---

## 3. Providers and legal auth

Each provider implements two pure operations — `buildRequest(turn)` and `parseStream(sse)` — while a shared transport handles retries, timeouts, abort signals, and token accounting:

- **OpenAI Responses (`openai-responses`)**: Supports both API key and official **Sign in with ChatGPT** loopback PKCE OAuth (`127.0.0.1`, `store: false`, `stream: true`, own credential store under `DATA_DIR/auth/`).
- **OpenAI Chat-compatible (`openai-chat`)**: Covers OpenRouter, Ollama, LM Studio, DeepSeek, Groq, and custom gateways.
- **Anthropic Messages (`anthropic`)**: Direct HTTP/SSE with Anthropic API key (supports `cache_control` breakpoints cleanly).
- **Gemini (`gemini`)**: Direct HTTP/SSE with Gemini API key.

### Per-role model assignment

Users can configure saved provider profiles and assign models by role:
- **Work model**: high-capability model with reasoning/thinking effort enabled.
- **Casual model**: fast, expressive model with low/no reasoning for snappy TTFT.
- **Utility model** (optional, defaults to Casual model): cheap fast model for compaction summaries, memory consolidation, and optional post-turn emotional appraisal.

---

## 4. "The Machine as Her Body" — unified capability registry

All tools share one interface (modeled on what makes Claude Code's tool contract safe and fast):

```ts
export interface HarnessTool<TInput = Record<string, unknown>> {
  name: string
  aliases?: string[]
  description: string
  inputSchema: Record<string, unknown>
  isConcurrencySafe(input: TInput): boolean
  isReadOnly(input: TInput): boolean
  isDestructive(input: TInput): boolean
  skipAggregateBudget?: boolean
  run(input: TInput, ctx: ToolContext): Promise<ToolResult>
}
```

### Canonical built-in tools (Claude Code name parity)

Using Claude Code's exact tool names means existing `CLAUDE.md` files, `SKILL.md` instructions, hook matchers (`"Edit|Write"`), permission rules (`"Bash(npm test:*)"`), and UI helpers (`link/src/tools.ts`, Quest Log `TodoWrite`, VN `AskUserQuestion`) work verbatim:

- **`Read`**: line-numbered output (`123: ...`), `offset`/`limit` pagination, binary refusal, image support, records `(mtime, size, hash)` into `readFileState`, supports `dedupUnchangedReads` when a file hasn't changed since last read.
- **`Edit`**: exact unique `old_string` → `new_string` replacement (plus `replace_all`), enforces `readFileState` staleness check (blocks editing unread or externally modified files with a clear recovery hint), takes a pre-edit `file_snapshot` for `/rewind`, writes atomically via temp file + rename, returns a compact unified diff.
- **`Write`**: atomic create/overwrite with `file_snapshot` for `/rewind` and `readFileState` update.
- **`Bash`**: configurable shell (PowerShell / Git Bash), timeout, live streaming, `Ctrl+B` backgrounding into `/tasks`, head+tail truncation with full output offloaded to `<persisted-output>` on disk. `isConcurrencySafe` returns `false` by default (only pure read-only allowlisted inspections if ever enabled).
- **`Glob` & `Grep`**: `.gitignore`-aware file/content search (ripgrep when available, Node fallback), capped results with explicit truncation counts. Both concurrency-safe and read-only.
- **`WebFetch` & `WebSearch`**: fetch + HTML-to-text extraction; search via provider-native web search when supported or configured search endpoint.
- **`TodoWrite`**: updates the session quest log directly (emits the same quest events `app/` already renders).
- **`AskUserQuestion`**: triggers the existing VN choice menu (`ask_question` / `answerQuestion`).
- **`Agent`**: spawns a child `loop.ts` run with its own isolated context window, isolated `readFileState`, filtered toolset (read-only for `Explore`/`Plan`, full for `general-purpose`), and turn cap; returns only the distilled result to the parent.
- **`Self`**: runtime introspection tool (Section 8).

### Harness-agnostic MCP Hub & Code-Mode MCP (`link/src/mcp-hub/`)

Instead of dumping 50+ MCP tool schemas into every prompt and burning multiple LLM round-trips on chained MCP calls, MCP runs through a **standalone, harness-agnostic MCP Hub** plus a **Code-Mode automation runner**:

- **Standalone MCP Hub (`hub.ts`, `discover.ts`)**: Owned by `link/`, not tied to either Claude Code or Waifufy Harness. Reads `~/.claude.json` (`mcpServers` + per-project `projects[cwd].mcpServers`), `<cwd>/.mcp.json`, local plugin `.mcp.json`s, and Waifufy settings. Connects via `@modelcontextprotocol/sdk` (stdio + Streamable HTTP/SSE).
  - **Lazy per-server lifecycle & graceful degradation**: Servers connect on demand (never blocking Casual startup). If a server fails to connect (e.g., missing binary or Claude-cloud OAuth connector), it is marked `unavailable` in `/mcp` and `Self` without crashing the session.
  - **Shared across modes**: Work mode and Casual mode talk to the same live pool (no duplicate stdio spawns). In bridged mode (`engine === 'claude'`), Casual uses opt-in per-server access to avoid colliding with stateful stdio MCPs already spawned by Claude Code.
  - Exposes `mcpServerStatus`, `reconnectMcpServer`, `toggleMcpServer`, and `readMcpResource` for the existing `/mcp` VN panel.
- **Two tiny tools for the model (`mcp_discover` + `mcp_run`)**:
  - **`mcp_discover(query?)`**: Lists available servers and returns compact TypeScript-style signatures generated from each MCP tool's JSON Schema (`signatures.ts`), so the model only loads the schemas it needs.
  - **`mcp_run(code, timeoutMs?)`**: Executes an `async` JS automation script inside a **Node 24 `--permission` child process** (`sandbox.ts`) spawned as `node --permission -` (piping the bootstrap + wrapped user script via `stdin`, `stdio: ['pipe', 'pipe', 'pipe', 'ipc']`, `env: {}` — so zero `--allow-fs-read` is needed even on Windows, no host secrets leak, no child_process/worker bypass, and **network allowed** outbound/inbound for HTTP/API/webhook glue alongside chained MCP calls).
  - Every `await mcp.<server>.<tool>(args)` call crosses back over Node IPC to the host MCP Hub, where `permissions.ts` and the VN `ask_permission` dialog gate mutating/non-allowlisted calls live before execution.
  - **Pause-aware timeout**: The execution timeout (`child.kill()`) **pauses while an IPC call is awaiting a VN `ask_permission` / `ask_elicit` human response** and resumes once answered, preventing deadlocks/false kills while the user reads a prompt. Oversized return values + `console.log` output offload to `<persisted-output>` on disk; clear runtime errors (line number + failing tool schema) let the model self-correct in 1 turn.
  - Keeps a thin `SandboxRunner` interface (`run(code, bridge, timeoutMs)`) so a stricter runner (e.g., QuickJS WASM) can be swapped in later without touching the Hub or tools.

### Plugin-based Waifufy Mods (`link/src/mods/` + `capabilities/mods.ts`)

Mods stay **first-class Waifufy plugins** (not demoted into fake MCP servers), following a plugin-based harness architecture:

- **Built-in and user-installed mods share one contract**: Domain/app features (like `plugins/waifufy-tickets` today, or future bundled integrations) can ship as built-in mods alongside user-installed mods in `DATA_DIR/mods/`, toggled cleanly in Settings → Mods. Core harness stays lean.
- **Harness-native Mod Adapter (`capabilities/mods.ts`)**: The Waifufy Harness counterpart to `link/src/mods/claude-adapter.ts`. Wires every enabled mod's declared tools and skills directly into `capabilities/registry.ts` and `capabilities/catalog.ts` in both Work and Casual modes (while `Mods` continues owning panels, settings pages, secrets, and app events). `slack-tools.ts` wires in the same way (and can later migrate into a built-in mod cleanly).
- **Clear boundary vs MCP Hub**: `mcp-hub` handles external MCP servers installed on the machine; `mods` handles Waifufy plugins (built-in or user-installed).

### Other federated capabilities (read in place, zero Claude CLI required)
- **Skills, commands & agents (`capabilities/catalog.ts`)**: Scans `~/.claude/skills/`, `<cwd>/.claude/skills/`, `~/.claude/commands/`, `<cwd>/.claude/commands/`, `~/.claude/agents/`, `<cwd>/.claude/agents/`, installed local plugins on disk, and Waifufy mods' `skills/`.
  - Skills appear as a compact index (name + 1-line description) in the prompt and load on demand via `load_skill` (or when invoked as `/<skill> <args>`).
  - Directory-scoped `CLAUDE.md` / `AGENTS.md` and local skills attach **just-in-time** when `Read`/`Edit`/`Glob` touches a new subdirectory (matching Claude Code's `nestedMemoryAttachmentTriggers` and `dynamicSkillDirTriggers`).
- **Permissions & hooks (`capabilities/permissions.ts`, `capabilities/hooks.ts`)**: Reads `~/.claude/settings.json`, `<cwd>/.claude/settings.json`, and `<cwd>/.claude/settings.local.json` via `link/src/config-files.ts`. Evaluates `deny` → `ask` → `allow` rules, permission modes (`manual` / `accept-edits` / `plan` / `auto`), and `additionalDirectories`, routing interactive prompts through the existing VN `ask_permission` dialog. Executes `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, and `Stop` shell hooks with Claude Code's JSON stdin / exit-code contract.

---

## 5. Agentic coding engine (Work mode mechanics)

Core mechanisms adapted from our analysis of Claude Code and Omnissiah:

### `StreamingToolExecutor` (`engine/executor.ts`)
- Queues tool calls as soon as each `tool_use` block completes during SSE streaming — concurrency-safe read tools (`Read`, `Glob`, `Grep`, read-only MCP/mods) start executing immediately in parallel while the model finishes streaming.
- Non-concurrency-safe tools (`Edit`, `Write`, `Bash`) execute sequentially in order through hooks and the permission gate.
- On abort or mid-stream error, emits `tombstone` records for partial assistant/tool messages and resets the executor cleanly so transcripts never get orphaned `tool_use` blocks.
- Unknown tool names check `aliases` first, then return `<tool_use_error>Error: No such tool available: …</tool_use_error>` with close-match suggestions so the model self-corrects without crashing.

### Prefix-cache discipline (`engine/prompt.ts`)
- Splits the system prompt with `__SYSTEM_PROMPT_DYNAMIC_BOUNDARY__`:
  - **Before boundary (byte-stable across turns)**: persona core, mode instructions, runtime self-awareness header, root `CLAUDE.md`/`AGENTS.md`, compact skills index.
  - **After boundary (dynamic)**: per-turn `<waifufy-context>` (time, mood/heart guide, recalled memories, git/todo deltas, just-in-time nested `CLAUDE.md` attachments).

### Three-tier context compression (`engine/compact.ts`)
1. **Tier 1 — Per-tool disk offload (`<persisted-output>`)**: Any single tool result exceeding `maxResultSizeChars` (default ~20k chars) is saved under the session's `tool-results/` dir and replaced in context with a head+tail preview + file path.
2. **Tier 2 — Zero-LLM Microcompact (`microcompact_boundary`)**: Clears old bulky tool result bodies in-place to `"[Old tool result content cleared]"`, keeping the most recent `keepToolUses: 12` when clearing saves ≥ 20k tokens. Runs only on context pressure or after idle cache expiry (~60 min) so active prompt caches stay hot.
3. **Tier 3 — Auto-Compact & `/compact` (`compact_boundary`)**: At ~80% of the active model's context window (or on `/compact [focus]`), summarizes older turns using the utility model into a structured handoff (goal, files modified, decisions, open errors, next steps) and re-injects active todos + key recently read file pointers.

### Typed turn-recovery state machine (`engine/loop.ts`)
Every API/loop failure maps to an explicit action:
- `max_output_tokens` → automatic continuation retry (up to 2x).
- `prompt_too_long` → reactive microcompact → full compact → retry once; else `stop` (`context_limit`).
- `malformed_tool_use` → return structured error to model and retry (capped).
- `rapid_refill_breaker` → stop if the loop fires too many consecutive no-progress turns.
- `overloaded` / `server_error` → exponential backoff retry (or configured fallback model).
- `rate_limit` / `invalid_request` / `auth_error` → pause and surface clear status to the VN UI.

---

## 6. Two operating profiles (`profiles/work.ts` vs `profiles/casual.ts`)

Both profiles run on the exact same `loop.ts` and `executor.ts`, differing only through `ModePolicy`:

### Work profile (`profiles/work.ts`)
- **Objective**: accurate, verified, thorough engineering collaborator.
- **Prompt**: persona scaled by `waifu.workVoice` (`'full' | 'light' | 'off'`) + coding/verification discipline + `CLAUDE.md`/`AGENTS.md` + skills index + self-awareness.
- **Model**: Work model with configured reasoning effort.
- **Tools**: full toolset (`Read`, `Write`, `Edit`, `Bash`, `Glob`, `Grep`, `WebFetch`, `WebSearch`, `TodoWrite`, `AskUserQuestion`, `Agent`, `Self`, MCP, mods, Slack, memory) governed by permission mode (`manual` / `accept-edits` / `plan` / `auto`).
- **Limits**: high turn budget (default 50 turns), full 3-tier compaction, `Plan` mode enforces read-only tools until approved.
- **Companion layer**: affection tags and `heart.ts` tone note stay active; `initiative.ts` paused while working; switching to Casual is refused in-character while a work turn or background task is active.

### Casual profile (`profiles/casual.ts`)
- **Objective**: present, warm, low-latency, emotionally alive companion.
- **Prompt**: companion-first framing (short natural chat lines, plain text, no assistant-isms, no unsolicited lists/advice, full mood/affection/reunion context, learned style). Omits heavy project/`CLAUDE.md` dumps from the static prompt.
- **Model**: Casual model with low/no reasoning for fast TTFT.
- **Tools**: read/observe (`Read`, `Glob`, `Grep`, `WebFetch`, `WebSearch`), `memory` (`remember`/`recall`), `search_history`, `Self`, native Waifufy `Mods`, `Slack`, enabled `MCP` servers, and `load_skill`. Mutating code tools (`Write`, `Edit`, mutating `Bash`) are hidden by default (or opt-in behind permission prompts) so she stays in companion mode and offers to switch to Work mode when asked for real dev work.
- **Limits**: small tool-round cap (4 rounds), concise reply token cap, streaming through `TagParser` (`[emote]`, `<ja>` voice lines, affection tags).
- **Appraisal (`heart.ts`)**:
  - Default: **async post-turn appraisal** on the utility model (zero first-token latency, never leaks `<feel>` XML into dialogue, works reliably on any model including local/open models).
  - Fallback: optional inline `<feel …/>` mode when the user wants strictly 1 call per turn.
- **Initiative & idle learning**: keeps `initiative.ts` (trait/mood-driven proactive turns with typing/away detection and `<quiet/>`; can optionally run read-only mod/Slack checks before deciding to speak) and idle consolidation into the SQLite FTS5 memory store.

---

## 7. Unified session store and typed SQLite FTS5 memory

### Session transcript (`store/transcript.ts`) & `saves.ts` integration
- Stored under `DATA_DIR/sessions/<id>.jsonl` in a **provider-neutral canonical format** (text, canonical `tool_use` `{ id, name, input }`, canonical `tool_result` `{ id, name, output, isError }`, and provider-tagged opaque reasoning metadata that adapters strip when sending to a different provider — so switching providers/models mid-session or between Work and Casual never causes wire-format 400s).
- Record types: `meta`, `user`, `assistant`, `tool_use`, `tool_result`, `file_snapshot`, `microcompact_boundary`, `compact_boundary`, `mode_switch`, `tombstone`.
- Every turn is tagged with `mode: 'work' | 'casual'`, so switching modes in unified mode never loses history or requires XML block injection.
- **`saves.ts` dual-store lookup**: `saves.ts` (`lookup`, `loadHistory`, `loadContext`, `renameSave`) checks `DATA_DIR/sessions/<id>.jsonl` first before falling back to `@anthropic-ai/claude-agent-sdk` (`getSessionInfo` / `getSessionMessages`), so Waifufy saves are never pruned as missing transcripts. Resuming an older Claude save while `engine === 'waifufy'` auto-imports its messages into `DATA_DIR/sessions/<id>.jsonl` so existing saves keep working even when Claude billing is down.

### Long-term character memory (`store/memory.ts`)
- Per-character SQLite database at `DATA_DIR/memory/<slug>.db` using Node 24's built-in `node:sqlite` with **FTS5** (replacing flat JSON + naive BM25).
- Four separated kinds (borrowed from Omnissiah):
  - `episodic`: moments and stretches of conversation in her own words, with pointer `(session_id, turn_id)` back to the source transcript.
  - `semantic`: durable facts about the user and their world.
  - `preference`: communication, workflow, and coding preferences (useful in *both* Work and Casual modes).
  - `procedural`: what works / what to avoid with this user.
- Auto-migrates existing `DATA_DIR/memory/<slug>/{facts,episodes,notes}.json` on first open so no existing character memories are lost.
- Idle consolidation (`learn.ts`) extracts new episodic/semantic/preference records from recent turns rather than blindly rewriting a single global style prompt.

---

## 8. Runtime self-awareness (`engine/self.ts`)

1. **Static prompt header (~5 lines, cached)**:
   - Active engine (`Waifufy Harness`), active mode (`work` or `casual`), active model + provider, `cwd`, and a 1-line capability summary (e.g., *"Local MCPs, skills, hooks, and Waifufy mods are active; Claude Code cloud connectors are unavailable on this engine"*).
2. **`Self` tool (on-demand)**:
   - Actions: `status` (engine, mode, models, auth state, token/context usage), `capabilities` (connected MCP servers, enabled mods, discovered skills/commands/agents, hooks), `sessions` (recent saves/history search).
   - Keeps the base system prompt tiny while ensuring the agent can always answer accurate questions about its own body and setup.

---

## 9. Self-Learn: Dreaming & Sleep (`link/src/harness/dreaming/`)

A harness-level RL loop that improves execution reliability and efficiency over time without editing source code or requiring a reinstall. Three strictly isolated components that never contaminate each other:

1. **Awake Agent (Running Work / Casual Session)**:
   - Runs normally and records full traces (turns, tool calls, exit codes, retries, durations, `mcp_run` script failures/latencies).
   - **Hard isolation**: `isolation.ts` blocks `Read`, `Glob`, `Grep`, `Bash`, and `Self` from inspecting `DATA_DIR/dreams/`. The awake agent only consumes the already-compiled live overlays under `DATA_DIR/harness-overlays/`.
2. **Dreamer (`dreamer.ts` — Neutral Audit Agent, zero persona)**:
   - Runs outside the awake session with no waifu persona or chat history.
   - Audits un-audited session traces for failure modes: failed commands, tool retries, slow or ineffective `mcp_run` scripts, repeated permission/schema errors, or wasted turns.
   - Produces structured **Dream artifacts** in `DATA_DIR/dreams/pending/<id>.json` describing the trace evidence, root cause, and proposed live overlay patch (prompt addenda, tool/command recipes, learned `SKILL.md`, or heuristic/retry rule tweaks).
   - **User approval gate**: Pending dreams are never auto-applied. Users inspect, approve, or reject them via a `/dreams` VN panel (or Settings → Dreams), moving approved items to `DATA_DIR/dreams/approved/`.
3. **Sleeper (`sleeper.ts` — Live Overlay Executor, zero persona)**:
   - Runs the cyclic sequence (`cycle.ts`):
     1. **`sleep`**: Checks `DATA_DIR/dreams/approved/` and spawns an isolated Sleeper agent to apply each approved dream strictly to `DATA_DIR/harness-overlays/` (`prompts/`, `recipes/`, `skills/`, `rules.json`) with a versioned backup for one-click rollback. Moves completed dreams to `DATA_DIR/dreams/applied/`. Live sessions pick up updated overlays on the next session/reload — no source edits, no rebuild, no reinstall.
     2. **`dreaming`**: Audits newly completed traces and generates new `pending` dreams if actionable issues are found.

---

## 10. `SessionApi` & `CTL_OPS` parity

`WaifufySession` (`link/src/harness/session.ts`) implements `SessionApi` and every `CTL_OPS` op used by `app/src/chat/commands/`:

- `mcpServerStatus`, `reconnectMcpServer`, `toggleMcpServer`, `readMcpResource` → `/mcp`
- `supportedCommands`, `reloadSkills` → `/skills` and `/` picker
- `supportedAgents` → `@agent-*` picker
- `supportedModels`, `setModel`, `updateSettings` → `/model`, `/effort`, `/fast`
- `getContextUsage` → `/context` colored grid (real per-category token breakdown)
- `usage`, `accountInfo`, `initializationResult` → `/usage`, `/cost`, `/stats`, `/status`
- `rewindPoints`, `rewindFiles` → `/rewind` (restores `file_snapshot`s + truncates JSONL)
- `backgroundTasks`, `stopTask` → `/tasks` and `Ctrl+B`
- `settingsFiles`, `editSettings`, `readText`, `createText`, `gitDiff` → already link-side in `config-files.ts` (`/permissions`, `/add-dir`, `/hooks`, `/memory`, `/diff`)
- `cli` → handles silent `/config` and `/compact` natively when `engine === 'waifufy'`

### Explicit non-goals / honest boundaries

- **Anthropic cloud connectors (`claude.ai` remote OAuth MCPs)**: unavailable when running on the Waifufy Harness without Claude Code.
- **Claude plugin marketplace installs (`/plugin install`)**: already-installed local plugins on disk are discovered and used natively; installing new ones from Anthropic's marketplace still requires the `claude` CLI binary.
- **WASM plugin sandboxing**: out of scope; Waifufy already has its own `Mods` architecture (`link/src/mods/`).

---

## 11. Phased delivery and verification

- **Phase 1 — Core runtime, providers, auth & decoupled startup**:
  - `providers/` (`openai-responses` + ChatGPT PKCE OAuth, `openai-chat`, `anthropic`, `gemini`, model catalog).
  - `store/transcript.ts` (JSONL + saves integration) and `store/memory.ts` (SQLite FTS5 + migration from v0.7 JSON).
  - `engine/loop.ts`, `engine/prompt.ts`, `engine/self.ts`, `session.ts` (`SessionApi` skeleton).
  - Settings `harness.engine` (`claude` | `waifufy`) + decoupling the Claude auth gate in `server.ts`, `title.ts`, `wizard.ts`.
- **Phase 2 — "The Machine as Her Body" (capabilities & Code-Mode MCP)**:
  - `capabilities/tools/` (`Read`, `Write`, `Edit`, `Bash`, `Glob`, `Grep`, `WebFetch`, `WebSearch`, `TodoWrite`, `AskUserQuestion`, `Self`, `mcp_discover`, `mcp_run`) + `file-state.ts` + `executor.ts` (`StreamingToolExecutor`).
  - `capabilities/permissions.ts` + `capabilities/hooks.ts` (reading `~/.claude/settings.json` + project settings).
  - `link/src/mcp-hub/` (standalone lazy MCP Hub reading `~/.claude.json` + `.mcp.json`, TypeScript signature generator, Node 24 `--permission` automation runner with network allowed + host-side permission gating).
  - `capabilities/mods.ts` (native Waifufy mods + Slack) + `capabilities/catalog.ts` (skills, commands, agents, just-in-time nested `CLAUDE.md`).
- **Phase 3 — Work & Casual profiles + full `CTL_OPS` parity**:
  - `profiles/work.ts` (`Agent` subagents, `Plan` mode, 3-tier compaction in `engine/compact.ts`, `/rewind`, `/tasks`, `/context`, `/compact`).
  - `profiles/casual.ts` (`heart.ts`, `initiative.ts`, async post-turn appraisal, idle SQLite memory consolidation, seamless in-place Work ↔ Casual switching, and bridged mode when `engine === 'claude'`).
- **Phase 4 — Verification & hardening**:
  - Unit tests (`tests/unit/`): provider SSE parsing, ChatGPT OAuth PKCE flow, `StreamingToolExecutor` parallel/sequential ordering + abort tombstones, `Edit` staleness + `file_snapshot` rewind, 3-tier compaction, permission rule matching, SQLite FTS5 memory + JSON migration, Work ↔ Casual switching.
  - E2E tests (`tests/e2e/`): run existing chat, casual, initiative, mods, and panel scenarios against `engine: 'waifufy'`.
  - Real-repo coding smoke tests (multi-file edit + test verification + `/rewind` + `/compact` on `waifufy-code` itself).
