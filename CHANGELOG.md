# Changelog

<p><strong>English</strong> &nbsp;·&nbsp; <a href="i18n/zh-CN/CHANGELOG.md">简体中文</a> &nbsp;·&nbsp; <a href="README.md">Back to home</a></p>

This file records notable changes to Agent Team, in the style of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## 1.4.2

These are the changes in 1.4.2. See [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) for the release date and official status.

### Added

- **Permanent deletion of archived boards (`team_ui_board_delete`)**: This app-only tool requires an exact `confirm_board_id` match and `menuTarget` authorization. `deleteArchivedBoard()` verifies the non-redirected `.agent-team/<boardId>` directory chain and a valid private `archive.json`, rejects reserved non-board entries, and refuses deletion if members are active, idle, or blocked, or workspace, handover, execution, or verification leases remain held. It evicts cached board handles and bound view sessions, stages the board in an exclusive `0o700` quarantine directory, and removes it synchronously without following links, pinning directories by `(dev, ino)`. It invalidates summary caches, and `forgetBoard()` removes the board's entry from `recent-boards.json` when possible. With archived boards shown, only `[Archived]` rows display the danger action. A modal `<dialog>` focuses Cancel by default, lets Escape cancel, and blocks duplicate submissions. Deleting the active board automatically recovers the view. Delete and archive use path-aware Windows and POSIX workspace matching. English and Simplified Chinese each have 1,580 locale keys. The MCP server exposes 62 tools (46 app-only).

### Fixed

- **Cross-workspace menu archiving and expired view recovery**: `menuTarget` passes `switchWorkspaceRoot` to `availableBoards` without bypassing approved-root or `knownWorkspaceRoots` authorization. Archive failures show diagnostic error codes; `TEAM_UI_VIEW_EXPIRED` triggers `recoverBoard()` without replaying the write.
- **Read-only `git grep` guard**: Rejects `-O`, bundled short flags containing `O`, and `--open-files-in-pager` (including long-option abbreviations) before `--`.
- **Verification lease locking**: `verify-lease.ts` replaces manual lockfile unlinking with `proper-lockfile`, cancels verification via `onCompromised`, serializes stale-lock recovery, and safely migrates legacy regular-file `.lock` entries.
- **Local CLI streaming reply bounds**: `opencode-cli` and `dsh-cli` cap cumulative reply text at `MAX_LINE` and terminate overflowing child streams as malformed, matching `agy-cli` and `gemini-cli`.
- **Board polling and teardown**: `activatePolling()` aborts an in-flight snapshot only when interaction shortens the poll delay (`delay < previousDelay`), so continuous typing no longer starves polling. `teardownAll()` aborts the single `AbortController` shared by all `boot()` document listeners.

### Changed

- **Release metadata**: Synchronized version declarations to `1.4.2`.

## 1.4.1

These are the changes in 1.4.1. See [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) for the release date and official status.

### Fixed

- **`team-wake` Sidecar enablement and heartbeat fallback**: Recognizes `enabled`, `disabled`, and `unconfigured` states in `~/.gemini/config/config.json`, including newer Antigravity entries with `{ projectId, schemaVersion: 1 }` but no `enabled: true`. Explicit `enabled: false` remains disabled even with a live heartbeat. When unconfigured, `readWakeConsumerHealth()` verifies the wake directory chain and falls back only to a live heartbeat from a consumer that has not stopped. It rejects heartbeats outside the freshness window, including those too far in the future due to clock skew. `doctor.ts` includes effective wake health in its readiness report. Regression tests verify that `enableSidecarConfig()` preserves `projectId`, `schemaVersion: 1`, and sibling entries.
- **Codex CLI binary resolution**: `CliBinarySpec` adds `preferPathBeforePlatformCandidates`, enabled only for Codex. Codex checks `AGENT_TEAM_CODEX_BIN` (strict), then `COMMANDCODEX_CODEX_BIN`, then `PATH`, and only then the Windows Codex Desktop cache (`%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe`). This prevents stale Desktop binaries from shadowing newer `PATH` installs. `agy-cli` and `dsh-cli` keep their existing search order.

