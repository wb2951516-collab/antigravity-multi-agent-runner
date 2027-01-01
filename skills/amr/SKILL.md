---
name: amr
description: Use when delegating coding tasks to local headless CLI executors (ZCode/GLM, Kimi Code, DeepSeek Harness) in isolated git worktrees, reviewing low-token guardrail reports, retrying with feedback, or merging/discarding delegated work via the amr CLI.
---

# AMR (Antigravity Multi-Agent Runner)

## Overview

Delegate well-scoped implementation tasks to local low-cost headless CLIs (`zcode`/`glm`, `kimi`, `kimi-think`, `dsh`) inside isolated git worktrees. Code enforces every guardrail (`scope`, `main-repo`, `test`, `timeout`); Antigravity reads only concise low-token reports to decide whether to merge, retry, or ask the user to discard.

**Core principle:** Deterministic checks belong in `amr` code; Antigravity focuses on task decomposition, spec quality, targeted review, and user-approved decisions.

## Command Quick Reference

All `amr` subcommands MUST run outside restricted sandboxes (worktrees live at `<repo>.amr-wt/<id>` and executors live outside the repo).

| Command | Purpose |
|---|---|
| `amr doctor [--probe start-plan] [--json]` | List configured executors, verify CLI `--help` contracts & ZCode fingerprint, and optionally probe headless Start Plan routing |
| `amr run --spec <path>` | Validate spec (rejects nested `pwsh -Command`), check overlap, create worktree & `worktree_links`, run preflight `test` baseline, run executor, evaluate guardrails |
| `amr retry <id> --feedback <file> [--executor <name>]` | Rework in the same worktree (resumes session if same executor & session id parsed; forces new session when switching `--executor`) |
| `amr report <id> [--diff [path...]] [--json]` | Layer 1 (~30-line summary incl. `BASELINE:` and `gate`) or Layer 2 (per-file diff, 8KB default cap, excludes lockfiles/build artifacts) |
| `amr merge <id> [--ack-gate <reason>] [--force]` | Stage only `allowed_paths`, require `--ack-gate` if `gate=WARN`, merge latest base branch in worktree, re-run tests, squash-merge to main, log to `merge.log`, safely unlink `worktree_links` then clean worktree/branch |
| `amr discard <id> --yes` | Export full backup patch (`discarded.patch`) then delete worktree and branch |
| `amr status [--json]` | Show all tasks, lifecycle (`RUNNING`/`ACTIVE`/`MERGED`/`DISCARDED`), live progress (phase/iter/files/tokens), and guardrail status |
| `amr watch <id> [--follow] [--json]` | Inspect live progress snapshot and event timeline of a task (`--follow` streams updates until completion) |

**Exit codes:** `0` success (`PASS` / `PASS_RECOVERED` / `UNVERIFIED`) | `2` validation/preflight error (executor not started) | `3` guardrail `FAIL` | `4` quota exhausted / rate limited (`PAUSED_QUOTA`, worktree preserved, does not consume retries) | `124` timeout | `1` other error.

## Standard Orchestration Workflow

