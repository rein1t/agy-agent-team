# Agent Team Lifecycle Hooks, CLI Board Command, and Troubleshooting Reference

Read this reference when configuring Hooks, dispatching native teammates without MCP access via `--board`, or diagnosing board/provider errors.

## Lifecycle Hooks (advisory audit)

`hooks.json` lives at the plugin root and registers named groups. Commands run
with cwd at the plugin root, so write script paths relative to it (`node
./dist/hooks/check-write-scope.js`). Do NOT put `${PLUGIN_ROOT}` in
`hooks.json`; that placeholder is only expanded in `mcp_config.json`.

- `write-scope-guard` registers a `PreToolUse` matcher for native `edit_file`,
  `write_file`, `call_mcp_tool`, and the direct MCP plan-decide tool; it runs
  `check-write-scope` to decide and track those calls once.
- `activity-tracking` handles other tracked pre-tool events, tool completion,
  `PreInvocation`, `SessionStart`, and `Stop` via `track-activity`. Its `allow`
  defers to the host policy.

Both Hooks are best-effort:
- `stdin` is one bounded JSON object (1 MiB) with `conversationId`,
  `workspacePaths`, `cwd`, `hookEventName`, `toolCall: {id,name,args}`.
- `stdout` is one compact JSON line (`decision: allow|ask|force_ask|deny` for
  PreToolUse, `{}` for PostToolUse, `{"decision":"continue"}` only when Stop
  must continue, else `{}`).
- In `strict`, `force_ask` can prompt on a model plan-decision attempt or a
  known out-of-scope native write even with a prior grant. This does not allow
  a model plan decision; strict plan decisions require the board UI. In
  `follow-host` and `auto` the Hook defers to host policy; scope conflicts
  are still logged.
- The guard does not approve plans, edit the journal, or change host permissions.
- Activity events go to `.agent-team/<board_id>/activity.json`; without Hooks
  the UI falls back to board `in_progress`/`completed`.

## Approval configuration and decision source

- When configuration is valid, the effective mode first honors a valid `AGENT_TEAM_APPROVAL_MODE` explicitly
  set by the user or a trusted host in the MCP server process. It is not loaded
  from project policy files, a project `.env`, or request arguments. The process
  cannot verify who injected the variable from its value alone; do not trust a
  project-controlled launch environment. Restart the applicable host/plugin
  processes after changing their launch environment. If the variable is set
  but empty or invalid, report the configuration error in the UI or logs and
  fail closed to `strict` rather than falling back.
- Only when that environment variable is unset, global `strict` in
  `~/.gemini/config/agent-team/config.json` is the minimum: a lower
  `approvalMode` in `.agent-team/config.json` does not take effect. Otherwise,
  use the project `approvalMode`, then the global value, then `follow-host`
  by default. A missing file or mode is not an error. An unreadable or
  malformed file or invalid mode in either scope fails closed to `strict`
  even if the environment value is valid. Only the trusted host override can
  explicitly lower an existing global `strict` policy when configuration is
  valid. Check the effective mode and any constraint in Settings.
- **Old entry points**: `team_approval_set_mode` is removed; old calls return
  `TEAM_UNAUTHORIZED`. Use board Settings to change modes. Remove
  `confirmed_by_user` from clients: the model plan tool no longer advertises
  it and ignores the legacy boolean. In `follow-host`, the Lead still uses
  `team_plan_decide` subject to host authorization; `auto` approves on proposal.
- In `strict`, approve or reject the current plan revision only in the board UI.
  Approval requires the board to show all tasks from that revision, with each
  description, dependencies, write scopes, verification command and timeout, and
  review settings. A matching task count is not sufficient. Refresh if fields
  are missing, loading fails, or the revision changes. An ordinary detail-load
  failure can still allow rejection of a known-current draft. If a previous
  decision is unconfirmed, check the board state; if still a draft, fully reload
  it before either decision is available again. A chat reply or Hook prompt
  cannot substitute for the board decision.