### Changed

- **Codex CLI global MCP isolation**: Both read-only and writable turns now pass `-c mcp_servers={}` by default so Codex does not load unrelated global MCP servers on startup. Set `AGENT_TEAM_CODEX_ALLOW_GLOBAL_MCP=1` to opt in for writable turns only; the adapter ignores it in read-only and review turns and does not pass it to the child process.
- **Managed worktree roots and Vitest isolation**: Windows defaults to `%LOCALAPPDATA%\agent-team-wt` (with profile and home fallbacks) to avoid Codex sandbox ACL scans over `%TEMP%` without putting worktrees in target repositories. POSIX keeps `os.tmpdir()`. The optional `AGENT_TEAM_WORKTREE_ROOT` rejects relative paths, NUL bytes, symlink or junction roots, and roots at or inside the repository. The `agent-team-<member>-*/{worktree,hooks}` layout remains compatible with `worktree-merge.ts` cleanup and garbage collection. `active-workspace.ts` prevents managed checkouts from replacing the primary workspace record without pulling Git tooling into lightweight hook bundles. Unless a root is already configured, Vitest uses a temporary `AGENT_TEAM_WORKTREE_ROOT` and removes it on teardown.
- **Release metadata**: Synchronized version declarations to `1.4.1`.

## 1.4.0

These are the changes in 1.4.0. See [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) for the release date and official status.

### Added

- **Local CLI providers**: Added six adapters for external members: `codex-cli`, `agy-cli`, `gemini-cli`, `claude-cli`, `opencode-cli`, and `dsh-cli`. They share binary resolution, process handling, JSONL streaming, prompt construction, protocol metadata, and an adapter registry in `mcp-server/src/external/cli/`. The board streams transcript events as they arrive, and members can resume a CLI session across turns within the same MCP process. Read-only and review turns use adapter-specific restrictions and fail on reported violations or incomplete streams; these checks do not replace host isolation or enforce Agent Team write scopes. Adapters declare model and effort support: Gemini and DeepSeek Harness ignore effort overrides, and DeepSeek Harness accepts only `default`, using its own model configuration. Windows process handling supports paths with spaces and resolves `cmd.exe` and `taskkill.exe` from the host's System32 directory rather than `PATH` or `COMSPEC`.
- **Local CLI configuration and usage**: `models.json` entries for CLI providers require a loopback URL and reject `apiKey` and `apiKeyEnv`; the URL identifies a local adapter rather than an HTTP target. Child processes receive allowlisted host environment variables, with per-provider additions. The Claude Code adapter forwards relay settings and redacts forwarded API key and auth token values, and reports cache-creation tokens as `cacheWrite`.
- **Local CLI model discovery**: `agy-cli` runs `agy models`, `gemini-cli` runs `gemini models -o json`, and `opencode-cli` runs `opencode models --pure --verbose`. `codex-cli` safely reads up to 2 MiB from `models_cache.json` under `CODEX_HOME` (if fully qualified) or `~/.codex`; if the cache has no usable entries, it returns only `default`. CLI catalogs share filtering for known secrets and credential-like strings and are capped at 256 models. Static fallback lists contain only `default`, except for `claude-cli`, which retains the `default`, `sonnet`, `opus`, and `haiku` aliases.
- **Marketplace release manifest**: Added `agy-market.json` with `schemaVersion: 1`, Windows, macOS, and Linux platforms, categories, and tags. It declares `agent-team.tar.gz` as the prebuilt release asset. `scripts/package_release.py` includes the manifest in its allowlist for both archives. Archive tests check the packaged manifest and verify that a missing manifest produces no artifacts.

### Changed

