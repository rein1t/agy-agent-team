# Contributing

<p><strong>English</strong> &nbsp;·&nbsp; <a href="i18n/zh-CN/CONTRIBUTING.md">简体中文</a> &nbsp;·&nbsp; <a href="README.md">Back to home</a></p>

## 3-minute External Contributor Quick Start

This guide covers code, documentation, and workflow contributions. It ships with the source only, not in the prebuilt ZIP or tar.gz archives. You do not need to change live service settings or connect real services to contribute.

### Prerequisites

- Node.js >= 22.19.0
- Git
- Python 3.11+

### Quick Start

1. Fork the repository on GitHub and clone your fork. From the root of a clean, unshared checkout, start a short-lived branch instead of editing `main` directly:

   ```sh
   git switch -c fix/short-topic
   npm ci
   ```

2. Make a focused change, then run the TypeScript checks, build, full test suite, and bilingual checks together:

   ```sh
   npm run check
   ```

3. If you change `scripts/` or packaging, also run the Python workflow tests (standard library only):

   ```sh
   python -B -m unittest discover -s scripts/tests -p "test_*.py"
   ```

### Project Layout

- `mcp-server/src/`, `mcp-server/ui/`, `mcp-server/tests/`: MCP server, board UI, and tests.
- `scripts/`, `.github/workflows/`: build, verification, packaging, and CI workflows.
- `README.md`, `i18n/zh-CN/`: English project docs at the root and Simplified Chinese counterparts.

### Key Conventions