### 1. Preflight & Model/Pool Routing
- When starting in a repo or after CLI updates, run `amr doctor` to verify executors, flags, ZCode standalone account credentials, and ZCode version/entry fingerprint (drift after a ZCode upgrade emits a warning so you can verify observer compatibility).
- Never modify any executor's own config files (`~/.zcode`, `~/.kimi-code`, `$DSH_HOME`). Switch models and quota pools exclusively by picking an executor profile (`glm`, `glm-flash`, `glm-53`, `kimi`, `kimi-think`, `zcode-ds-pro`, `dsh`) defined in `~/.amr/executors.yaml` or repo `.amr.yaml`.
- For ZCode profiles declaring `zcode_model`, `amr` injects a temporary read-only `provider_config` snapshot per run and audits the actual routed `providerId/modelId` from ZCode logs (`model-route` guardrail) to prevent silent fallback to a paid API pool.
- **Default Lean Headless Config for ZCode:** `amr` defaults `zcode` to `toolsearch_mode: auto` and `lean_headless: true` (`keep_plugins: []`), writing an isolated `.zcode/config.json` inside the task worktree (auto-excluded via `.git/info/exclude`, zero impact on ZCode Desktop) to disable non-whitelisted plugins/MCP servers and drastically reduce token overhead. Override per task via `keep_plugins` / `lean_headless` / `toolsearch_mode` / `workflow_mode` when a task genuinely needs a specific plugin or workflow mode.
- **Dispatch Routing Gate & Concurrency Cap (Headless `amr` vs. ZCode Desktop Handoff):**
  - **Use headless `amr run`** only for well-scoped, deterministic tasks: typically **<= 3–5 files** (single focused module), clear acceptance tests, and completable in **5–15 min**. For larger work, split into disjoint specs and dispatch in batches.
  - **Concurrency limit: at most 2 parallel headless tasks per repository (`<= 2` concurrent `amr run`).** Keep `allowed_paths` strictly disjoint, and include **exact entry signatures, key reference file paths, and edge-case constraints** in each task spec to minimize unfocused read-only exploration turns and token spend in large repos.
  - **Match reasoning tier & timeout to GLM-5.4 loop architecture:** GLM models only have **three** reasoning tiers: `low`, `high`, and `max`. `GLM-5.4` uses a loop architecture where a single deep-reasoning turn can legitimately take 5–13+ min. For `zcode`, `amr` defaults `max_timeout_sec` to `0` (no hard cap — wait for natural completion + auto-recover if the process hangs >15s after `turn.completed`) and streams live progress to `stderr` / `.git/amr/tasks/<id>/progress.json` / `timeline.log` (inspectable via `amr status` or `amr watch <id>`). If ZCode produces no matched log events within 45s, `amr` marks `OBSERVER_BLIND` and falls back to wait-without-killing instead of prematurely terminating healthy work. Let `amr` finish and notify before Antigravity intervenes; set an explicit `max_timeout_sec: <sec>` only when you intentionally want a hard cutoff.
  - **Use ZCode Desktop Handoff (do NOT force into headless `amr`)** whenever: (a) the user wants to consume the **Start Plan** pool and `amr doctor --probe start-plan` reports `UNAVAILABLE` (e.g. missing standalone Start Plan credential causing silent fallback to another pool), (b) the task spans many files/layers (e.g., 10+ files across SQL/shell/backend/tests) that benefit from ZCode's own subagent delegation, main-repo memory, or live steering, or (c) requirements are exploratory/interactive. In desktop handoff, Antigravity still drafts the spec and prepares an isolated branch/worktree if needed, the user runs it in ZCode Desktop, and Antigravity reviews the diff, runs tests, and merges.

### 2. Write a Valid Task Spec
Create a Markdown file with strict YAML frontmatter (unknown fields fail with exit code `2`):

```markdown
---
id: login-api
executor: kimi
allowed_paths:
  - src/auth/**
  - tests/auth/**
test: npm test -- auth
timeout_sec: 1800
max_timeout_sec: 0
---
## 目标
实现 `login(user)` 并补充单元测试。

## 约束
- 仅修改 `allowed_paths` 内文件，不要执行 `git commit`。

## 验收标准
- `npm test -- auth` 全部通过。
```

- `id`: `^[a-z0-9._-]+$`, unique across existing `.git/amr/tasks/`.
- `allowed_paths`: non-empty, narrow relative globs. Never use `**`, `*`, `/`, or `..`.
- `test`: executable test command string, YAML `|` multiline script block (executed via a temp `.ps1`/`.sh` with `pwsh -File` / `sh` so `$var` is never swallowed by outer quotes), or `{ none: "<explicit justification>" }`. **Never wrap `test` with `pwsh -Command` / `powershell -c`** — `amr` already runs `test` in `pwsh` and rejects nested `-Command` wrappers with exit `2` (`pwsh -File <script.ps1>` is allowed). Without an executable test, the highest possible status is `UNVERIFIED`.
- `preflight`: optional boolean (default `true`). Before starting the executor on `amr run`, `amr` runs `spec.test` once in the fresh worktree (after mounting `worktree_links`):
  - **Runner broken** (missing interpreter/module, shell syntax error, timeout, or `pytest exit=4` outside `allowed_paths`) → safely cleans the empty worktree and exits `2` (**zero tokens spent**). Note: TDD missing test files inside `allowed_paths` are automatically exempted as normal baseline `FAIL`.
  - **Baseline `FAIL`** → recorded in `BASELINE:` and dispatched normally (final verdict still requires `exit 0` for `PASS`).
  - **Baseline `PASS`** → dispatched normally; final passing test is tagged `already green at base` so Antigravity verifies new assertions were added.