- **Project license**: Restored the standard MIT License in place of `MITNC-1.0`, with matching updates to `LICENSE`, `package.json`, `package-lock.json`, both READMEs, and `THIRD_PARTY_NOTICES.md`.
- **Shared CLI integration and Codex compatibility**: Replaced Codex-specific handling in shared runtime, settings, and documentation with protocol-based handling. The runtime uses `cliSessionId` instead of `codexThreadId` and clears it when switching away from CLI or between CLI protocols. The browser uses `protocol-metadata.ts` without pulling in process adapters or `node:*` imports. A version probe enables `--effort`, `--web-search disabled` for read-only turns, and `--sandbox` for new sessions on Codex CLI `0.180.0` and later. Older or unrecognized versions use `-c` overrides; resumed sessions also use `-c` for the sandbox setting.
- **Gemini CLI workspace trust**: The adapter sets `GEMINI_CLI_TRUST_WORKSPACE=true` in the child environment for workspaces and worktrees already approved by Agent Team. Read-only turns still use `--approval-mode plan`.
- **Settings and documentation**: Model Settings offers 10 protocol choices, including presets for all six local CLIs, and shows `cli_unavailable` diagnostics across CLI providers. The preset dropdown uses Local and Cloud `<optgroup>` headers that update when the language changes. Option labels drop the `· <category>` suffix but keep disambiguating parentheses; all six local CLI names use `(Local)` in English and `(本地)` in Simplified Chinese. Verified 1,566 locale keys for English and Simplified Chinese. Updated both READMEs and `skills/agent-team/references/hooks-and-cli.md` while keeping `SKILL.md` under 10,000 bytes.
- **Release metadata**: Synchronized version declarations to `1.4.0`.

## 1.3.0

These are the changes in 1.3.0. See [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) for the release date and official status.

### Added

- **Deterministic board delivery summary (`team_board_summary` and `team_ui_board_summary`)**: Generates Markdown in `handover` or `pr` format, in Simplified Chinese or English, without using LLM tokens or guessing model or cost data. Reads the board without writing to or initializing it. Redacts data before surrogate-safe UTF-8 truncation, scrubs workspace and absolute paths, escapes table cells, and caps output at 64 KiB. Matches live `reasoning_effort` by `member_id`; when an activity record exists, its `created_at` generation must also match. The board header export menu copies the summary to the clipboard or shows it in a read-only `<textarea>` for manual copying. The MCP server exposes 61 tools (45 app-only).
- **Board filters and `blocked_by` dependency highlights**: Client-side search matches `id`, `subject`, `owner`, `write_scopes`, and `artifact_paths`; clear it with the clear button or `Esc`. Unlike Spotlight member focus (`.is-dimmed`) alone, the assignee dropdown also hides non-matching tasks while syncing focus. An attention and review filter covers `blocked`, `in_review`, `changes_requested`, and `interrupted`. The board shows a match count and an empty state, and resets search, assignee, and attention filters on session or board changes. Hovering over, focusing, or selecting a task highlights its upstream and downstream dependencies with cycle-safe traversal and `data-dep-*` attributes, without rebuilding the DOM or recalculating FLIP layout. Waiting badges identify unmet dependencies, and a reveal action shows dependencies hidden by filters.
- **Per-member stats breakdown**: The stats popover shows per-member token usage, cost, and prompt-cache hit rate ranked by known cost, cost, total tokens, and member ID. It shows the first six rows when collapsed, expands to show the rest, and provides keyboard-accessible links to member details. Unchanged snapshots leave the DOM intact.

### Changed