- For a held submission, strict `review_hint` directs users to the board UI
  when the server marks the current task revision `manual_required`. An active
  or unknown reviewer status blocks a manual verdict, and the round limit
  still applies (manual verdicts cannot exceed round 10 within a review cycle).
  Do not try another entry point. `team_task_update(action=review)` is blocked
  in `strict`; in other modes, verdicts through it require server eligibility
  and are model-sourced, not human confirmation.
- A UI audit source means the request came through the MCP App board
  channel. It does not prove a natural person’s identity, intent, presence, or click.
- **SEC-002A (closed with risk accepted)**: `team_ui_approval_save`,
  `team_ui_plan_decide`, and `team_ui_task_review` are intended for the board UI
  only, not for ordinary model tools. Real Antigravity host isolation testing
  was skipped for this version; the actual isolation remains unverified.
  Local automation does not establish that the host enforces the separation.
- **SEC-002B product boundary**: this work does not defend the plugin against
  tampering by same-account processes with arbitrary shell or disk-write access
  or provide strong identity or natural-person guarantees.

## Plan payload notes

Use plain JSON keys: quotes are syntax, not part of a key. Do not stringify
nested objects or add quotes inside key names. `subject` is a title, not a
label; previews show `key · subject`, and approval copies the title verbatim.
Do not duplicate the key prefix. Keep deliberate repetition, historical
titles and stable task IDs.

## Truncation recovery

Generate long text or large arguments in small chunks. Treat output as
truncated only when the host or tool explicitly reports it (`truncated`,
`*_truncated`, a truncation marker or an output-limit stop), not just because
it is long. Before resuming, re-read the target and state, then continue in
small non-overlapping chunks and verify what already exists. Task turns,
file bytes and model output are distinct caps; do not raise budgets, caps or
defaults to work around truncation.

## Board command for native teammates without MCP tools

Use the native `run_command` tool under its existing sandbox. `ENTRY` is the
absolute installed `dist/mcp-server/index.js`; `WORKSPACE` is the project
workspace (not the plugin root). The command uses the same engine, journal,
locks, validation and CAS as MCP. One JSON line is returned.

```text
node "ENTRY" --board list "WORKSPACE" "BOARD" [CURSOR]
node "ENTRY" --board get "WORKSPACE" "BOARD" "TASK"
node "ENTRY" --board claim "WORKSPACE" "BOARD" "TASK" REVISION "CALLER"
node "ENTRY" --board progress "WORKSPACE" "BOARD" "TASK" REVISION "CALLER" "OUTPUT" [--artifact "PATH"]...
node "ENTRY" --board complete "WORKSPACE" "BOARD" "TASK" REVISION "CALLER" "EVIDENCE" [--artifact "PATH"]...
```

- Omit `[CURSOR]` on the first page; use the returned `next_cursor` after.
- `progress` saves handoff progress; `complete` uses the latest revision.
  Repeat `--artifact` to register relative paths (up to 8 unique per task).
  Hand off files in `.agent-team/artifacts/<board_id>/`; claiming a task
  never grants read-only members write access or opens another board.
- `claim`/`progress`/`complete` act as `member` with your own `CALLER`, never
  the Lead's.
- Quote paths/IDs/evidence as literal arguments; `EVIDENCE`/`OUTPUT` is one
  argument, not an instruction to execute. Never interpolate task text into a
  shell command.
- `TEAM_REVIEW_EXECUTOR_UNAVAILABLE`: no submission or automatic verification.
  Re-read and save only unrecorded progress and paths once using the latest
  revision (`--board progress` with `--artifact`, or MCP `edit` with
  `artifact_paths`). Stop even on save failure. Tell the Lead the ID, latest
  revision, paths and any error. Do not retry `complete` on either entry,
  disable review or impersonate the Lead. The Lead checks the evidence and
  uses an authorized review-capable path or reports the blocker.
- On stale revision or unconfirmed persistence, re-read before retrying
  regardless of transport; if the sandbox cannot read the entry or board,
  report the exact error rather than bypassing controls.

## Local CLI trust boundaries