- **Privacy:** Use synthetic test data and dummy credentials. Never use real keys, models, boards, or user data for tests. Do not commit secrets, `.local/`, or `.worktrees/`. Sanitize logs and screenshots before sharing.
- **Bilingual changes:** Keep English and Simplified Chinese docs and UI copy in sync; run `npm run check:i18n` for the UI dictionaries.
- **CSS budget:** Keep `mcp-server/ui/liquid-glass.css` LF-only and at most 40 KiB (40,960 bytes).
- **Commits and releases:** Use [Conventional Commits](https://www.conventionalcommits.org/) (for example, `fix: clarify board status`). Leave release version bumps to maintainers unless explicitly requested.

### Submitting a PR

Open a pull request from your branch to `main`. Link any related issue, explain what changed and why, and include your OS, Node.js version, and check results (or why any check was not run). A maintainer reviews and merges after verification. Report suspected vulnerabilities privately as described in [the security policy](SECURITY.md), not in an issue or PR.

<details><summary><strong>Maintainer & Multi-Agent Worktree Isolation Policy (click to expand)</strong></summary>

This guide is for contributors submitting code, documentation, or workflow changes to this repository. `main` is the stable mainline: do not work directly on `main`. Make changes on short-lived branches, go through read-only verification and independent review, and have an authorized maintainer merge them. Contributing does not require modifying live service settings, and you must not use real credentials, models, boards, or user data for testing.

This document describes repository conventions and command entry points; it does not mean that CI, packaging, or release workflows have already passed verification in any environment. Actual status is determined by the workflows, scripts, and the latest CI or task records. `CONTRIBUTING.md` (English) and `i18n/zh-CN/CONTRIBUTING.md` (Simplified Chinese) ship with the source repository only and are not included in the prebuilt ZIP or tar.gz archives.

## Distinguishing Plugin Worktrees from Manual Development Worktrees

| Type | Creation and Ownership | Purpose and Cleanup Boundary |
| --- | --- | --- |
| Manual development / parallel ticket worktree | The Team Lead assigns the creator and owner for parallel tickets; for solo development, the developer creates it and serves as its owner | Placed at repository root `/.worktrees/<name>` as described below, with an independent branch, independent dependencies, and a single write scope; **not automatically cleaned up after merge** |
| Agent Team plugin runtime worktree | Created and recorded by the plugin runtime according to task and external-member workflows | Used for task execution with `workspace_mode: "worktree"`; cleanup runs only under the plugin's own creation evidence and safety conditions and must not be used to clean up manual worktrees, branches, or temporary directories |

`/.worktrees/` is strictly for manual development checkouts, and `/.local/` is strictly for machine-local private materials. Git ignores only the identically named directories at the repository **root**; all other `.gitignore` rules are unchanged. If a directory with the same name appears in a subdirectory, Git does not ignore it. These directories are local workspaces: do not commit them to version control, and do not store secrets, real credentials, or deliverables intended for long-term sharing in them. Do not create or formally enable these two directories before completing the isolation verification in the next section.

## Mainline Protection and Short-Lived Branches

- Keep `main` stable: do not work or commit directly on `main`, do not rewrite shared history, and do not maintain a long-lived `develop` branch.
- Create a short-lived branch for each line of work before making changes, named by purpose: `feat/<topic>`, `fix/<topic>`, `refactor/<topic>`, `docs/<topic>`, `chore/<topic>`, etc. Create release branches as needed. Use lowercase kebab-case for `<topic>`, keeping it brief and focused on a single purpose without mixing unrelated changes into the same branch.
- Each write scope on the same branch has only one writer at a time. When an independent checkout is needed, use a dedicated branch + worktree; never switch branches inside a shared worktree.
- Do not force-push or delete shared branches without authorization. During the PR stage, perform only read-only verification and independent review; merge only after authorization. This contribution workflow does not modify live settings such as branch protection, required checks, permissions, tags, or repository variables; do not treat this document or any YAML file as evidence that those server-side settings are active.

## Isolation Verification Before Enabling Directories

Formally enable `/.worktrees/` and `/.local/` only after all of the following checks have actually passed and been recorded. Until they pass, use only `.tmp/<topic>-<unique>/` for temporary verification and do not create real worktrees:

1. **Git ignore.** Run `python -B -m unittest discover -s scripts/tests -p test_isolation.py -v`, which verifies in an isolated temporary repository under `.tmp` that root `.local/` and `.worktrees/` paths are ignored while nested directories with the same names are not. You can also verify the root rules with `git check-ignore -v --no-index -- .worktrees/example .local/example` and confirm that `nested/.worktrees/example` and `nested/.local/example` do not match.
2. **Test collection isolation.** In an isolated copy under `.tmp`, add nested sentinel tests (for example, `.worktrees/sentinel/mcp-server/tests/sentinel.test.ts` and `.local/sentinel/mcp-server/tests/sentinel.test.ts`), install dependencies with `npm ci`, and run `npx vitest list --filesOnly` (or `npm test`). Tests under root `mcp-server/tests` must be collected normally, and none of the nested sentinel tests may appear.
3. **Packaging exclusion.** In a built isolated copy, place similar sentinels and temporary leftovers, run the packaging script, and inspect the ZIP and tar.gz manifests and extracted contents: they must not contain `.worktrees/`, `.local/`, `.tmp/`, dependencies, caches, or sentinels.

Record the actual commands, outputs, and leftover paths in the ticket. If any check fails, fix it only inside `.tmp` and do not enable the directories.

## Single-Line Changes: Only in a Non-Shared, Clean Worktree

Create and switch to a short-lived branch directly only when the current main worktree is not shared with other sessions or tickets, the staging area and working tree are clean (`git status --short --branch -uall` produces no output other than the branch line), and no other checkout depends on its current branch. Verify the baseline first, then run the executable example below:

```powershell
git status --short --branch -uall
git fetch origin
git rev-parse --verify origin/main
git switch -c docs/contributing origin/main
npm ci
```

If the worktree is shared, has uncommitted changes, or requires parallel checkouts, do not run `git switch` in it; use an independent worktree as described in the next section instead.

## Independent Checkout (Parallel Tickets or Shared Worktree)

For parallel tickets, the Team Lead determines and records the creator, owner, branch, directory, and baseline during dispatch; for solo development, the creator is responsible. Never borrow, switch, or overwrite someone else's worktree. After verification passes, if root `.worktrees/` does not yet exist, an authorized creator creates it first: `New-Item -ItemType Directory -Force -Path .worktrees | Out-Null`. The following example creates a new short-lived branch and independent checkout from the verified `origin/main`:

```powershell
git status --short --branch -uall
git fetch origin
git rev-parse --verify origin/main
git worktree add -b docs/contributing .worktrees/contributing origin/main

cd .worktrees/contributing
npm ci
```

- Branch from the actual verified tip commit of `origin/main` (or an approved baseline explicitly specified in the ticket), and record the 40-character baseline commit in the ticket/handoff record. To attach an independent checkout to an existing branch, use `git worktree add .worktrees/example <existing-short-branch>`; do not switch branches inside a shared worktree.
- Run `npm ci` inside each checkout's own directory so it uses its own `node_modules`. Do not share, copy, or symlink dependencies from other checkouts, do not install global packages, and do not use production credentials or real services.
- Environment baseline: Node.js 22.19.0 or a higher supported 22.x release, and Python 3.11+. Workflow scripts and workflow tests use only the Python standard library.

## Write Scopes, Verification, and Leftover Records

Before starting work, perform a read-only check of the ticket and latest version to confirm the write scope, dependencies, and acceptance commands. Only the current writer may edit a given write scope; do not overwrite others' changes. `write_scopes` conflict warnings are not file locks—confirm with the Team Lead before crossing boundaries or expanding a write scope. Edit only the paths listed in the ticket; do not refactor unrelated code or modify business logic, versions, or live configurations in passing.

Run verification in sequence from the root of this checkout:

```powershell
npm run typecheck
npm run build
npm test
python -B -m unittest discover -s scripts/tests -p "test_*.py"
```

- `npm test` continues to invoke `vitest run`, using the root `vitest.config.mjs` to explicitly select tests under root `mcp-server/tests`. Keep existing usage for the full suite and filters, for example:

  ```powershell
  npm test
  npm test -- e2e-golden-lifecycle
  npm test -- task-board.test.ts
  ```
  Arguments after `--` are positional filters passed to `vitest run` to narrow the run by test filename or path substring; use `npm test` without filters for the full suite. The root configuration does not collect tests from nested checkouts inside `/.worktrees/` or `/.local/`. Do not skip tests, weaken assertions, or narrow collection scope to make checks pass; when the final candidate changes materially, rerun the affected checks.
- The workflow test command uses only the Python standard library; do not run an extra `pip install`.
- Place temporary verification files in `.tmp/<topic>-<unique>/`, which is already covered by existing ignore rules. Create a fresh unique path each time and do not overwrite old directories. Do not use `.local/` or `.worktrees/` as temporary verification directories, and do not scatter copies alongside the project or outside the repository. `.tmp/` is not committed to version control and does not enter the plugin ZIP or tar.gz archives.
- Run `git status --short --branch -uall` both before and after verification to confirm that only this ticket's changes appear, with no dependencies, build artifacts, or verification leftovers dragged in.
- Record the following in the ticket, PR, or handoff, especially unverified items and leftover paths:

  ```text
  Ticket/Branch:
  Creator and Owner (single writer):
  Baseline and 40-character commit:
  worktree or independent checkout path:
  Write scopes:
  Verification commands and actual results:
  Unverified items and reasons:
  Temporary directories and verification leftovers (path, owner):
  Review and merge authorization status:
  ```

## CI, Packaging, and Release Dry-Run Interfaces

The workflows and scripts in the repository define these interfaces. This guide does not claim they have been run or passed verification.

### CI (Read-Only)

`.github/workflows/ci.yml` runs on `pull_request`, pushes to `main`, and `workflow_dispatch`. `windows-latest` is the primary target, and `ubuntu-latest` is an equally visible compatibility verification without soft failures; neither may be skipped or have failures swallowed. Both platforms run version checking, `npm ci`, `npm run typecheck`, `npm run build`, `npm run check:i18n`, `npm test`, and the workflow tests above in order, followed by packaging and four-asset verification:

```powershell
python -B scripts/package_release.py --output artifacts/release
python -B scripts/verify_release.py --assets artifacts/release
```

The two steps are named “打包、分别解压并独立握手验证 MCP” (package, extract separately, and run independent MCP handshake verification) and “核对四件资产的摘要与双包载荷” (verify the digests of the four assets and both archive payloads), covering separate extraction validation for both archives, two independent MCP handshakes, and digest binding; do not add soft-failing or bypassable substitute steps. Each platform then uploads the four assets in that directory as the artifact `ci-release-${{ matrix.os }}-${{ github.run_id }}-${{ github.run_attempt }}`. Routine contributions do not require, and must not unilaterally modify, live required checks or protection rules.

### Local Version Check and Packaging

The packaging script uses the Python standard library; run `npm run build` before packaging.

Command signatures (square brackets denote optional arguments—do not type the brackets literally):

```text
python -B scripts/package_release.py --check-version [--tag vX.Y.Z]
python -B scripts/package_release.py [--tag vX.Y.Z] [--output DIR]
python -B scripts/verify_release.py --assets DIR [--tag vX.Y.Z] [--github-output FILE]
```

Runnable examples (the last two require a completed build and no identically named outputs in the default output directory; `--output` must be an independent, dedicated artifact directory—do not use the project `.tmp` staging root or another staging directory itself. Only an independent, dedicated new or empty directory guarantees that exactly the four assets from this run are present upon success):

```powershell
python -B scripts/package_release.py --check-version
python -B scripts/package_release.py
python -B scripts/verify_release.py --assets artifacts/release
```

- `--check-version` checks version consistency only; passing `--tag vX.Y.Z` also validates the tag version. Replace `--tag` and `--output` with actual tag and directory values.
- The four outputs are fixed as `agent-team-vX.Y.Z.zip`, `agent-team-vX.Y.Z.zip.sha256`, `agent-team.tar.gz`, and `agent-team.tar.gz.sha256`. Both checksum lines use the format `<hex>  <basename>` followed by LF, and each file matches only its own archive. ZIP is the preferred manual-installation format, and `agent-team.tar.gz` is a USTAR gzip archive of the same payload, not GitHub's auto-generated source tarball.
- Both archives use the same allowlist and the same build inputs: their extracted file sets and per-file bytes are identical. The packaged `package.json` is a minimal runtime projection of the source file, retaining only whichever of `name`, `version`, `type`, `license`, `engines`, `private`, and `description` are present, without carrying `scripts`, `dependencies`, `devDependencies`, `optionalDependencies`, or similar declarations. Packaging does not rewrite the source manifest, and all other files match the source byte-for-byte. Optional `sharp` plus build and test dependencies are installed only in a source checkout via `npm ci` and are not included in prebuilt archives; when `sharp` is absent, only optional PNG pixelation is unavailable.
- Each archive is extracted separately into `.tmp/package-*/plugin` to validate its manifest, entry types, and contents, and each triggers an independent MCP handshake (two handshakes total); only after all checks pass are all four files written together. Before writing, the script refuses to overwrite any existing file with the same name; on write failure or conflict, it rolls back only the files created by the current run without touching existing files. `--output` defaults to `artifacts/release` and must be an independent, dedicated artifact directory—do not use the project `.tmp` staging root or any staging directory itself (packaging and handshakes create `package-*` and `mcp-*` staging directories under `.tmp`). When reusing a directory that contains other files, the script only refuses to overwrite identically named outputs without clearing existing files, and `verify_release.py --assets` rejects the directory because it does not contain exactly four files; CI and releases should each use an independent, dedicated new directory.
- The handshake entry point is `node scripts/verify-mcp.mjs <absolute-plugin-root>`, invoked by the Python packaging script. It creates its own isolated environment and validates the packaged version and configuration without relying on development checkout dependencies, real credentials, or live services.
- `python -B scripts/verify_release.py --assets <artifact-dir>` performs a separate read-only verification: it checks for exactly four regular files, exact checksum lines in both `.sha256` files, valid gzip and ZIP archives, and identical extracted path sets and per-file bytes. The default tag is taken from `v<version>` in the checked-out `package.json`; passing `--github-output FILE` appends `zip_sha256` and `tar_sha256`. Both the `verify` job in CI and the `validate` job in Release run it immediately after packaging.
- Under the same allowlist, the plugin ZIP and tar.gz archives include only required distribution files and exclude `CONTRIBUTING.md`, `i18n/zh-CN/CONTRIBUTING.md`, tests, `.git/`, nested checkouts, dependencies, caches, and verification leftovers. Both contribution guides ship with the source repository only; per-version release notes are hosted on GitHub Releases alongside `CHANGELOG.md`.

### Release and Manual Dry Run (Trust Preconditions)

Do not push release tags or trigger releases during routine contributions. A release tag must strictly match `vX.Y.Z` (three decimal segments with no leading zeros except a single `0`), and only a push that creates a new tag is accepted. Deleting or moving a tag is rejected (fail closed).

A release or manual dry run must simultaneously satisfy:

- The peeled commit of the tag equals the **separately authorized** repository variable `APPROVED_RELEASE_SHA` (a 40-character lowercase hexadecimal full commit SHA), and also equals both the current tip commit of `origin/main` and the event target commit; if approval is absent or any value differs, it is rejected. This variable is never configured automatically by the repository or contribution scripts.
- A manual dry run may only be triggered from `main` and must specify an existing tag in the required string input `tag` of `workflow_dispatch`. It runs the same read-only preflight checks, full build verification, four-asset verification (ZIP, tar.gz, and their respective SHA-256 files), and artifact upload (`release-<run_id>-<run_attempt>`) as a tag push, but it is **read-only, has no write job, and never creates a draft**. Once authorized, replace the placeholder with an authorized existing tag, for example:

  ```text
  gh workflow run release.yml --ref main -f tag=vX.Y.Z
  ```

- Only after a tag push passes all verification checks does a separate, controlled write job create a Release draft: it does not check out the repository, run repository scripts, or extract archives. It only downloads the `release-<run_id>-<run_attempt>` artifact from the current run, re-verifies that there are exactly four files, checks the outer container formats, both SHA-256 files and exact checksum lines, the two bound digests, and live remote refs, and then creates the draft with `gh release create --draft --verify-tag` attaching the four assets. The body is a brief verification note—bilingual release notes are written separately by the Lead—and neither `--generate-notes` nor `--notes-file` is used. Before writing, it rechecks the tag, mainline, and approval binding, does not overwrite an existing release, and does not automatically publish a final release. A tag-triggered GitHub Actions run reads its workflow definition from the ref that the tag points to.

These controls rest on server-side trust preconditions: only trusted maintainers can create tags, the tag namespace must be trusted and immutable and point only to approved `main` commits, and merges to mainline require approval and protection. Before separately authorizing or enabling a release, confirm a trusted `main` and tag namespace and keep that binding intact until the run completes; YAML inside the repository cannot replace those server-side protections. Checking remote refs and creating the release are also not an atomic operation. This contribution workflow does not modify live protections, permissions, variables, environments, secrets, or tag state, and does not write service configurations; actual authorization and trust preconditions are governed by the repository maintainer's latest confirmation.

GitHub repository variables are read when a run is queued, so subsequent changes do not retroactively affect queued or in-flight runs; revoking approval requires explicitly canceling in-flight runs rather than only changing the variable and assuming revocation. The controlled write job rechecks the approval value captured by the current run against the live remote tag and mainline binding before writing, without adding credentials or service configurations.

## Merge and Cleanup Boundaries

1. Before committing, inspect the exact diff, untracked files, and staged contents. During the PR stage, run only read-only verification and independent review; a failed review or a passing result from an older version or commit does not count as approval.
2. An authorized maintainer merges a branch that has passed final-candidate verification and review into `main` following repository procedures; there is no automatic merge.
3. After merging, this workflow does not automatically delete worktrees, branches, temporary directories, dependencies, or logs. Cleanup may occur only after the owner or Team Lead confirms that the worktree is clean, the changes are merged, and it is no longer needed, and explicitly authorizes it—for example:

   ```powershell
   git -C .worktrees/contributing status --short --branch -uall
   git worktree remove .worktrees/contributing
   git branch -d docs/contributing
   ```

4. Without authorization, never delete any files, directories, worktrees, branches, temporary verification leftovers, caches, or someone else's changes; do not substitute confirmation with commands such as `git reset --hard`, `git clean -fdx`, `git worktree remove --force`, or `git branch -D`. The plugin runtime's cleanup rules for its own worktrees do not apply to manual worktrees or verification leftovers.

</details>