- **In-place external member budget grants and `reasoning_effort` switching**: `can_continue` retains its turn-only meaning. Runtime projections, cross-process runtime controls, and the browser snapshot reader now carry safe prompt-window usage and limit counters, budget eligibility evidence (deriving `can_continue_budget`), and `reasoning_effort`. Member details offer an explicit token or cost top-up form that requires `expected_created_at` and refuses `unmeasurable` cost windows. Model switching via `team_ui_member_switch_model` / `switchModel` accepts optional `reasoning_effort` (`off`, `low`, `medium`, `high`, `xhigh`, or `max`). Same-model changes apply in place subject to streaming and overflow locks. Switching to another model without specifying an effort restores that model's default.
- **Bilingual UI copy, CSS budget, and CI runtime**: Verified 1,556 locale keys for English and Simplified Chinese. `liquid-glass.css` stays within its 40 KiB budget and retains accessibility fallbacks. GitHub Actions workflows (`ci.yml` and `release.yml`) use action versions that run natively on Node.js 24: `checkout@v7`, `setup-node@v7`, `setup-python@v7`, `upload-artifact@v7`, and `download-artifact@v8`.
- **Release metadata**: Synchronized version declarations to `1.3.0`.

## 1.2.0

These are the changes in 1.2.0. See [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) for the release date and official status.

### Changed

- **Task board**: The MCP App is now the only visual task board. The old Sidecar web dashboard has been removed; `team-wake` still sends automatic wake-ups without a UI.
- **Read-only tools**: Native `read_file`, `list_dir`, and `grep_search` no longer run activity hooks.
- **Board refresh and conversation links**: Unchanged snapshots can return a compact reply, so the App polls less often while idle. Failed requests back off and retry with a full snapshot. Native conversation links use the MCP App host’s link capability; if opening is unavailable or fails, the App copies the URI or displays it for manual copying.
- **Workspace search**: `grep_search` and `find_files` skip `dist`, `build`, `.next`, `target`, `.venv`, and `coverage` by default. Pass an explicit `path` to search inside them.

## 1.1.2

These are the changes in 1.1.2. See [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) for the release date and official status.

### Changed

- **Board refresh**: Snapshots read tasks, activity, and native conversation data in parallel. Refreshes reuse unchanged task rows, activity entries, and team topology nodes.
- **Task history and member transcripts**: Repeat reads reuse verified data and parse newly appended entries incrementally, falling back to a full read when needed.
- **Startup and packaging**: MCP, the board CLI, and the Team Wake Sidecar load heavier components on demand. Sidecar clients watching the same events share polling, and builds include compact model catalogs and optimized bundled avatar images.

### Fixed

- **Chibi Doll portraits**: Removed patches of white background trapped in hair gaps and along the portrait outlines.
- **Snapshot redaction**: Model fields are redacted before being shortened for display.
- **Board cleanup race**: Cleanup shares the task writers’ journal lock and skips busy boards. It replays the journal under the lock before committing the archive marker, so a task created or reopened during the activity check keeps the board active.
- **Archive failure handling**: Cleanup leaves a lock it cannot identify untouched. Once the archive marker is committed, later directory checks or lock-release failures do not change the archive receipt.
- **MCP App text fallback**: In hosts that preserve `_meta` but omit `structuredContent`, the App can read board data, paginated results, runtime policies, and cleanup results from the JSON text response.

## 1.1.1

These are the changes in 1.1.1. See [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) for the release date and official status.

### Added

- **GitHub Flavored Markdown**: The shared UI renderer (`mcp-server/ui/markdown.ts`) now uses `marked` 18.4.2 only as a lexer and builds the DOM directly. It supports tables with column alignment, strikethrough (`<del>`), task-list checkboxes rendered without `<input>`, and nested inline formatting. Raw HTML, entities, links, and images stay literal; the renderer uses no `innerHTML` and creates no `<a>`, `<img>`, or executable tags. `THIRD_PARTY_NOTICES.md` lists `marked` and its MIT license.
- **Artifact path copying**: Settings → Appearance lets you choose the copied path format. The preference is stored in `localStorage` and defaults to project-relative paths; full paths use the workspace’s Windows or POSIX separators. Hold `Shift` while clicking an artifact path to copy in the other format for that click only.

### Changed

