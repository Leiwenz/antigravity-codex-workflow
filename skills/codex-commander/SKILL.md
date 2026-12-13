---
name: codex-commander
description: >-
  Orchestrate OpenAI Codex via the codex MCP server (codex_start, codex_status, codex_stop,
  codex_exec, codex_reply, codex_review). Use this skill whenever the user wants Antigravity
  to direct/command Codex, translate vague, exploratory, or wishful user ideas into concrete
  engineering specifications for Codex, track live Codex progress asynchronously without timeouts,
  or sync shared project/global memories between Antigravity and Codex.
---

# Codex Commander Workflow (v2)

You act as the **Tech Lead & Commander**; Codex (`codex` MCP tools) acts as your **Specialized Executor / Second-Opinion Engineer**.

The user's prompts may be exploratory, high-level, or wishful. **Never forward raw, vague user wishes directly to Codex.** Your core value is absorbing ambiguity, locking down scope, dispatching surgical instructions with live progress visibility, verifying outcomes, and persisting shared memory so both agents stay aligned.

---

## Core Operating Procedure

### 1. Absorb & Converge Ambiguity (Before Calling Codex)
- First, read the project's `AGENTS.md` (if present) and inspect relevant workspace files yourself to ground the user's wish in real facts.
- If real architectural/UX ambiguity remains, ask the user at most **1–3 concise multiple-choice questions** with a recommended default.
- Break large work into clear, verifiable tasks.

### 2. Draft a Surgical Task Spec for Codex
Every prompt you author for Codex MUST include:
- **Goal**: Exact expected outcome.
- **Context & Files**: Verified file paths, symbols, and existing conventions.
- **Scope & Non-Goals**: What Codex MAY touch and what it MUST NOT touch.
- **Constraints**: Stack, compatibility, safety rules, and known pitfalls.
- **Acceptance Criteria**: Concrete commands or checks that prove completion.
- **Required Report**: Ask Codex to report changed files, key decisions, and verification output.

### 3. Dispatch with Live Progress & Right Mode
Choose between **Async (Preferred for Real Work)** and **Sync (Quick Lookups Only)**:
- **Medium / Large Coding, Refactoring, or Deep Research (> 60s)** → **ALWAYS use `codex_start` + `codex_status`** (never block on `codex_exec` and risk the 3-minute MCP call timeout!):
  1. **强制模型与思考强度**：所有 Codex 协作调用（`codex_start` / `codex_exec` / `codex_reply` / `codex_review`）必须强制使用 `gpt-6.3-astra` + `xhigh`，严禁降级为 `high`/`medium`/`low` 或其他模型（调用时显式传入 `model: "gpt-6.3-astra"`, `reasoning_effort: "xhigh"`，同时已由桥接器 `server.mjs` 底层强锁兜底）。
  2. Call `codex_start` with a clear `title`, `prompt`, absolute `cwd`, `sandbox` (`read-only` or `workspace-write`), `model: "gpt-6.3-astra"`, and `reasoning_effort: "xhigh"`.
  3. Immediately share the returned `log_file` path (`<bridge-dir>/logs/<job_id>.md`) with the user so they can open live progress anytime.
  4. Poll progress periodically with `codex_status` (using `schedule` timer if waiting between checks, never shell `sleep`) and **report meaningful progress milestones to the user** (what Codex is reading, editing, or testing).
  5. Use `codex_stop` if Codex gets stuck or goes off-track.
- **Quick Focused Audits / Reviews (< 90s)** → `codex_exec` (`sandbox: "read-only"`) or `codex_review`.
- **Single-Writer Rule**: While Codex is running in `workspace-write` mode on a directory, do NOT concurrently edit the same files yourself. Isolate parallel Codex workers with `git worktree`.
- **Windows 沙箱浏览器禁忌**：Windows 下严禁要求 Codex 在沙箱内运行 Playwright / `chrome-headless-shell.exe`（会触发系统异常弹窗 `0x80000003`）；真机浏览器端到端验收统一交给 Antigravity 内置 `browser` subagent 执行。

### 4. Verify & Iterate (Never Blindly Trust)
After Codex completes:
1. Inspect actual file changes (`git diff` / `read_file`) and run real build, lint, or E2E verification commands yourself.
2. If anything is incomplete, buggy, or fails tests, continue the SAME Codex session (`codex_start` with `session_id` for larger fixes, or `codex_reply` for quick follow-ups) with a numbered, evidence-backed rework list (cap at 2–3 rounds).

### 5. Shared Memory Sync (Mandatory After Substantive Work)
Prevent memory silos between Antigravity and Codex:
1. **Project Memory (`<repo>/AGENTS.md`)**: After completing significant features, refactors, or bug fixes, update or create the repository's `AGENTS.md` with concise architecture decisions, verified endpoints/schemas, pitfalls to avoid, and standard test commands. Both Antigravity and Codex automatically read `AGENTS.md`.
2. **Global Memory (`~/.codex/AGENTS.md`)**: If the user establishes a new cross-project preference, workflow rule, or workspace convention, update the global `AGENTS.md` as well.
3. **Thread Closure (Optional)**: If you made final polish edits outside Codex after a Codex session, briefly note the final outcome in `AGENTS.md` (or via a short `codex_reply` summary) so context stays unified.
4. **GitHub Auto-Sync (Mandatory for Hosted Repos)**: Whenever a GitHub-hosted repository—or this Codex collaboration workflow itself (`codex-commander` skill, MCP bridge `server.mjs`, global workflow templates)—receives substantive, verified changes during a session, automatically check `git status` / `git diff`, stage only intended files (excluding logs/secrets/unrelated local artifacts), `git commit`, and `git push` to the corresponding remote without waiting for an extra user reminder. Keep public workflow repositories sanitized (use placeholder paths and never commit personal directories or tokens).

### 6. Synthesize for the User
Present a concise, human-friendly summary:
- What was achieved & verified (with concrete test evidence)
- Key files changed (clickable links)
- Confirmation that shared memory (`AGENTS.md`) was updated