Install and configure the corresponding CLI on the MCP host, then choose its
preset or use a loopback Base URL such as `http://127.0.0.1/codex-cli`. These
URLs identify the adapter; Agent Team starts a local process, not an HTTP
request to that URL. Do not set `apiKey` or `apiKeyEnv` on a CLI provider.
If needed, set the binary override below to the executable and restart MCP.

| Protocol | Binary override | Model and effort |
| --- | --- | --- |
| `codex-cli` | `AGENT_TEAM_CODEX_BIN` (also `COMMANDCODEX_CODEX_BIN`) | Model and effort overrides |
| `agy-cli` | `AGENT_TEAM_AGY_BIN` (native executable only) | Model and effort overrides |
| `gemini-cli` | `AGENT_TEAM_GEMINI_BIN` | Model override; ignores effort |
| `claude-cli` | `AGENT_TEAM_CLAUDE_BIN` | Model and effort overrides |
| `opencode-cli` | `AGENT_TEAM_OPENCODE_BIN` | Model and effort (variant) overrides |
| `dsh-cli` | `AGENT_TEAM_DSH_BIN` | Only `"default"`; configure the model via `DSH_HOME`. No effort override |

Gemini receives allowlisted host env such as `GEMINI_API_KEY`,
`GOOGLE_GENAI_USE_VERTEXAI`, `GOOGLE_APPLICATION_CREDENTIALS`, and
`GOOGLE_CLOUD_*`. Claude receives `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`,
`ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`, and `CLAUDE_CODE_USE_VERTEX`.
API key and auth token values are registered for redaction when their adapters
are configured; the base URL and boolean mode flags are not redacted.
Official first-party Claude OAuth sign-in may vary by region. Relay or API-key
authentication is supported via allowlisted host environment variables or
Claude Code's `~/.claude/settings.json`. Automated tests use mock CLI processes
and do not exercise live sign-in or API calls.

CLI members do not get built-in `team_task_*` or `team_send_message` tools.
Their CLI tools run outside `RuntimeTools.beforeToolCall`: Agent Team’s task
write-scope and dangerous-command guards do not apply. Review and read-only
members use adapter-specific plan/read-only modes; writable CLI members
require `run_command` to be enabled. Codex may still run shell commands in
its read-only sandbox; file changes, MCP tool calls, and web search fail the
turn. Other adapters restrict reported tool events to known read tools in
read-only mode. Stream checks can fail a turn on a reported violation, but
cannot undo actions or guarantee OS-level isolation. Keep host controls in
place and strongly prefer `workspace_mode: "worktree"` for writable CLI
members. Each CLI invocation that runs a model counts as one runtime turn;
`cliSessionId` is not persisted across MCP process restarts.

## Troubleshooting

- **Missing board tools on a native teammate**: use the `--board` CLI fallback
  above. Missing Lead tools: check plugin version and MCP server name, restart
  MCP, and open a new conversation.
- **Empty or invalid external models**: inspect global/workspace `models.json`
  formatting without reading secrets into chat; updated env vars require an
  MCP restart because the process snapshots env at start; never ask for API
  keys in chat.
- **External member errors**:
  - `TEAM_EXTERNAL_MEMBER_EXISTS`: pick a new name (killed tombstones keep
    their name on that board).
  - `NOT_FOUND` / `KILLED`: spawn a fresh member.
  - `failed`: read `last_error` from `team_external_status`; never silently
    switch model aliases without approval.
  - `budget_limit_reached` / `blocked` / `interrupted`: inspect status/reason,
    and either continue with `continue_turns` / `message` or reassign/retry.
- **Plan / CAS errors**: stale revision → re-read the plan or task before
  retrying; `TEAM_PLAN_NOT_APPROVED` → check the plan and effective mode; in
  `strict`, direct the user to the board UI for a decision. The plan payload
  cap is 400 KiB. For a failed `verify_cmd`, re-read the task, save
  `progress`, fix the failure, then retry CAS `complete`.
- **UI token expired / avatar fallback**: reopen the MCP App board via `team_ui_open` or the
  Aux Pane. Invalid or legacy removed avatar pack IDs
  automatically fall back to `chibi-doll`.