- **Liquid Glass 2.0 coverage**: Extended the treatment to `.toast`, `.status-card`, `.meta-chip`, `.task-chip`, `.board-focus`, and inline confirmation and preview containers, with accessible fallbacks for reduced motion, reduced transparency, higher contrast, and forced colors. Glass styling stays out of `solid-minimal`.
- **Shorter bilingual copy**: Removed repetitive disclaimers from the English and Simplified Chinese UI and backend messages while retaining actionable safety and data-loss guidance. `scripts/verify-i18n.mjs` verifies 1,543 locale keys.
- **Plugin icon**: `assets/logo.png` now uses a Liquid Glass squircle on a transparent background, with a larger sculpted gold crown and cyan-blue teammate nodes.
- **Release metadata**: Synchronized version declarations to `1.1.1`.

### Fixed

- **Manual review after the automated round limit**: Fixed a deadlock when rework was resubmitted after `max_review_rounds` was exhausted. Both `RuntimeReview.triggerAutomatedReviewIfConfigured` and `RuntimeRecovery.recoverReviewTasks` move exhausted submissions (`currentRounds > maxRounds`) to `blocked` through a strictly validated board hold (`appendHistory: false` in `task-board.ts`). The hold preserves author output, `review_history`, and attempt counts without duplicate Lead wake notifications. Before the hard cap, the hold is `manual_required`, so a submission held at round 9 can still receive manual approval in round 10. Once round 10 is exhausted, the Lead must use `reopen` to start a new cycle.

## 1.1.0

These are the changes in 1.1.0. See [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) for the release date and official status.

### Added

- **English and Simplified Chinese UI**: Added the zero-dependency `mcp-server/ui/i18n/` module with 1,546 bilingual message keys, six validation gates in `scripts/verify-i18n.mjs`, and additive structured backend `*_i18n` fields that preserve existing responses. The global `~/.gemini/config/agent-team/ui-preferences.json` persists the language preference across the MCP App and Sidecar. Auto resolves URL `?lang=` → `hostContext.locale` → browser language preferences → `zh-CN`.
- **Third-party notices and acknowledgements**: Added `THIRD_PARTY_NOTICES.md` to the source repository and both prebuilt archives (ZIP and TAR.GZ). An esbuild metafile audit of five entry points identified 45 non-dev runtime packages contributing to `dist/`, including two bundled versions of `retry`; the notices also cover the browser-bundled `@modelcontextprotocol/ext-apps` and built-in LobeHub Icons artwork. Both READMEs now end with acknowledgements and a statement that this independent community plugin is not affiliated with, sponsored by, or endorsed by Google or Google Antigravity.
- **Six localized screenshots**: Replaced the README screenshots with three per language in `assets/screenshots/en/` and `assets/screenshots/zh-CN/`, based on a sanitized offline reconstruction of the `panel-wake-fixes` demo.

### Changed

- **Bilingual documentation layout**: The default English `README.md`, `CHANGELOG.md`, `AVATAR-PACK-SPEC.md`, and `CONTRIBUTING.md` are at the repository root; their Simplified Chinese counterparts are in `i18n/zh-CN/`. The `plugin.json` `suggestedPrompts` now match the English entry point. Both READMEs have shorter navigation and introductions, fold away packaging details and low-level approval and credential policies, and update interaction guidance and self-check commands.
- **Project license**: Original code and documentation moved from MIT to the source-available MIT + NO CLAUDE License (`MITNC-1.0`, `LicenseRef-MITNC-1.0`). The root `package.json` declares `"license": "SEE LICENSE IN LICENSE"`. Bundled third-party dependencies and built-in LobeHub Icons retain their original open-source licenses (see `THIRD_PARTY_NOTICES.md` and the artwork’s `NOTICE.txt`).
- **Release metadata and packaging**: Synchronized version declarations to `1.1.0`. The package allowlist and both Python test suites cover the six localized screenshots and `THIRD_PARTY_NOTICES.md`, with sentinel checks that keep old screenshots out of the archives.

### Fixed