- `worktree_links` (repo `.amr.yaml` or global `executors.yaml`): optional list of relative untracked dependency directories (e.g., `[backend/.venv, frontend/node_modules]`). `amr` mounts them as directory junctions (`mklink /J` / symlink) into each worktree, writes `.git/info/exclude`, rejects overlap with `allowed_paths` (exit `2`), warns (`LINKED-ENV WARN`) if mutated during execution, and **unlinks the junction node itself before any worktree removal** so main-repo environments remain intact.
- `timeout_sec`: soft observation threshold in seconds (default `1800`).
- `max_timeout_sec`: optional hard timeout ceiling in seconds. `0` means **no hard cap** (wait for natural completion; default for `zcode` CLI). Positive integers must be `>= timeout_sec`.
- `toolsearch_mode`: optional ZCode passthrough (`auto` | `native` | `local` | `off`; default `auto` for `zcode`).
- `workflow_mode`: optional ZCode passthrough (`disabled` | `onDemand` | `alwaysOn`; omitted by default).
- `lean_headless`: optional boolean (`true` | `false`; default `true` for `zcode`). When `true`, disables non-whitelisted plugins in an isolated worktree `.zcode/config.json` without touching desktop config.
- `keep_plugins`: optional string array of plugin IDs or short names to retain when `lean_headless: true` (e.g., `["context7"]`). Precedence across all four options: `spec > executor profile > cli config > built-in defaults`.
- For parallel tasks, keep concurrency **<= 2 per repository** and ensure `allowed_paths` are disjoint; overlapping paths are rejected with exit code `2`.
- **Spec quality tip (large repos):** Give exact function/class signatures, reference file paths, and expected return shapes in the spec body so the executor avoids 30+ blind read-only exploration turns.

### 3. Dispatch in Background (No Polling)
- Start `amr run --spec <path>` (or `amr retry <id> --feedback <file>`) as a background command via `run_command` (short `WaitMsBeforeAsync`, generous `NotificationTimeoutSeconds`), then wait for the completion notification.
- **Do NOT poll** `amr status` or run `sleep` loops while waiting.

### 4. Two-Layer Low-Token Review
1. Read Layer 1 first: `amr report <id>` (~30 lines: `STATUS`, `CHECKS` including `gate`, `BASELINE:`, `OUT-OF-SCOPE`, `GATE LOOSENED WARN`, `CHANGED`, `EXECUTION TIMELINE` including `mcp`, `tools/call`, `tokens` with `cache%` / `new` / `out` breakdown, `auto_closed=turn.completed`, `OBSERVER_BLIND`, failure tail <= 40 lines, executor final reply <= 600 chars, `SESSION`). Note: `amr` automatically injects a concise `.amr/WORKER_RULES.md` alongside `.amr/TASK_SPEC.md` in every worktree.
2. Inspect Layer 2 only for files that warrant code review: `amr report <id> --diff src/auth/login.js` (for `PASS_RECOVERED`, inspect the **full diff** of all changed files).
3. If `OBSERVER_BLIND` appears in the report or `amr watch <id>`, run `amr doctor` to check ZCode version fingerprint drift and log format compatibility.
4. Do NOT dump `.git/amr/tasks/<id>/raw.log` into context unless the summary cannot explain a crash.

### 5. Act on the Verdict (Hard Rules)
- **`PASS` (and spot-check clean):**
  - If `main-repo=WARN` appears (main workspace files or `LINKED-ENV WARN` shared directories changed while running), tell the user what changed and confirm the main working tree is clean before running `amr merge <id>`.
  - If `BASELINE: PASS` / `already green at base` appears, spot-check the test diff to verify the executor actually added/updated meaningful assertions rather than leaving a no-op test.
  - Run `amr merge <id>`. It re-merges the latest base branch in the worktree and re-runs tests before touching the base branch.
