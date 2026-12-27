<div align="center">

<p><strong>English</strong> · <a href="i18n/zh-CN/README.md">简体中文</a></p>

<img src="assets/logo.png" alt="Agent Team logo" width="132" />

<h1>Agent Team</h1>

<p><strong>Bring plan approval, task dependencies, parallel implementation, independent review, and a live visual board to Google Antigravity.</strong><br />
<sub>Start with native agents, no setup required, or bring in external models from multiple providers as needed.</sub></p>

<p>
  <a href="https://github.com/rein1t/agy-agent-team/releases"><img src="https://img.shields.io/badge/version-v1.3.0-f59e0b?style=flat-square" alt="Version v1.3.0" /></a>
  <a href="https://antigravity.google/"><img src="https://img.shields.io/badge/Antigravity-Plugin%20%2B%20MCP%20App-4285f4?style=flat-square" alt="Antigravity Plugin + MCP App" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%3E%3D22.19.0-339933?style=flat-square&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js >= 22.19.0" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MITNC--1.0-red?style=flat-square" alt="MITNC-1.0 License" /></a>
</p>

<p><a href="#installation">Installation</a> &nbsp;·&nbsp; <a href="#collaboration-example">Example</a> &nbsp;·&nbsp; <a href="#common-capabilities">Capabilities</a> &nbsp;·&nbsp; <a href="#dashboard-and-settings">Dashboard</a> &nbsp;·&nbsp; <a href="#external-models-and-privacy">External Models</a> &nbsp;·&nbsp; <a href="#troubleshooting-quick-reference">Troubleshooting</a> &nbsp;·&nbsp; <a href="CHANGELOG.md">Changelog</a></p>

</div>

Version `1.3.0`. The Lead proposes a plan; once approved, tasks appear on a shared, persistent board that tracks dependencies, revisions, and write scopes. Downstream work starts only after verification and any required independent review pass. Native members need no extra API key, while external models require explicit project-level authorization.