- **Parallel projects**: The hook updates `active-workspace.json` only if the target workspace contains `.agent-team`. The UI protects boards with running members and boards explicitly opened or manually selected, so in-flight `selectBoard` or `recoverBoard` responses from another project no longer overwrite the current board list.
- **Lead rebinding and `team-wake` diagnostics**: The same Lead session can rebind to a different board under lock with atomic binding-index updates; the old binding is also cleaned up under lock. Role changes remain forbidden, and the hook rechecks the binding under the activity lock. With `team-wake` enabled on a persistent board but no Lead bound, `spawn`, `message`, and `wait` now consistently report `sidecar_wake_active: false` and `wake_inactive_reason: "lead_not_bound"`.
- **Stable and persistent alert dismissals**: Node signatures no longer include changing timestamps. `dismissedAttentionKeys` persists in `localStorage` with a 200-entry FIFO cap and prunes resolved alerts on the same board. Historical `blocked` external nodes that are no longer actionable and have no unfinished tasks can be silenced only under the same strict evidence rules.
- **Member detail header**: Removed the duplicate 96px avatar and moved member metadata and round counts into `#member-head`. `#member-mini` keeps the original-art/pixel-art toggle and stays in sync across all three states and language changes.
- **Duplicate Sidecar Web UI entry**: `sidecars/team-wake/sidecar.json` now uses headless mode (`has_web_ui: false`), retaining headless wake functionality and `web-ui.mjs`.
- **Board menu and narrow English layout**: `renderBoardMenu()` refreshes the open menu in place, retaining its scroll position and focus when archiving, cleaning up, or switching visibility. Footer buttons wrap correctly at narrow widths in English.
- **Diff navigation**: `.diff-file-nav` groups files by parent directory in collapsible `<details>` lists and offers a path filter at eight or more files. Untracked (`??`) files do not get fabricated `+0 −0` counts when data is unavailable; counts update as diffs load on demand. The expanded drawer no longer repeats its title.
- **Diff file opening and clipboard fallback**: The UI checks host support for `app.openLink`; otherwise it copies the absolute path and shows a localized toast, retaining the `[redacted]` guard. The UI now shares one `copyText` clipboard fallback.

**Verification boundary:** Verified in the current Antigravity desktop host that all three `app-only` write tools (`team_ui_approval_save`, `team_ui_plan_decide`, and `team_ui_task_review`) are blocked by the host layer (`is not enabled`).

## 1.0.2

These are the changes in 1.0.2. See [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) for the release date and official status.

### Fixed

- **Git argument guard for read-only members (P1-1)**: Check options according to whether they appear before or after the Git subcommand, restoring read-only queries such as `git status -u`, `git diff -C`, and `git grep -c`. The guard rejects global options that override the directory or configuration, restricted subcommand options such as `--output` and `--ext-diff`, and branch mutations.

## 1.0.1

These are the changes in 1.0.1. See [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) for the release date and official status.

### Fixed

- **Web search and fetch**: Projects and drafts can no longer authorize host-environment access for protected bindings. Protected custom bindings can be managed only in the global `~/.gemini/config/agent-team/web-tools.json` that you control and workspaces cannot modify; fixed official combinations remain available under the existing rules. The settings UI cannot add, rebind, clear, or delete these global bindings or change global credential-reuse authorizations, and saving a project does not copy keys entered directly in the global file. Authorization is rechecked before every request; fetch also rechecks after resolving the target and before fallback. Auto-selection skips denied providers; a denied route sends no request and does not fall back to direct fetch. **Needs global confirmation** means the binding lacks global authorization; it does not mean a key is missing. Before enabling or keeping protected credentials, verify the source and authorization of any existing global configuration. Unapproved legacy project entries are not migrated and their credentials are not copied; change the original entry to a supported binding or delete it.
- **One-click diagnostics**: Compares the running version with each readable version from the plugin's own `plugin.json` and `package.json`, without falling back to manifests in the project workspace. The check warns if any manifest version differs or if a connected MCP runtime reports a different version. With no such mismatch and at least one readable manifest version, the summary reports agreement; this does not mean both manifests were verified.
- **Strict approval and review**: In `strict`, approve or reject the current plan revision in the board UI only. Approval requires the board to show every task in full at that revision. Manual review is available only when the server marks the current task revision `manual_required`. In `strict`, manual verdicts are recorded in the board UI only; they are blocked while the reviewer is active or their status is unknown.
- **Approval policy**: Without an explicit, trusted override in the MCP process environment, global `strict` is the minimum for projects. Unreadable, malformed, or invalid approval configuration is reported as an error and keeps `strict` in effect.