- **`gate=WARN` (Gate Loosening Detected — deleted test file, added `skip`/`xfail`/`only`/`todo`, or modified test config/script):**
  - **MANDATORY FULL DIFF REVIEW & COUNTERSIGN BEFORE MERGE:** `amr merge <id>` rejects merging `gate=WARN` with exit `2` unless `--ack-gate "<reason>"` (or `--force`) is supplied. Antigravity **MUST NOT** pass `--ack-gate` blindly: first run `amr report <id> --diff <hit files...>` to inspect the full diff of every flagged file. If the executor weakened tests to fake a green run, reject and `amr retry`; only if the change is genuinely justified, run `amr merge <id> --ack-gate "<concise verified reason>"` (recorded in the merge commit `Gate-Ack:` trailer and `.git/amr/merge.log`).
- **`PASS_RECOVERED` (process timed out or exited abnormally, yet in-scope changes & tests passed — exit code `0`):**
  - **MANDATORY FULL DIFF REVIEW BEFORE MERGE:** `amr merge <id>` permits merging `PASS_RECOVERED` without `--force`, but because the process terminated abnormally, code may be incomplete or only passing weak tests. Always inspect the full diff (`amr report <id> --diff`) across all changed files first. Only run `amr merge <id>` after confirming the implementation is complete and sound; otherwise write feedback and run `amr retry <id> --feedback <file>`.
- **`PAUSED_QUOTA` (exit code `4` — 5h/weekly quota exhausted or rate-limited):**
  - **Stop dispatching** additional queued tasks to the same exhausted pool immediately.
  - Read `amr report <id>` to inspect which pool hit the limit, what partial files are already safely preserved in the worktree (`CHANGED:`), and any `reset_hint`.
  - **Do NOT silently switch to a paid API pool (e.g., DeepSeek) without user consent** unless the user explicitly configured `on_quota_fallback` in `executors.yaml` or pre-approved automatic fallback for this session.
  - Report the preserved partial progress to the user and present three clear options:
    1. **Switch pool in-place (zero lost work):** `amr retry <id> --feedback <continue-note> --executor kimi` (or `kimi-think`) to finish remaining items on top of the existing worktree.
    2. **Wait for 5h/weekly reset:** leave the worktree and `session_id` untouched and resume later via `amr retry <id> --feedback <continue-note>`.
    3. **Desktop handoff (e.g., ZCode Start Plan pool):** user opens `<repo>.amr-wt/<id>` in ZCode Desktop to finish, then returns to Antigravity for `amr report <id>` and `amr merge <id>`.
  - Note: `PAUSED_QUOTA` attempts do **not** consume `max_retries`.
- **`FAIL` or review issues:**
  - Write a concise, actionable feedback markdown file and run `amr retry <id> --feedback <file>` (optionally `--executor <name>` to escalate to a stronger model; switching executors always starts a fresh session). For same-executor retries, `amr` automatically backfills `sessionId` from `progress.json` or ZCode logs and falls back in-place to a fresh session if `--resume` reports `Session not found` before any new file edits.
  - **Retry limit (default 3 retries):** When retries are exhausted (`exit 2`), STOP immediately and ask the user how to proceed. Never bypass the limit by creating a duplicate task id or raising `max_retries` silently.
- **`UNVERIFIED` or `--force` merge:**
  - Never run `amr merge <id> --force` without first reporting the unverified/failed checks to the user and receiving explicit approval.
- **Discarding a task:**
  - **MANDATORY USER CONSENT:** Never run `amr discard <id> --yes` on your own. Always summarize the state and ask the user for explicit approval first (even though `discard` writes `discarded.patch`).

## Common Mistakes & Red Flags

> Every rule upgraded from `prose only` to deterministic enforcement MUST include a real failure regression fixture under `test/fixtures/specs/`. Rows marked `prose only` represent the explicit backlog for future Shift-Left hardening.