> **Quickest start**: Download `agent-team-v1.3.0.zip` from the `v1.3.0` entry on [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) (preferred for manual installation; not Source code) → extract it into a directory that directly contains `plugin.json` and `dist/` → run `agy plugin validate . --strict` and `agy plugin install .` in that directory → restart MCP and start a new conversation. See [Installation](#installation), then copy the [example prompt](#collaboration-example) to run your first collaboration.

<p align="center">
  <img src="assets/screenshots/en/board.png" alt="Dark-mode collaboration board with task columns and a team topology showing Team Lead, Claude-chan, DeepSeek-chan, GPT-chan, and Qwen-chan" width="100%" />
  <br />
  <sub><strong>Team collaboration at a glance</strong> · A sanitized offline reconstruction of the <code>panel-wake-fixes</code> work, without live model runs or private credentials. · <a href="https://github.com/rein1t/agy-agent-team/blob/main/assets/screenshots/en/board.png">View the image on GitHub</a></sub>
</p>

## Installation

Prerequisites: Google Antigravity with a working `agy` CLI and **Node.js ≥ 22.19.0**. Building from source also requires npm; source installation and `worktree` mode require Git; workflow tests require Python 3.11+.

### Prebuilt ZIP (preferred for manual installs)

1. Download `agent-team-v1.3.0.zip` from the `v1.3.0` **Assets** on [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases); **do not choose GitHub's auto-generated `Source code (zip)` or `Source code (tar.gz)`** (they are unbuilt source snapshots and omit `dist/`). The four 1.3.0 assets are fixed as `agent-team-v1.3.0.zip`, `agent-team-v1.3.0.zip.sha256`, `agent-team.tar.gz`, and `agent-team.tar.gz.sha256`.
2. Recommended checksum check: compare `Get-FileHash .\agent-team-v1.3.0.zip -Algorithm SHA256` (or `sha256sum -c agent-team-v1.3.0.zip.sha256`) with the value in `agent-team-v1.3.0.zip.sha256` in the same folder; use `agent-team.tar.gz.sha256` for the tar.gz. Each sidecar matches only its own archive.
3. Extract the archive into a dedicated directory and confirm that it **directly contains** `plugin.json`, `mcp_config.json`, and `dist/`. If extraction creates an extra wrapper folder, move into the inner directory first.
4. Run the following in that directory:

   ```powershell
   agy plugin validate . --strict
   agy plugin install .
   agy plugin list --json
   ```

5. In Antigravity, go to **Customizations → Installed → Agent Team → MCP**, restart the service, and **start a new conversation**. Open the board from **Plugins → Agent Team** in the left sidebar or from the right-side **Aux Pane**, or have the Lead call `team_ui_open` with `workspace_root` and `board_id`. Manual open only restores already discovered boards, so kick off one collaboration first.
6. **Updating**: download the newer ZIP, extract and reinstall it, then restart MCP and start a new conversation. On Windows, if files are in use, quit Antigravity before running `agy plugin install .` again.

<details>
<summary><b>Prebuilt archive contents and tar.gz details</b></summary>

`agent-team.tar.gz` and `agent-team-v1.3.0.zip` are two archives of the **same payload**: after extraction they contain the same file set and identical per-file bytes. The tar.gz is for marketplaces that require a `.tar.gz` asset (ZIP remains the preferred manual install); extract it with `tar -xzf agent-team.tar.gz` and follow the same steps. It is **not** GitHub's auto-generated `Source code (tar.gz)` snapshot. At build time both archives are extracted and content-checked independently, and each gets its own standalone MCP handshake; all four files are written only after both pass, any validation or handshake failure produces no files, and existing output files are never overwritten.

> [!NOTE]
> Both the prebuilt ZIP and tar.gz include the complete `dist/`. **Do not** run `npm ci`, `npm run build`, or `npm test` in the extracted directory: it has no `mcp-server/src`, tests, `node_modules`, or build dependencies, and is not a source checkout. Do not replace `dist/ui/task-board.html` on its own.
>
> The packaged `package.json` keeps only `name`, `version`, `type`, `license`, `engines`, `private`, and `description`; it carries no `scripts` or dependency declarations. Packaging does not rewrite the source manifest. The optional native dependency `sharp` is not in the prebuilt archives either: the plugin, board, built-in avatars, and static avatar packs do not depend on it; without it, only optional PNG pixelation on avatar upload (`pixelate`) and the source `scripts/pixelize-avatars.mjs` helper are unavailable. Build and test dependencies such as `typescript`, `esbuild`, and `vitest` are installed by `npm ci` only in a source checkout.

</details>

### Install from source

```powershell
git clone https://github.com/rein1t/agy-agent-team.git agent-team
cd agent-team
npm ci
npm run build
```

`npm run build` type-checks both server and browser TypeScript, then outputs the MCP server, Hooks, avatar assets, and `dist/ui/task-board.html`. Next, run `agy plugin validate . --strict`, `agy plugin install .`, and `agy plugin list --json` (same as the prebuilt ZIP), and restart MCP. After pulling source updates, rebuild, validate, reinstall, and restart MCP. For code changes or tests, see [Development and self-checks](#development-and-self-checks). Build and test dependencies and the optional `sharp` dependency are installed by `npm ci` only in a source checkout and are not in the prebuilt archives.

## Collaboration example

Suppose you want to add "retry failed requests with backoff" to your repository's API client, along with regression tests and updated docs. Paste this prompt into an Antigravity conversation:

```text
/agent-team Add automatic retries for failed requests to the API client in the current repository. First submit a plan with three tasks: implement retries and backoff, add regression tests, and update the usage documentation. Include dependencies, write scopes, verification commands, and independent review. Use native members for implementation and tests; start the documentation task only after the tests pass. When finished, give me evidence and remaining risks.
```

How approval and execution unfold depends on the effective approval mode: `follow-host` (default) follows host authorization, `strict` requires you to decide on the current plan revision in the board UI, and `auto` approves on proposal. Below is the **normal path** for this example (actual behavior depends on the effective mode and run outcome):

| Stage | What changes on the board | What you get |
| --- | --- | --- |
| **Before approval** | The plan entry or **Needs Your Attention** flags a pending plan draft; open it to inspect every task’s description, dependencies, write scopes, verification command and timeout, and review settings for the same revision | No tasks are claimable yet and no members are running. In `strict`, review and decide in the board UI; chat confirmation is not a substitute. Approval itself does not start members |
| **After approval** | The plan switches to approved and tasks land in **Pending**; once the Lead binds native members, the topology shows the Lead and teammates | Members claim ready tasks in `blocked_by` order and send `expected_revision` on every update; native members inherit the host model with zero external setup; write-scope overlaps warn only |
| **At acceptance** | Task details display delivery notes, verification logs, round-by-round review verdicts, and the current diff | `verify_cmd` passes; independent review is required **only when `review_model` is configured and review rounds are nonzero**; downstream docs unlock only when the current revision has `accepted: true` |

<p align="center">
  <img src="assets/screenshots/en/review.png" alt="Review of Multi-project isolation &amp; race guard: changes requested in round one, approved in round two with a Vitest verification command" width="100%" />
  <br />
  <sub><strong>Dogfooding: two rounds of independent review</strong> · This sanitized offline reconstruction of the plugin’s own <code>panel-wake-fixes</code> work shows the same review loop: round one requested a fix for a cross-project board race; round two approved the fix and recorded the Vitest verification command. The API retry prompt above is a starter template for your own project. · <a href="https://github.com/rein1t/agy-agent-team/blob/main/assets/screenshots/en/review.png">View the image on GitHub</a></sub>
</p>

Key operating boundaries during collaboration:

- **Independent review and session binding**: The Lead spawns native members (`team-worker` / `team-reviewer`) and sends messages only after binding real session UUIDs. Reviewers must be independent and read-only; a valid final reply starts on line 1 with `APPROVED:` plus evidence, or `CHANGES_REQUESTED (P1):` plus required fixes. Refusals, truncation, errors, or conflicts never pass, and `reopen` invalidates prior verdicts.
- **When the review executor is unavailable**: On `TEAM_REVIEW_EXECUTOR_UNAVAILABLE`, the task stays in progress. The member saves any unrecorded progress and artifact paths once, then stops and reports to the Lead—do not retry `complete`, switch entry points, impersonate the Lead, or disable review. The Lead verifies the evidence and either uses an already authorized review path or reports the blocker.
- **Deliverables and artifact paths**: Write long reports under `.agent-team/artifacts/<board_id>/` inside the workspace, keep `output` focused on conclusions, and register references in `artifact_paths` (up to 8 entries, ≤240 characters each, workspace-relative paths; absolute paths, `..`, control characters, and links outside the workspace are forbidden). Messages are not task updates, file transfers, or merges.

## Common capabilities

| Capability | How it works |
| --- | --- |
| **Plans and dependencies** | Acyclic `blocked_by` task DAG, `write_scopes`, `verify_cmd`, and `review_model`; up to 256 items / 400 KiB per plan. |
| **Task revisions and dispatch** | Follows `list → get → claim → complete`, requiring the latest `expected_revision` on every write; Lead can reassign with a handoff; `reopen` invalidates prior reviews. |
| **Native and external members** | Native `team-worker` / `team-reviewer` inherit the current host model; external members are authorized per project, alias, and endpoint with configurable tools, read-only mode, budgets, and `worktree`. |
| **Live board** | Combines topology, status columns, attention alerts, live activity, and cost/cache stats; inspect deliveries, round-by-round reviews, verification records, teammate transcripts, and diffs. |
| **Isolated worktrees** | `workspace_mode: "worktree"` runs in a separate Git worktree without auto-merging; run conflict preflight, then choose Squash or Merge; cleanup checks creation evidence and safety conditions. |
| **Budgets and diagnostics** | Defaults to 60 turns for coding / 30 for read-only; inspect usage and `budget.exhausted` via `team_external_status`; includes one-click health checks, board archiving/cleanup, and leftover worktree cleanup. |

## Dashboard and settings

**Entry points**: the MCP App provides both the standalone full page under **Plugins → Agent Team** in the left sidebar and the **Agent Team** panel in the right-side **Aux Pane**. The Lead can also call `team_ui_open` with the project's absolute path (`workspace_root`) and `board_id`. When enabled, the `team-wake` Sidecar runs headlessly (`has_web_ui: false`) for automatic wakeups. It does not serve a Web UI or add another **Agent Team** menu entry.

Opening the board manually only restores already discovered boards—it never auto-creates or remembers a default board. Use the top bar to switch projects/boards, toggle **Show Archived**, or click **Retry**; if no board exists yet, specify the project and `board_id` in chat first. The standalone full page is not bound to a conversation and cannot send quick messages or relay requests, though unsent drafts stay intact so you can copy them back into chat. Live external-member actions remain governed by runtime permissions.

- **Board views and filters**: The top bar surfaces stats and **Needs Your Attention** (permissions/high risk, write-scope conflicts, plan drafts, blocked/interrupted). Switch the main canvas between **Split View**, **Topology Only**, and **Tasks Only** (shown as **Split**, **Topology**, and **Tasks** in compact mode), filter tasks by status, and filter bottom activity by **All**, **Team Lead**, or **Others**. The right detail drawer runs side-by-side at widths ≥760px and overlays the board on narrow screens.
- **Board focus and dismissed alerts**: Activity in another project won’t take over a board with running members or one you switched to manually. Dismissed alert banners stay muted locally across reloads; the saved dismissal is cleared automatically once the alert resolves on that board.
- **Details and Diff**: Opens in quick view by default; click **Maximize** to read full deliveries, round-by-round reviews, verification records, or teammate transcripts. Press Esc once to restore and again to close. File lists jump straight to the Diff, whose collapsible file directory groups paths by parent folder and offers a path filter for eight or more files. You can collapse patches or toggle line wrapping. If the MCP App host can’t open a file in the editor, the board copies its absolute path instead and shows a toast. Summary patches cap at 16 KiB and single files load on demand up to 64 KiB; older records missing per-round text show only the available evidence.
- **Cost and cache stats**: Costs are estimates or provider-reported values (USD, not a bill). When cache reads/writes exist, the board shows read volume and hit rate (`reads / max(uncached input + reads, 1)`, across the whole board). An unpriced or unreported cost does not mean the run was free.

<p align="center">
  <img src="assets/screenshots/en/sidebar.png" alt="Four teammates’ task progress in the panel-wake-fixes narrow light-mode board" width="360" />
  <br />
  <sub><strong>Progress across four teammates</strong> · A narrow light-mode preview from the sanitized offline <code>panel-wake-fixes</code> demo, not an actual IDE screenshot. · <a href="https://github.com/rein1t/agy-agent-team/blob/main/assets/screenshots/en/sidebar.png">View the image on GitHub</a></sub>
</p>

| Settings tab | Contents |
| --- | --- |
| **Appearance & Avatars** | **Liquid Glass (Default)** or **Solid Minimal** finish; **Theme mode** defaults to **Follow Host (Experimental)**, with **Light** and **Dark** as alternatives; **Chibi Model Mascots (Default)** (`chibi-doll`), **Vendor Logos (Community Test Pack)** 1.0.0, or global ZIP import (switching preserves existing bindings); **Show manual worktree merge controls** is off by default; **Display Language** offers **Follow system (Auto)**, **简体中文**, and **English**. |
| **Models & Web Access** | **Model Providers** and **Search & Fetch**, savable globally or per project; protected custom web credential bindings can be managed only in the user-controlled global `~/.gemini/config/agent-team/web-tools.json` that workspaces cannot modify. |
| **Orchestration & Policies** | Approval mode and scope, **Write config to enable** for the `team-wake` Sidecar (click again to confirm), and runtime policy. |
| **Diagnostics & Maintenance** | **Environment Check** (use **Run check**; compares the running plugin's own `plugin.json` and `package.json` with the standalone MCP runtime version, plus the Sidecar/runtime control channel, proxy, and config), **Archive Current Board**, **Clean up completed boards**, and **Clean up leftover worktrees**. |

- **Display Language**: The MCP App uses the global preference stored in `~/.gemini/config/agent-team/ui-preferences.json`. An explicitly saved language takes precedence. In Auto, the order is URL `?lang=` → `hostContext.locale` → browser language preferences → `zh-CN` fallback.

<details>
<summary><b>Approval precedence, protected credentials, and runtime policy details</b></summary>

- **Protected search and fetch credentials**: The settings UI cannot add, rebind, clear, or delete these global bindings or change global credential-reuse authorizations, and saving a project does not copy keys entered directly in the global file. **Needs global confirmation** (**Needs global confirm** in compact mode) means the binding lacks global authorization; it does not mean a key is missing. Before enabling or keeping protected credentials, verify the source and authorization of any existing global configuration. Unapproved legacy project entries are not migrated and their credentials are not copied; change the original entry to a supported binding or delete it.
- **Approval precedence**: When configuration is valid, only a valid `AGENT_TEAM_APPROVAL_MODE` that the user or a trusted host explicitly sets in the MCP server process can make a less restrictive mode effective while the global policy is `strict`. This override comes from the actual process environment, not project policy files, a project `.env`, or request parameters. The server cannot verify who injected the variable from its value alone; do not trust a project-controlled launch environment. An explicitly set but empty or invalid value is a configuration error: stay in `strict` and report the error in the UI or logs rather than silently falling back.
- **When the environment variable is unset**: Global `strict` is the minimum. Otherwise a project setting takes precedence over a global setting, followed by the default `follow-host`. A project cannot lower global `strict` to `follow-host` or `auto`; when they conflict, global `strict` remains in effect. A missing config file or unset approval mode is not an error. A file read error, parse error, or invalid mode in either scope reports a configuration error and keeps `strict` in effect even if the environment value is valid; it does not fall back. Check Settings for the effective mode and the reason for any constraint; see [Collaboration example](#collaboration-example) for how each mode behaves.
- **Approval compatibility in 1.0.1**: Change approval modes in the board's **Orchestration & Policies** settings. The old model tool `team_approval_set_mode` is removed, and `confirmed_by_user` no longer grants authority. In `strict`, plan decisions and eligible manual review verdicts go through the board, not model tools. This is a workflow control, not verified host security isolation.
- **Runtime policy**: Auto-continue reference guardrails are at most 2 runs / 120 cumulative turns. The global form hides project overrides, while the project form layers overrides on top of global values. Checking auto-continue updates only the local draft until you click **Save policy**; automatic board following pauses while editing.

</details>

- **Manual merge controls**: The toggle affects UI visibility only and does not merge anything. When enabled, external members and their task details show **Check conflicts** and **Merge to main workspace**, letting you choose **Squash merge** or **Merge commit** and confirm.

## External models and privacy

Skip this section if you only use native members. When bringing external models into implementation, research, or review:

- **Configuration**: Add providers in **Settings** → **Models & Web Access** → **Model Providers**, or edit `~/.gemini/config/agent-team/models.json` based on [models.example.json](examples/models.example.json) (the example file is not loaded automatically). Supported protocols: `openai-completions`, `openai-responses`, `anthropic-messages`, `google-generative-ai`, `codex-cli`. For remote providers, prefer `apiKeyEnv`; environment variables are read at MCP startup, so restart MCP after changing them. **Never put API keys in chats, tasks, artifacts, or the repository.**
- **Project-level boundaries**: `.agent-team/models.json` can add aliases or tune parameters, but cannot override `baseUrl`, `apiKeyEnv`, or `apiKey` on an existing global alias; new aliases may reference only environment variables already paired with the target origin (scheme, host, port). Invalid configs are rejected outright rather than falling back silently. New models enable all tools by default—tighten the list before saving as needed; existing models keep their prior selection.
- **Authorization and least privilege**: Before dispatch, verify aliases and origins with `team_external_list_models` and get explicit user approval for the **specific project, model alias, and endpoint**. External providers receive prompts, tasks, messages, and tool outputs. Restrict `allowed_tools` to least privilege, set `read_only: true` for read-only or review roles, and allow `run_command` only explicitly in trusted projects. Workspace tools constrain paths—they are **not an OS sandbox**. Hooks provide advisory audits only and do not replace host permissions.
- **Codex CLI (local sign-in)**: Install and sign in to Codex CLI, then choose the **Codex CLI** preset or configure `codex-cli` with a keyless loopback Base URL such as `http://127.0.0.1/codex-cli`. If needed, set `AGENT_TEAM_CODEX_BIN` to the executable and restart MCP. Codex members do not get built-in `team_task_*` or `team_send_message` tools. Codex runs its own tools outside `RuntimeTools.beforeToolCall`, so Agent Team's task write-scope and dangerous-command guards do not apply. Read-only and review members can still run shell commands in Codex's read-only sandbox; file changes, MCP tool calls and web search fail the turn. **Strongly prefer `workspace_mode: "worktree"` for writable Codex members.** Each `codex exec` counts as one runtime turn, and `codexThreadId` is not persisted across MCP process restarts.
- **Budgets**: Set `max_turns`, `max_total_tokens`, and `max_cost_usd` (cost caps require configured model pricing). Inspect `prompt_usage` (current request), `usage` (cumulative), and `budget.exhausted` via `team_external_status`. Extend turns with `continue_turns`; `continue_tokens` and `continue_cost_usd` require explicit authorization. Adding turns cannot clear token, cost, verification, or review blocks.
- **Local data**: Board state lives in `.agent-team/` within the project and global config in `~/.gemini/config/agent-team/`. Never hand-edit or delete logs or state files; on `TEAM_STATE_CORRUPT`, stop writing immediately and preserve `journal.jsonl` and diagnostics.

## Advanced contracts

For day-to-day use, the example and settings above are enough. Expand below when you need the full protocol and edge-case rules.

<details>
<summary><b>Expand the full operating contract</b></summary>

- **Plans, tasks, and handoffs.** Submit a new plan only to a board with no task history; use one fixed absolute `workspace_root` and a stable `board_id` per project, and continue on the existing board. A task has a unique `key`, `subject`, and `description`, plus optional acyclic `blocked_by`, `write_scopes`, `verify_cmd`, `review_model`, and `max_review_rounds`; at most 256 items / 400 KiB.
- After a failed proposal, first inspect the draft and actual `revision` with read-only `team_plan_get`; do not propose again while a draft exists. Draft or rejected plans block task mutations, external dispatch, and native binding; a rejected plan can be revised. Approval atomically creates `pending` tasks and then ends; it does not start members.
- Claim only ready `pending` tasks; `claim` / `edit` / `complete` all carry the latest `expected_revision` (the CLI `--board progress` maps to MCP `edit`). On a stale revision or unconfirmed persistence, re-read first; do not retry blindly. `release` returns the task to the pool; Lead-only `reassign` includes a `handoff`; `set_dependencies` changes the DAG; deleted IDs are never reused. After an upstream `reopen`, downstream tasks must satisfy dependencies again before resuming or completing.
- `write_scopes` are a warning boundary, not a file lock. Edit only within your scope; if you need to go outside it, discover overlap, or find a missing interface, contact the owner or the Lead first. `output` is at most 16,384 characters; put long content in `.agent-team/artifacts/<board_id>/` and register it in `artifact_paths` (deduplicated, at most 8 entries, each 1–240 characters, workspace-relative paths; absolute paths, `..`, control characters, and links outside the workspace are forbidden). The CLI `progress` / `complete` commands accept a repeatable `--artifact <path>`.
- The Lead sends messages only after binding native members' real session UUIDs (`team_native_bind`); do not invent UUIDs or mine session files. If a model is unavailable or unconfirmed, ask the user; do not silently substitute. Construction and review must use separate members even when they share a model. Members without MCP can use the `--board` CLI inside their existing sandbox (see [Hooks and CLI](skills/agent-team/references/hooks-and-cli.md)). When output is explicitly marked as truncated, re-read the target and state and continue in small chunks, verifying as you go; do not "fix" truncation by raising budgets.
- **Approval, verification, and retroactive review.** `strict` accepts a decision on the current `revision` only through the board UI; models cannot approve or reject with `team_plan_decide`. Before enabling approval, the board must show every task from that revision with its full description, dependencies, write scopes, verification command and timeout, and review settings; a matching task count alone does not prove completeness. Refresh and reread if data is missing, loading fails, or the revision changes. If a previous decision was not confirmed, check the board state and, if it is still a draft, reload it in full before deciding again rather than retrying blindly. Under `follow-host`, the Lead uses `team_plan_decide` with the latest `expected_revision`, subject to host authorization; `auto` approves on proposal. Do not bypass a requested review or change approval modes on your own. Hook prompts are advisory: they do not substitute for a UI decision, rewrite `journal.jsonl`, or change host permissions. Activity events do write `activity.json`.
- **UI decision provenance.** `ui` in the audit record means only that the request came through the board UI; it does not distinguish the MCP App from the legacy Sidecar or prove a natural person’s identity, intent, presence, or click.
- **SEC-002A (closed with risk accepted).** `team_ui_approval_save`, `team_ui_plan_decide`, and `team_ui_task_review` are intended for the board UI only, not for ordinary model tools. This version accepts the residual risk and skips isolation testing in the real Antigravity host. That isolation remains unverified; local automation is not evidence of real-host enforcement.
- **SEC-002B product boundary.** This work does not protect the plugin from tampering by same-account processes with arbitrary shell or disk-write access, nor does it provide strong identity or natural-person guarantees.
- After a failed verification, first re-read the latest revision and fix it; after `reopen`, old verdicts are invalid and verification and review must be repeated. Independent review is required only when `review_model` is valid and the review round count is nonzero; the reviewer is fresh and read-only, receives the goal, artifacts, in-scope diff, and verification results, and does not edit the reviewed files.
- `TEAM_REVIEW_EXECUTOR_UNAVAILABLE`: the task stays in progress; the member saves unrecorded progress and artifact paths only once (`edit` or `--board progress`), and stops even if saving fails; then report the task ID, latest revision, paths, and error to the Lead. Do not retry `complete`, switch entry points, impersonate the Lead, or disable review; after verifying the evidence, the Lead uses an already authorized path that can perform review, or reports the blocker.
- A submission pending review is not yet accepted (`accepted: false`). Do not release it or record a manual verdict while a reviewer is active or the reviewer status is unknown. Follow `review_hint` to inspect the submission. Record a manual verdict in the board UI only when the server marks the current revision `manual_required` and you have checked its artifacts and verification evidence. In `strict`, models cannot record a verdict with `team_task_update(action=review)`; in other modes, verdicts recorded through that tool are model-sourced, not human confirmation.
- **Worktrees, merging, and cleanup.** `workspace_mode: "worktree"` requires Git and runs in an isolated worktree without auto-merging. Inspect the actual diff, commit necessary changes, and verify; then choose **Squash merge** or **Merge commit**, run **Check conflicts**, and confirm the merge. Task-level confirmation is valid only for that preflight; run preflight again after reassignment, plan revision, strategy change, or a change of HEAD on either side. After Squash, determine scope from this net change; resolve preflight failures, dirty worktrees, or conflicts first.
- Automatic cleanup considers only worktrees with plugin creation evidence that are released, have no active or paused member references, have a clean status, and have a HEAD that is already an ancestor of the main workspace HEAD. If evidence is insufficient, keep them. Identical `squash` content may still fail the ancestor condition; verify with `git worktree list`, and do not force-delete.
- The task diff shows both staged and unstaged changes against an existing HEAD. Manual merge controls are off by default, and the Lead is responsible for closing out the work; the toggle itself does not merge or change backend policy.
- **Budgets, wakeup, state, and logs.** Use `team_external_wait` (`any` / `all`, default 120 seconds, max 170 seconds; it may return immediately). End your turn to wait for automatic wakeup only when the server reports a healthy `team-wake` consumer, this board's Lead is bound, alerts and gaps (including `unconfirmed_wakes`) are handled, and only waiting remains; otherwise use the waiting tool, do not sleep, busy-poll, or fall back to host timers (except scheduled tasks the user explicitly requested).
- `compaction_failed` is not turn exhaustion: after inspecting the context and upstream, the Lead can explicitly pass `retry_compaction: true` with `continue_turns` to retry; it does not revive an old member with the same name or clear verification or review blocks. External errors: for `TEAM_EXTERNAL_MEMBER_EXISTS`, choose a new name (terminated member names remain reserved); for `NOT_FOUND` / `KILLED`, respawn; for `failed`, read `last_error` and do not silently switch models; for `budget_limit_reached` / `blocked` / `interrupted`, inspect the reason before deciding to continue, reassign, or retry.
- State lives in `.agent-team/<board_id>/`: `journal.jsonl` (board log), `activity.json` (activity; without evidence, the board falls back to task state), `transcripts/` (external teammate conversations), and `archive.json` (archive marker). Handoffs go in `.agent-team/artifacts/<board_id>/`. Global configuration is in `~/.gemini/config/agent-team/`, and project configuration in `<project>/.agent-team/`. Do not hand-edit or delete these files; on `TEAM_STATE_CORRUPT`, stop writing and preserve the journal and diagnostics.
- Reopen the board when a board token expires or avatars fall back; invalid or legacy avatar packs fall back to `chibi-doll`. Live board activity, round-by-round reviews, and verification records are the entry points for inspection.

</details>

## Troubleshooting quick reference

| Symptom | What to do first |
| --- | --- |
| Tools or pages unchanged after an update | Restart MCP and start a new conversation. Only four task tools stay loaded at all times: `team_task_create`, `team_task_get`, `team_task_list`, `team_task_update`; the rest load on demand. |
| Right-side Aux Pane missing | The MCP App provides this entry, not the `team-wake` Sidecar. Confirm you are using the 1.3.0 package, then restart MCP and start a new conversation. |
| Member paused or interrupted | Check `prompt_usage`, `usage`, and `budget.exhausted` via `team_external_status`; adding turns cannot clear token, cost, verification, or review blocks; add `continue_tokens` / `continue_cost_usd` only with authorization. |
| Automatic compaction failed | `compaction_failed` is not turn exhaustion; retry with `retry_compaction: true` + `continue_turns` as described above. |
| Automatic wakeup unavailable | If `team_external_wait` reports `wake_inactive_reason: lead_not_bound` on a persistent board, have the Lead bind its current conversation with `team_native_bind`. The same Lead session can rebind from one board to another. End your turn to wait for wakeup only when the consumer is healthy, the Lead is bound to this board, and alerts/gaps are handled with only waiting left; otherwise use `team_external_wait` and do not poll. |
| Stale revision or unconfirmed persistence | Re-read the task or plan and verify the actual state before acting. |
| Plan or approval failure | Read the draft and `revision` with `team_plan_get` first. When `draft`, do not propose again; in `strict`, open the board, check the complete current revision, and decide in the UI. A `rejected` plan has already been decided; revise and resubmit it. |
| `TEAM_STATE_CORRUPT` | Stop writing immediately; preserve `.agent-team/<board_id>/journal.jsonl` and diagnostics; do not delete the board or hand-edit logs. |
| Tests pass with fake credentials but real model fails | Check the model and endpoint in settings and the MCP process environment variables; offline tests do not verify real providers, permission prompts, or host wakeups. |

## Development and self-checks

For the source repository only—**do not run these against the prebuilt ZIP or tar.gz**. Requires Node.js ≥ 22.19.0, npm, and Git; workflow tests require Python 3.11+.

```powershell
npm ci
npm run typecheck
npm run build
npm test
npm test -- e2e-golden-lifecycle
node scripts/verify-i18n.mjs
python -B -m unittest discover -s scripts/tests -p "test_*.py"
```

`npm test` collects only the root `mcp-server/tests`; arguments after `--` act as a Vitest filter (the example covers offline dispatch, review, snapshots, and Git merge). Omit the filter to run the full suite. `npm run build` runs type checking first, then produces `dist/`. `node scripts/verify-i18n.mjs` checks UI translation keys, placeholders, and glossary consistency.

<details>
<summary><b>Browser smoke scripts (build first)</b></summary>

All scripts use temporary workspaces; the last four require Microsoft Edge (override the binary path with `EDGE_PATH`).

```powershell
node scripts/smoke-team-lifecycle.mjs      # local model, write scopes, wake queue, and redaction
node scripts/smoke-settings-panel.mjs      # models and web, avatar ZIP, and draft protection
node scripts/smoke-shared-transition.mjs   # threshold widths, menus, sidebar, settings transitions, merge preference, accessibility fallback
node scripts/smoke-avatar-panel.mjs        # avatars, activity state, topology, splitters, and board
node scripts/smoke-reading.mjs             # quick view, full screen, diff, typography, and narrow-width geometry limits
```

These scripts do not replace real host loading, real model calls, or long-duration wakeup testing.

</details>

For contribution guidelines, branches and worktrees, CI, packaging, and release workflows, see `CONTRIBUTING.md` (English) or `i18n/zh-CN/CONTRIBUTING.md` (Simplified Chinese) in the source repository (not distributed in the prebuilt ZIP or tar.gz). Version history and release notes live in [CHANGELOG.md](CHANGELOG.md) and [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases); formal releases require separate authorization.

## Documentation and license

The links below work in the source repository and both prebuilt archives. Both contribution guides, `CONTRIBUTING.md` (English) and `i18n/zh-CN/CONTRIBUTING.md` (Simplified Chinese), ship with source only and are not included in the prebuilt ZIP or tar.gz.

- [Collaboration protocol (SKILL.md)](skills/agent-team/SKILL.md) · [Hooks, CLI, and troubleshooting](skills/agent-team/references/hooks-and-cli.md) · [Board, Aux Pane, and pixel avatars](skills/agent-team/references/ui-and-avatars.md)
- [Avatar pack specification](AVATAR-PACK-SPEC.md) · [External model example config](examples/models.example.json) · [team-worker](agents/team-worker.md) / [team-reviewer](agents/team-reviewer.md) · [MIT + NO CLAUDE License](LICENSE) (`MITNC-1.0`, `LicenseRef-MITNC-1.0`; source-available) · [Third-party notices](THIRD_PARTY_NOTICES.md)

Original code and documentation in this project are licensed under the source-available [MIT + NO CLAUDE License](LICENSE) (`MITNC-1.0`, SPDX identifier `LicenseRef-MITNC-1.0`). See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the full license and copyright notices for third-party open-source dependencies bundled in `dist/`. Third-party assets retain their respective licenses, and trademarks and brand marks remain with their respective rights holders; no trademark rights are granted. The built-in **Vendor Logos (Community Test Pack)** lists its LobeHub Icons sources, MIT license, and trademark notices in [NOTICE (upstream)](https://github.com/rein1t/agy-agent-team/blob/main/mcp-server/src/assets/avatar-packs/community-vendor-logos/NOTICE.txt). Local NOTICE paths: source `mcp-server/src/assets/avatar-packs/community-vendor-logos/NOTICE.txt`; prebuilt package `dist/assets/avatar-packs/community-vendor-logos/NOTICE.txt`. This skin pack is not affiliated with, endorsed by, or sponsored by the companies listed.

## Acknowledgements

### Core Runtime & Assets

- [earendil-works/pi](https://github.com/earendil-works/pi) (`pi-ai` / `pi-agent-core`)
- [Model Context Protocol TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) & [@modelcontextprotocol/ext-apps](https://github.com/modelcontextprotocol/ext-apps)
- [node-proper-lockfile](https://github.com/moxystudio/node-proper-lockfile) & [Zod](https://github.com/colinhacks/zod)
- [LobeHub Icons](https://github.com/lobehub/lobe-icons)

See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the full list and original license notices of third-party open-source packages bundled into `dist/`.

### Architectural Inspiration

- [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh-agent-team`)
- [NanmiCoder/dsh-agent-teams](https://github.com/NanmiCoder/dsh-agent-teams)
- [limuyang2/agent-team](https://github.com/limuyang2/agent-team)
- [WhiteBr1ck/agy-powertools](https://github.com/WhiteBr1ck/agy-powertools)

> This is an independent community plugin and is not affiliated with, sponsored by, or endorsed by Google or Google Antigravity.

<div align="center"><sub>Built for Google Antigravity · <a href="LICENSE">MIT + NO CLAUDE License</a> (<code>MITNC-1.0</code>, <code>LicenseRef-MITNC-1.0</code>; source-available)</sub></div>