### Compatibility

- Removed the model tool `team_approval_set_mode`; use board settings instead. The legacy `confirmed_by_user` argument no longer grants approval authority. In `strict`, models cannot record plan decisions or review verdicts using `team_plan_decide` or `team_task_update(action=review)`.

**Verification boundary:** The three UI write endpoints for saving the approval mode, deciding a plan, and recording a manual review verdict are intended for the board only, not for ordinary model tools. SEC-002A is closed with risk accepted; isolation testing in the real Antigravity host was skipped for this version, so actual isolation remains unverified. SEC-002B does not cover plugin tampering by same-account processes with arbitrary shell or disk-write access, nor does it guarantee a natural person's identity or action.

Once the release is published, see the [v1.0.1 release page on GitHub](https://github.com/rein1t/agy-agent-team/releases/tag/v1.0.1) for upgrade and verification steps, the release date, and final assets.

## 1.0.0

These are the changes in 1.0.0. See the `v1.0.0` entry on [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) for the release date, status, and final assets.

### Added

- Rewrote the [Chinese homepage](i18n/zh-CN/README.md) and added a complete [English version](README.md), with links at the top of both pages. Added three offline Skyglass example screenshots (dark full board, two review rounds, and a narrow light board; all use simulated data). Added Chinese and English changelogs that link to each other at the top and back to the homepage in the same language.
- Added local version checks, packaging, and standalone MCP verification: a single allowlisted payload now builds both the ZIP and the generic `agent-team.tar.gz`. The four assets are fixed as `agent-team-v1.0.0.zip`, `agent-team-v1.0.0.zip.sha256`, `agent-team.tar.gz`, and `agent-team.tar.gz.sha256`. Each archive is extracted and content-checked independently and gets its own standalone MCP handshake. ZIP is the preferred manual install; `agent-team.tar.gz` is for marketplaces that require a `.tar.gz` asset and is not GitHub's auto-generated source archive.
- Added the source-repository contribution guide `CONTRIBUTING.md` and a read-only CI workflow that checks versions, installation, types, build, tests, packaging, and MCP on Windows and Ubuntu.
- Added a Release draft workflow definition: publishing requires separate authorization; only a new tag event that passes validation can create a draft and bind the four assets with their respective SHA-256 files. Manual rehearsals are read-only, and no formal release is created automatically.

### Changed

- The `package.json` inside the prebuilt ZIP and tar.gz is projected to minimal runtime metadata containing only `name`, `version`, `type`, `license`, `engines`, `private`, and `description`; it carries no `scripts` or declarations such as `dependencies`, `devDependencies`, and `optionalDependencies`. Packaging does not rewrite the source manifest, and all other files keep their original bytes.
- Installation docs and the contribution guide now describe the four assets and dual-handshake contract: ZIP is preferred for manual installs, both archives carry the same payload and are checked independently with their own MCP handshakes, and each checksum file matches only its archive. They also explain that the optional native dependency `sharp` is not shipped in prebuilt packages (without it, only optional PNG pixelation is unavailable; built-in avatars and regular operation do not depend on it), while build/test dependencies such as TypeScript, esbuild, and Vitest are installed only from source.
- Tests are collected only from the root `mcp-server/tests`, and root-level local isolation directories are ignored. The liquid-glass stylesheet now uses LF line endings so Windows checkouts do not change its bytes.
- Current version declarations are now synchronized to `1.0.0`.

### Fixed

- Moved the Aux Pane entry declaration to `ui_config.views` in `sidecars/team-wake/sidecar.json`, fixing the old top-level `entrypoint` field being ignored by official CLI 1.5.32.
- Fixed right-edge clipping of the bottom activity bar's live activity button in a 390px-wide viewport.
- Wake Sidecar configuration reads, writes, and the manual copy example all use only the `sidecars` key for the current plugin manifest identity: `agent-team/team-wake` for the regular install and `rein1t--agent-team/team-wake` for the experimental `rein1t--agent-team` install. They do not fall back to the other name; do not mix the two key sets.
- Fixed avatar ZIP import to reject trailing complete bytes after a raw Deflate stream consistently across decompression implementations; this was verified within the current test scope and is not a claim that all environments have been verified.
- Experimental install-name compatibility: when the plugin is installed as `rein1t--agent-team`, hooks bind exactly one scoped server name, `rein1t--agent-team_task-board`, from their own `plugin.json` manifest; an `agent-team` install keeps the short name `agent-team_task-board`. Both support lazy `call_mcp_tool` and eager `mcp_…` calls, covering plan approval/rejection, task completion, and member external-message detection. This is install-name compatibility, not a claim that the plugin is listed in any marketplace. Known limitations:
  - Naming and validation: AGY Market is a community directory, not the official Google marketplace; its naming convention joins the namespace and plugin name with a double hyphen. Google's official strict kebab-case requirement does not allow double hyphens. Official CLI 1.5.32 reports zero warnings for the short name `agent-team`; the experimental name installs by default, but `--strict` reports two warnings (the double hyphen and the tool-name prefix length) and exits non-zero.
  - Tool names and prefix: this release renames the four app-only avatar-pack import tools from `team_ui_avatar_pack_import_*` to `team_ui_avatar_import_*`. Under the experimental name, the longest full name is 62/64, no longer over the per-name limit; however, the 34-character prefix `mcp_rein1t--agent-team_task-board_`, formed from the install name and server key, still triggers a general length-budget warning. Loading this scope in the real desktop app has not been verified.
  - Use and upgrade: prefer the canonical short name `agent-team`, and do not rename the plugin yourself to work around these limits. When upgrading from an older version, update the whole package and reload the UI; do not mix old and new files.

## [0.7.5](https://github.com/rein1t/agy-agent-team/releases/tag/v0.7.5) - 2026-12-17

Release: Agent Team v0.7.5｜全页看板与跨项目恢复 (Full-page board and cross-project recovery).

### Added

- An independent full-page board in Antigravity's left **Plugins** menu: existing task boards can be viewed without sending a chat message first, while the right-side Aux Pane remains available.
- An MIT license for the project and third-party icon notices, along with a unified display name and icon.

### Changed

- Opening the board manually only restores existing boards; it does not create a default board automatically.
- Workers and Reviewers use the host model settings by default and give priority to a model the user explicitly specified. Auto-wakeup and fallback waiting guidance were updated to avoid setting duplicate fallback timers.

### Fixed

- If the host workspace lookup fails, you can retry; it will not mistakenly select the previously used project.
- Quickly switching between same-named boards from different projects in the same view keeps each board's unsent direct-message and relay drafts. Drafts can still be edited and copied when the full page has no chat capability.

## [0.7.4](https://github.com/rein1t/agy-agent-team/tree/v0.7.4) - 2026-12-16

The starting tag `v0.7.4` (Agent Team v0.7.4) points to the initial commit `1c03672`.

- Provides a persistent task board shared by native subagents and optional external-model members: the Lead submits a plan, assigns tasks, and checks results; members work in parallel according to dependencies and write scopes; using only native members needs no third-party model configuration.
- Includes documentation on approval, task revisions, acceptance and independent review, isolated worktrees and manual merging, external-model authorization and budgets, troubleshooting, and local verification.
- Splits the external-member runtime by responsibility while keeping existing public entry points and configuration unchanged, so no configuration changes are needed.