| Rationalization / Mistake | Why It Violates the Contract | Enforced By |
|---|---|---|
| "Let me use `allowed_paths: ['**']` to avoid scope errors" | Defeats isolation; `amr` rejects overbroad globs with exit `2`. Always scope to exact directories/files. | `spec validator` |
| "Let me wrap `test:` with `pwsh -NoProfile -Command \"$x=...\"`" | Outer `pwsh -Command` expands `$x` to empty string and breaks the test command. Write the command directly or use a YAML `|` multiline block (`pwsh -File` is also allowed). | `spec validator` |
| "The repo has an untracked `.venv` / `node_modules`; let me just run `amr run` and hope the test finds it" | Isolated worktrees lack untracked deps and burn executor tokens before failing `test`. Declare `worktree_links` in `.amr.yaml`; `preflight` blocks broken runners at exit `2` before starting the executor. | `preflight` |
| "Let me include a `worktree_links` directory in `allowed_paths` so the executor can install packages" | Shared junctions point to the main repo; mutating them breaks isolation and contaminates sibling tasks. | `cli gate` + `guardrail` (`LINKED-ENV WARN`) |
| "Report shows `gate=WARN`, let me pass `--ack-gate ok` immediately to merge" | Defeats anti-sandbagging countersign. Always inspect the full diff of every flagged file via `amr report <id> --diff ...` before writing a verified `--ack-gate` reason (or retry if tests were weakened). | `cli gate` (blocks bare merge) + `prose only` (diff review depth) |
| "Let me poll `amr status` every 10s to see if it finished" | Wastes tokens and turns. Background `run_command` wakes you automatically upon completion. | `prose only` |
| "This attempt failed badly, I'll just `amr discard <id> --yes` and restart" | Destructive action without user consent. Always ask the user before running `amr discard`. | `cli gate` (`--yes` flag) + `prose only` (user consent) |
| "Retries hit 3, let me run a new task `id-v2` to keep trying" | Hides an unresolvable loop from the user. Stop and escalate to the user at retry limit. | `cli gate` (same id) + `prose only` (new id bypass) |
| "Tests failed on a minor thing, let me pass `--force` to merge anyway" | Bypasses deterministic guardrails. Never use `--force` without explicit user permission. | `cli gate` (`--force` flag) + `prose only` (user consent) |
| "It returned `PASS_RECOVERED` with exit 0, so I'll run `amr merge` directly" | The process exited abnormally; code may be half-written or passing only weak assertions. Always review the complete diff before merging `PASS_RECOVERED`. | `guardrail` (prominent notice) + `prose only` (diff review) |
| "Let me launch 4 parallel headless tasks in the same repo with vague specs" | Exceeds the `<= 2` concurrency cap, causes CPU/IO/rate-limit contention, and triggers dozens of exploratory turns. Batch at `<= 2` concurrent tasks and provide exact signatures/reference paths. | `cli gate` (path overlap) + `prose only` (concurrency cap) |
| "Let me read the entire `raw.log` to check what the executor did" | Blows up context tokens. Use `amr report <id>` then targeted `amr report <id> --diff <path>`. | `prose only` |
| "BigModel hit 5h limit (exit 4), let me silently switch to `kimi` / DeepSeek so the task finishes" | Spends paid API credits without consent. Stop, report preserved worktree progress, and ask the user (unless `on_quota_fallback` was explicitly enabled). | `guardrail` (exits 4 & preserves worktree) + `prose only` (pool consent) |
| "Let me pack a 10+ file multi-layer feature into one headless `zcode` spec" | Even with `max_timeout_sec: 0` and live observation, oversized multi-layer tasks cause excessive turns, merge risk, and quota burn. Split into disjoint `<= 3–5` file specs (max 2 concurrent) or hand off to ZCode Desktop. | `prose only` |
| "Let me configure `account:bigmodel-start-plan` for headless `amr run` without probing" | Headless Start Plan availability depends on ZCode version and standalone credentials; without verification it may silently fall back to a paid pool. Run `amr doctor --probe start-plan` first, and hand off to ZCode Desktop whenever it reports `UNAVAILABLE`. | `guardrail` (`model-route` FAIL on fallback) + `prose only` (pre-probe) |
