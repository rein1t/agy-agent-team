import * as nodeFsp from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import type { AgentMessage, AgentTurnContext, StreamFn } from "@earendil-works/pi-agent-core";
import { toToolDeclaration } from "@earendil-works/pi-ai";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { ActivityState } from "../activity.js";
import { resolveRuntimePolicy } from "../runtime-policy.js";
import type { TaskBoard } from "../task-board.js";
import { TeamError, type CompactTaskView } from "../types.js";
import { MAX_MODEL_ALIAS_LENGTH, TURN_REASONING_EFFORTS } from "./config.js";
import type { ExternalProtocol, ExternalModelConfig, ModelRegistry, Redactor, TurnReasoningEffort, WorkspaceToolName } from "./config.js";
import { createExternalModel } from "./model-factory.js";
import { getCliAdapter, type CliAdapterDescriptor } from "./cli/registry.js";
import { buildForkHandoff } from "./runtime-context.js";
import type { KillResult, SpawnMemberArgs, SpawnResult, SwitchModelOptions, SwitchModelResult } from "./runtime-contracts.js";
import type { RuntimeDelivery } from "./runtime-delivery.js";
import { errorMessageOf, fsFailure, runtimeError, sanitizeUnexpected, unsafeStateError } from "./runtime-errors.js";
import type { RuntimeHandover } from "./runtime-handover.js";
import type { RuntimeMetering } from "./runtime-metering.js";
import { buildReviewPrompt, buildSystemPrompt, MAX_INITIAL_MESSAGE_LENGTH } from "./runtime-prompt.js";
import { boundedText, publicWorkspacePath, statusOf } from "./runtime-projection.js";
import type { RuntimeRecovery } from "./runtime-recovery.js";
import type { RuntimeReview } from "./runtime-review.js";
import { RunFile } from "./runtime-run-file.js";
import type { RuntimeRuns } from "./runtime-runs.js";
import {
  EXTERNAL_DIR_NAME, MAX_ERROR_LENGTH, MAX_JSONL_FIELD_LENGTH, MEMBER_ID_PREFIX, MEMBER_KILLED_REASON,
  ORPHAN_REVIEW_WORKER_PREFIX, checkPromptSize, collectTaskRefs, combineSignals, ensureDirectory,
  MemberTranscript, memberKilled, memberNotFound, nowIso, samePath, toError,
  type BoardState, type MemberRecord, type NormalizedSpawnArgs, type WorkspaceLease,
} from "./runtime-state.js";
import type { RuntimeTools } from "./runtime-tools.js";
import { emptyUsageTotals, type ModelUsageBucket } from "./runtime-usage.js";
import { MAX_ROLE_PROMPT_LENGTH, intersectAllowedTools, normalizeMemberId, validateSpawnArgs } from "./runtime-validation.js";
import { prepareWorkspace, type PreparedWorkspaceCleanup } from "./workspace-tools.js";

const REVIEWER_WORKSPACE_TOOLS = new Set<WorkspaceToolName>([
  "read_file", "list_dir", "grep_search", "find_files", "git_status", "git_diff",
]);

function cliReadOnly(
  adapter: CliAdapterDescriptor, member: Pick<MemberRecord, "readOnly" | "reviewTaskId">, tools: readonly WorkspaceToolName[],
): boolean {
  if (member.readOnly || member.reviewTaskId !== undefined) return true;
  const shell = tools.includes("run_command");
  if (adapter.requiresRunCommandForWrite && !shell && (tools.includes("write_file") || tools.includes("edit_file"))) {
    throw runtimeError("TEAM_INVALID_ARGUMENT",
      `Writable ${adapter.name} cannot restrict shell access without run_command. Enable run_command or use read-only tools.`);
  }
  return adapter.readOnlyPolicy === "unless_shell_enabled" && !shell;
}

/** How long shutdown waits for one aborted run to settle. */
const IDLE_TIMEOUT_MS = 5000;

interface MemberSetupOptions {
  readonly resumeMessages?: readonly AgentMessage[];
  readonly allowExistingRunFile?: boolean;
  readonly resumedTasks?: string[];
}

interface RuntimeMembersDependencies {
  readonly boards: ReadonlyMap<string, BoardState>;
  readonly env: NodeJS.ProcessEnv;
  readonly home: string | undefined;
  readonly policyText: string;
  readonly tools: Pick<RuntimeTools, "buildTools" | "beforeToolCall" | "afterToolCall">;
  readonly metering: Pick<RuntimeMetering, "switchModelBudget" | "transformContext" | "wrapStreamFn" | "finishTurn" | "cancelOverflowRecovery">;
  readonly runs: Pick<RuntimeRuns, "startRun" | "startContinuation" | "handleAgentEvent" | "resumeMemberTasks" | "pendingTaskBlocks">;
  readonly recovery: Pick<RuntimeRecovery, "persistExecution" | "persistExecutionBeforeRun" | "stopHeartbeat" | "drainHeartbeats" | "recordInterruptedByKill">;
  readonly delivery: Pick<RuntimeDelivery, "detachFollowUps" | "clearMemberQueue">;
  readonly handover: Pick<RuntimeHandover, "takeHandoverLease" | "releasePendingHandovers">;
  readonly review: Pick<RuntimeReview, "finalizeAutomatedReview">;
  boardState(board: TaskBoard): BoardState;
  loadRegistry(state: BoardState, configWorkspaceRoot?: string): ModelRegistry;
  noteActivity(record: MemberRecord, state: ActivityState, tool?: string): void;
  batchActivity(state: BoardState): void;
  markDirty(state: BoardState): void;
  flushActivity(state: BoardState): Promise<void>;
  notifyWaiters(state: BoardState): void;
  queueWake(record: Pick<MemberRecord, "state" | "memberId" | "redact"> & { killed?: boolean }, kind: "error", text: string): Promise<void>;
}

/**
 * Creates and then re-resolves the whole state directory chain.
 *
 * Checking only the leaf would let a linked `.agent-team` (or a linked board directory)
 * redirect every run record and the activity snapshot outside the workspace, so each
 * level must resolve to exactly the expected path; anything else fails closed.
 */
async function assertStateDirectories(state: BoardState, redact: Redactor): Promise<void> {
  const expectedState = path.resolve(state.stateDir);
  const chain: readonly { label: string; dir: string; expected: string }[] = [
    { label: "state directory", dir: state.stateDir, expected: expectedState },
    { label: "board directory", dir: state.boardDir, expected: path.join(expectedState, state.boardId) },
    {
      label: "external directory",
      dir: state.externalDir,
      expected: path.join(expectedState, state.boardId, EXTERNAL_DIR_NAME),
    },
  ];
  for (const entry of chain) {
    await ensureDirectory(entry.dir, redact);
    let resolved: string;
    try {
      resolved = await nodeFsp.realpath(entry.dir);
    } catch (error) {
      throw fsFailure("resolve", entry.dir, error, redact);
    }
    if (!samePath(path.resolve(resolved), entry.expected)) {
      throw unsafeStateError(redact, "the " + entry.label + " resolves outside the expected team state path", {
        path: entry.dir,
        reason: "unsafe-state-directory",
      });
    }
  }
}

/** Returns true only when the idle promise resolves within the deadline. */
function waitBounded(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (idle: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(idle);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref();
    void promise.then(() => finish(true), () => finish(false));
  });
}

/** Owns startup, per-member control, workspace attachment and ordered shutdown. */
export class RuntimeMembers {
  private readonly lifetime = new AbortController();
  private readonly pendingSetups = new Set<Promise<void>>();
  // Identity, not name, scopes guards to a single member generation on a single board.
  private readonly terminatingMembers = new WeakSet<MemberRecord>();
  private readonly controls = new WeakMap<MemberRecord, { readonly token: number }>();
  private controlCounter = 0;
  private closed = false;
  private closing: Promise<void> | null = null;

  constructor(private readonly deps: RuntimeMembersDependencies) {}

  get lifetimeSignal(): AbortSignal {
    return this.lifetime.signal;
  }

  isClosed(): boolean {
    return this.closed;
  }

  isTerminating(record: MemberRecord): boolean {
    return this.terminatingMembers.has(record);
  }

  hasControl(record: MemberRecord): boolean {
    return this.controls.has(record);
  }

  stopPreviousOwner(record: MemberRecord): Promise<KillResult> {
    this.controls.delete(record);
    return this.terminateMember(record);
  }

  /**
   * Reserves a member id, prepares its workspace and starts its first turn in the
   * background. Resolves as soon as the member is live and running.
   */
  async spawn(board: TaskBoard, args: SpawnMemberArgs, signal?: AbortSignal): Promise<SpawnResult> {
    this.assertOpen();
    const state = this.deps.boardState(board);
    const request = validateSpawnArgs(args);
    const registry = this.deps.loadRegistry(state, request.toolWorkspaceRoot);
    return this.spawnWithRegistry(board, state, request, registry, signal);
  }

  spawnReviewer(
    board: TaskBoard, task: CompactTaskView, previousRedact: Redactor,
    args: Omit<SpawnMemberArgs, "initialMessage">,
  ): Promise<SpawnResult> {
    this.assertOpen();
    const state = this.deps.boardState(board);
    // On cold recovery the previous redactor may be the identity. Budget the
    // pinned submission with the same registry the reviewer will actually use.
    const registry = this.deps.loadRegistry(state, args.toolWorkspaceRoot);
    const initialMessage = buildReviewPrompt(task, text => state.redact(previousRedact(text)));
    const request = validateSpawnArgs({ ...args, initialMessage });
    return this.spawnWithRegistry(board, state, { ...request, renderedReview: true }, registry);
  }

  private async spawnWithRegistry(
    board: TaskBoard, state: BoardState, request: NormalizedSpawnArgs, registry: ModelRegistry, signal?: AbortSignal,
  ): Promise<SpawnResult> {
    const memberId = MEMBER_ID_PREFIX + request.name;
    const redact = state.redact;
    // The member id names a state file and appears in every response: a name that the
    // redactor would rewrite carries credential-like text and must never be accepted.
    // This check runs before the duplicate check so no error can echo such a name.
    if (redact(request.name) !== request.name || redact(memberId) !== memberId) {
      throw runtimeError(
        "TEAM_INVALID_ARGUMENT",
        "name must not contain credential-like text; choose a plain teammate name",
        { field: "name", reason: "redacted-name" },
      );
    }
    if (state.members.has(memberId)) {
      throw runtimeError(
        "TEAM_EXTERNAL_MEMBER_EXISTS",
        "external teammate " + redact(memberId) + " is already running in this board",
        { member_id: redact(memberId), reason: "live-member" },
      );
    }
    const config = registry.getModel(request.modelAlias);
    if ([config.alias, config.modelId, config.baseUrl].some((value) => redact(value) !== value)) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "The model alias, ID or endpoint contains credential-like text.");
    }
    const modelCredential = registry.getApiKey(request.modelAlias);
    const external = createExternalModel(config, modelCredential);
    const allowedTools = intersectAllowedTools(config.allowedTools, request.allowedTools);
    const tools = request.reviewTaskId === undefined
      ? allowedTools
      : allowedTools.filter((tool) => REVIEWER_WORKSPACE_TOOLS.has(tool));
    const record = this.createRecord(state, board, request, memberId, config, redact, tools, external.streamFn, registry);
    checkPromptSize(record, record.initialMessage);
    const setup = this.startMemberSetup(state, record, external, signal);
    try {
      await setup;
    } finally {
      this.finishMemberSetup(record, setup);
    }
    return {
      member_id: record.memberId,
      status: "running",
      model_alias: record.modelAlias,
      protocol: record.protocol,
      workspace_path: publicWorkspacePath(record.workspacePath, record.redact),
    };
  }

  startMemberSetup(
    state: BoardState,
    record: MemberRecord,
    external: { model: Model<Api>; streamFn: StreamFn },
    signal: AbortSignal | undefined,
    options?: MemberSetupOptions,
  ): Promise<void> {
    state.members.set(record.memberId, record);
    state.purged.delete(record.memberId);
    const setup = this.setupMember(state, record, external, signal, options);
    record.setupPromise = setup;
    this.pendingSetups.add(setup);
    return setup;
  }

  finishMemberSetup(record: MemberRecord, setup: Promise<void>): void {
    this.pendingSetups.delete(setup);
    record.setupPromise = null;
  }

  /**
   * Switches the model of one live member IN PLACE (request-level routing).
   *
   * The transcript, the workspace, the tool set and the run record stay untouched:
   * only the model descriptor, the protocol, the config entry and the
   * credential-bound provider stream are replaced, so the next request — and every
   * request after it — goes to the newly selected model. A member that is still
   * streaming is refused, because its current request already runs on the old
   * model. The target is validated before anything is mutated.
   */
  async switchModel(board: TaskBoard, memberId: string, newModelAlias: string, options?: SwitchModelOptions): Promise<SwitchModelResult> {
    this.assertOpen();
    const effort = options?.reasoningEffort;
    if (effort !== undefined && !TURN_REASONING_EFFORTS.includes(effort)) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "reasoning_effort must be off, low, medium, high, xhigh or max.", {
        field: "reasoning_effort",
      });
    }
    const state = this.deps.boardState(board);
    if (typeof newModelAlias !== "string" || newModelAlias.trim().length === 0) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "model_alias must be a non-empty string", {
        field: "model_alias",
      });
    }
    if (newModelAlias.length > MAX_MODEL_ALIAS_LENGTH) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "model_alias is too long", { field: "model_alias" });
    }
    const id = normalizeMemberId(memberId);
    const record = state.members.get(id);
    if (record === undefined) throw memberNotFound();
    if (record.killed) throw memberKilled(id, record.redact);
    const token = this.beginControl(record);
    try {
      return await this.switchModelUnlocked(state, record, newModelAlias.trim(), token, effort);
    } finally {
      this.endControl(record, token);
    }
  }

  private async switchModelUnlocked(
    state: BoardState,
    record: MemberRecord,
    newModelAlias: string,
    token: { readonly token: number },
    effort?: TurnReasoningEffort,
  ): Promise<SwitchModelResult> {
    const id = record.memberId;
    const setup = record.setupPromise;
    if (setup !== null) {
      try {
        await setup;
      } catch {
        // spawn() already reported the setup failure; nothing is live to switch.
      }
    }
    this.assertControl(record, token);
    const agent = record.agent;
    if (agent === null) throw memberKilled(id, record.redact);
    if (agent.state.isStreaming || record.overflowRecovery !== undefined) {
      throw runtimeError(
        "TEAM_CONFLICT",
        "external teammate " + record.redact(id) + " is still running; let the current turn settle before switching its model",
        { member_id: record.redact(id), reason: "already-running" },
      );
    }
    // Nothing below may mutate the record: validate the target model first.
    const registry = this.deps.loadRegistry(state, record.toolWorkspaceRoot);
    const redact = state.redact;
    const config = registry.getModel(newModelAlias);
    if ([config.alias, config.modelId, config.baseUrl].some((value) => redact(value) !== value)) {
      throw runtimeError("TEAM_INVALID_ARGUMENT", "The model alias, ID or endpoint contains credential-like text.");
    }
    const modelCredential = registry.getApiKey(config.alias);
    const external = createExternalModel(config, modelCredential);
    const allowedTools = intersectAllowedTools(config.allowedTools, record.allowedTools);
    const adapter = getCliAdapter(config.protocol);
    if (adapter) cliReadOnly(adapter, record, allowedTools);
    // The per-model runtime policy and turn budget belong to the model, not to the
    // member: re-resolve them for the target so a switch never keeps the old model's
    // defaults (and an explicit spawn maxTurns still wins).
    const policy = resolveRuntimePolicy({
      workspaceRoot: record.toolWorkspaceRoot ?? state.workspaceRoot,
      ...(this.deps.home === undefined ? {} : { home: this.deps.home }),
      modelAlias: config.alias,
      provider: config.protocol,
    });
    const resolvedMaxTurns = record.requestedMaxTurns
      ?? (config.maxTurnsExplicit
        ? config.maxTurns
        : (record.readOnly ? policy.readOnlyMaxTurns : policy.defaultMaxTurns));
    const previousModelAlias = record.modelAlias;
    const previousEffort = record.turnEffort;
    const previousProtocol = record.protocol;
    record.modelAlias = config.alias;
    record.modelId = config.modelId;
    record.protocol = config.protocol;
    record.config = config;
    record.policy = policy;
    this.deps.metering.switchModelBudget(record, resolvedMaxTurns);
    record.defaultEffort = config.reasoningEffort ?? "off";
    if (effort !== undefined) {
      record.initialEffort = effort;
      record.switchedEffort = effort;
    } else if (config.alias !== previousModelAlias) {
      record.initialEffort = undefined;
      record.switchedEffort = undefined;
    }
    record.turnEffort = record.switchedEffort ?? record.initialEffort ?? record.defaultEffort;
    agent.state.thinkingLevel = record.turnEffort;
    const effortChange = effort === undefined ? {} : {
      previous_reasoning_effort: previousEffort, reasoning_effort: record.turnEffort,
    };
    record.allowedTools = allowedTools;
    record.addRedactor(redact, registry, state.redactionRules);
    // A per-member or runtime test seam keeps its fake stream; only the descriptor changes.
    agent.state.model = external.model;
    agent.state.tools = this.bindModel(record, external, previousProtocol);
    const [first, ...history] = agent.state.messages;
    if (first?.role === "system") {
      agent.state.messages = [
        {
          ...first,
          content: buildSystemPrompt(this.deps.policyText, record, agent.state.tools),
          toolsAdded: agent.state.tools.map(toToolDeclaration),
        },
        ...history,
      ];
    }
    record.updatedAt = Date.now();
    const line: Record<string, unknown> = {
      ts: nowIso(),
      member_id: record.memberId,
      event: "model_switched",
      previous_model_alias: previousModelAlias,
      model_alias: record.modelAlias,
      protocol: record.protocol,
      max_turns: resolvedMaxTurns,
      default_effort: record.defaultEffort,
      ...effortChange,
    };
    if (record.redact(record.modelId) === record.modelId) {
      line.model_id = boundedText(record.modelId, MAX_JSONL_FIELD_LENGTH);
    }
    record.runFile?.append(line);
    await this.deps.recovery.persistExecution(record);
    // markDirty + flushActivity republishes the activity member's model_alias/protocol.
    this.deps.markDirty(state);
    await this.deps.flushActivity(state);
    return {
      member_id: record.memberId,
      previous_model_alias: previousModelAlias,
      model_alias: record.modelAlias,
      protocol: record.protocol,
      status: statusOf(record),
      max_turns: resolvedMaxTurns,
      default_effort: record.defaultEffort,
      ...effortChange,
    };
  }

  createRecord(
    state: BoardState,
    board: TaskBoard,
    request: NormalizedSpawnArgs,
    memberId: string,
    config: ExternalModelConfig,
    redact: Redactor,
    allowedTools: readonly WorkspaceToolName[],
    streamFn: StreamFn,
    registry: ModelRegistry,
  ): MemberRecord {
    const adapter = getCliAdapter(config.protocol);
    if (adapter) cliReadOnly(adapter, request, allowedTools);
    const redactors = [redact];
    const credentialChecks = [registry.containsConfiguredCredential];
    const ruleFingerprints = new Set(state.redactionRules === undefined ? [] : [state.redactionRules]);
    const memberRedact: Redactor = text => redactors.reduce((value, apply) => apply(value), text);
    const policy = resolveRuntimePolicy({
      workspaceRoot: request.toolWorkspaceRoot ?? state.workspaceRoot,
      ...(this.deps.home === undefined ? {} : { home: this.deps.home }),
      modelAlias: config.alias,
      provider: config.protocol,
    });
    const resolvedMaxTurns = request.maxTurns
      ?? (config.maxTurnsExplicit
        ? config.maxTurns
        : (request.readOnly ? policy.readOnlyMaxTurns : policy.defaultMaxTurns));
    // P1-4 (R17): always prioritize the current task instructions, acceptance
    // criteria and steering hints over prior fork context; allocate only the
    // remaining budget within MAX_INITIAL_MESSAGE_LENGTH to the fork handoff.
    const currentTaskText = request.renderedReview ? request.initialMessage
      : boundedText(redact(request.initialMessage), MAX_INITIAL_MESSAGE_LENGTH);
    let initialMessageText = currentTaskText;
    if (request.contextMode === "fork") {
      const separator = "\n\n---\n";
      const remainingBudget = MAX_INITIAL_MESSAGE_LENGTH - currentTaskText.length - separator.length;
      const handoff = buildForkHandoff(state.members, request.forkFromMemberId, redact, remainingBudget);
      if (handoff) {
        initialMessageText = `${currentTaskText}${separator}${handoff}`;
      }
    }
    return {
      state,
      board,
      name: request.name,
      memberId,
      modelAlias: config.alias,
      protocol: config.protocol,
      modelId: config.modelId,
      config,
      streamFn,
      rolePrompt: boundedText(redact(request.rolePrompt), MAX_ROLE_PROMPT_LENGTH),
      initialMessage: request.renderedReview ? currentTaskText
        : boundedText(redact(initialMessageText), MAX_INITIAL_MESSAGE_LENGTH),
      ...(request.renderedReview ? { renderedReview: true as const } : {}),
      allowedTools,
      workspaceMode: request.workspaceMode,
      redact: memberRedact,
      addRedactor(next, source, fingerprint) {
        // Registry reloads create new closures, even when the rules did not change.
        if (fingerprint !== undefined) {
          if (ruleFingerprints.has(fingerprint)) return;
          ruleFingerprints.add(fingerprint);
        }
        if (!redactors.includes(next)) redactors.push(next);
        if (!credentialChecks.includes(source.containsConfiguredCredential)) credentialChecks.push(source.containsConfiguredCredential);
      },
      containsConfiguredCredential: text => credentialChecks.some(check => check(text)),
      transcript: new MemberTranscript(state.workspaceRoot, state.boardId, memberId, memberRedact, state.stateDir),
      transcriptBase: 0,
      maxTurns: resolvedMaxTurns,
      promptTurnLimit: resolvedMaxTurns,
      policy,
      autoContinueCount: 0,
      compactionCount: 0,
      lastCompactionSummary: null,
      overflowRetried: false,
      compactionFailed: false,
      modifiedFiles: new Set<string>(),
      ...(request.maxTotalTokens === undefined ? {} : { maxTotalTokens: request.maxTotalTokens }),
      ...(request.maxCostUsd === undefined ? {} : { maxCostUsd: request.maxCostUsd }),
      ...(request.maxTotalTokens === undefined ? {} : { configuredMaxTotalTokens: request.maxTotalTokens }),
      ...(request.maxCostUsd === undefined ? {} : { configuredMaxCostUsd: request.maxCostUsd }),
      ...(request.maxTurns === undefined ? {} : { requestedMaxTurns: request.maxTurns }),
      readOnly: request.readOnly,
      autoClaim: request.autoClaim,
      contextMode: request.contextMode,
      ...(request.reviewTaskId === undefined ? {} : { reviewTaskId: request.reviewTaskId }),
      ...(request.reviewWorkerId === undefined ? {} : { reviewWorkerId: request.reviewWorkerId }),
      ...(request.reviewTaskRevision === undefined ? {} : { reviewTaskRevision: request.reviewTaskRevision }),
      ...(request.toolWorkspaceRoot === undefined ? {} : { toolWorkspaceRoot: request.toolWorkspaceRoot }),
      defaultEffort: config.reasoningEffort ?? "off",
      initialEffort: request.reasoningEffort,
      turnEffort: request.reasoningEffort ?? config.reasoningEffort ?? "off",
      relayCount: 0,
      createdAt: Date.now(),
      workspacePath: state.workspaceRoot,
      workspaceLease: null,
      agent: null,
      unsubscribe: null,
      runFile: null,
      setupPromise: null,
      runPromise: null,
      killPromise: null,
      killResult: null,
      killed: false,
      status: "running",
      turnCount: 0,
      turnsThisPrompt: 0,
      turnLimitNoted: false,
      budgetReached: false,
      blockReason: null,
      usage: emptyUsageTotals(),
      promptUsage: emptyUsageTotals(),
      costUnmeasurable: false,
      usageByModel: new Map<string, ModelUsageBucket>(),
      lastSummary: null,
      lastError: null,
      pendingSummary: "",
      updatedAt: Date.now(),
      activityState: "idle",
      activityStateAt: new Date().toISOString(),
      activityLogs: [],
      ...(request.streamFn === undefined ? {} : { injectedStreamFn: request.streamFn }),
    };
  }

  private async prepareMemberWorkspace(
    state: BoardState,
    record: MemberRecord,
    abortSignal: AbortSignal,
    adopted: WorkspaceLease | null = null,
  ): Promise<WorkspaceLease> {
    if (adopted !== null && adopted.mode === record.workspaceMode
      && (record.workspaceMode !== "worktree" || !samePath(adopted.path, state.workspaceRoot))) {
      // The pending handover reservation now belongs to this record; disposing the
      // record releases exactly this reference.
      adopted.references += 1;
      return adopted;
    }
    if (record.reviewWorkerId !== undefined) {
      // The model and policy have already been resolved from the original project,
      // never from files in a worker-controlled checkout. Share only its tool root.
      const worker = state.members.get(record.reviewWorkerId);
      if (worker && !worker.killed && worker.workspaceLease) {
        worker.workspaceLease.references += 1;
        return worker.workspaceLease;
      }
      // Startup review recovery has no author handle left (the author died with the
      // old process). A recovered reviewer prepares its own read-only workspace of
      // the project instead of borrowing a lease that no longer exists.
      if (!record.reviewWorkerId.startsWith(ORPHAN_REVIEW_WORKER_PREFIX)) {
        throw runtimeError("TEAM_EXTERNAL_WORKSPACE_UNAVAILABLE", "The reviewed workspace is no longer available.");
      }
    }
    try {
      const prepared = await prepareWorkspace({
        workspaceRoot: record.toolWorkspaceRoot ?? state.workspaceRoot,
        mode: record.workspaceMode,
        memberId: record.name,
        redact: record.redact,
        signal: abortSignal,
        env: this.deps.env,
      });
      return { ...prepared, mode: record.workspaceMode, references: 1 };
    } catch (error) {
      throw this.mapWorkspaceFailure(error, record);
    }
  }

  private bindModel(record: MemberRecord, external: { model: Model<Api>; streamFn: StreamFn }, previousProtocol = record.protocol) {
    const adapter = getCliAdapter(record.protocol);
    if (!adapter || previousProtocol !== record.protocol) delete record.cliSessionId;
    if (!adapter) {
      record.streamFn = external.streamFn;
      return this.deps.tools.buildTools(record.state, record);
    }
    const effectiveReadOnly = cliReadOnly(adapter, record, record.allowedTools);
    record.streamFn = adapter.createStreamFn(external.model, {
      cwd: record.workspacePath, env: this.deps.env, name: record.name, rolePrompt: record.rolePrompt,
      readOnly: effectiveReadOnly, allowedTools: record.allowedTools,
      reviewer: record.reviewTaskId !== undefined, sessionId: record.cliSessionId,
      reasoningEffort: record.turnEffort, redact: record.redact,
      onSessionId: id => { record.cliSessionId = id; },
      onActivity: (state, tool) => this.deps.noteActivity(record, state, tool),
      onModifiedFile: file => record.modifiedFiles.add(file),
      onPublishedReply: reply => record.transcript.markPublished(reply),
      onTranscriptMessage: (message, progress) => {
        record.transcriptDiverged = true;
        record.transcript.appendStep(message, progress);
        record.updatedAt = Date.now();
        this.deps.batchActivity(record.state);
      },
    });
    return [];
  }

  private async setupMember(
    state: BoardState,
    record: MemberRecord,
    external: { model: Model<Api>; streamFn: StreamFn },
    signal: AbortSignal | undefined,
    options: MemberSetupOptions = {},
  ): Promise<void> {
    const abortSignal = combineSignals(this.lifetime.signal, signal);
    try {
      if (abortSignal.aborted) throw runtimeError("TEAM_INVALID_ARGUMENT", "External teammate startup was cancelled.");
      await assertStateDirectories(state, record.redact);
      record.transcriptBase = await record.transcript.nextIndex();
      const runFile = await RunFile.open(
        state.externalDir,
        record.memberId,
        record.redact,
        options.allowExistingRunFile === true,
      );
      record.runFile = runFile;
      if (record.killed) throw memberKilled(record.memberId, record.redact);
      const adopted = this.deps.handover.takeHandoverLease(record.state, record.memberId);
      const prepared = await this.prepareMemberWorkspace(state, record, abortSignal, adopted);
      record.workspaceLease = prepared;
      record.workspacePath = prepared.path;
      if (record.killed) throw memberKilled(record.memberId, record.redact);
      const tools = this.bindModel(record, external);
      const agent = new Agent({
        initialState: {
          systemPrompt: buildSystemPrompt(this.deps.policyText, record, tools),
          model: external.model,
          tools,
          thinkingLevel: record.turnEffort,
          ...(options.resumeMessages === undefined ? {} : { messages: [...options.resumeMessages] }),
        },
        prepareRequest: () => ({ thinkingLevel: record.turnEffort }),
        transformContext: (messages: AgentMessage[], hookSignal?: AbortSignal) =>
          this.deps.metering.transformContext(record, messages, hookSignal),
        streamFn: this.deps.metering.wrapStreamFn(record, true),
        toolExecution: "sequential",
        finishTurn: (turn: AgentTurnContext) => this.deps.metering.finishTurn(record, turn),
        beforeToolCall: (context, hookSignal) =>
          this.deps.tools.beforeToolCall(record, context, hookSignal),
        afterToolCall: (context, hookSignal) =>
          this.deps.tools.afterToolCall(record, context, hookSignal),
      });
      record.agent = agent;
      record.unsubscribe = agent.subscribe((event) => {
        this.deps.runs.handleAgentEvent(record, event);
      });
      runFile.append({
        ts: nowIso(),
        member_id: record.memberId,
        event: "spawned",
        model_alias: record.modelAlias,
        protocol: record.protocol,
        workspace_mode: record.workspaceMode,
        workspace_path: publicWorkspacePath(record.workspacePath, record.redact),
        allowed_tools: record.allowedTools.slice(),
      });
      record.updatedAt = Date.now();
      this.deps.markDirty(state);
      await this.deps.flushActivity(state);
      if (record.killed) throw memberKilled(record.memberId, record.redact);
      if (abortSignal.aborted) throw runtimeError("TEAM_INVALID_ARGUMENT", "External teammate startup was cancelled.");
      // Evidence before execution: the snapshot must be durable before the run
      // starts, otherwise a second runtime may see an unclaimed running task.
      await this.deps.recovery.persistExecutionBeforeRun(record);
      if (options.resumeMessages === undefined) {
        this.deps.runs.startRun(record, record.initialMessage, record.initialEffort);
      } else {
        // Restore guarded task rights before the first tool call, never after it.
        const resumed = await this.deps.runs.resumeMemberTasks(record, ["interrupted"], [MEMBER_KILLED_REASON, "runtime_disconnected"]);
        options.resumedTasks?.push(...resumed);
        this.deps.runs.startContinuation(record);
      }
    } catch (error) {
      state.members.delete(record.memberId);
      state.purged.set(record.memberId, record.createdAt);
      record.status = record.killed ? "killed" : "failed";
      record.lastError = boundedText(record.redact(errorMessageOf(error)), MAX_ERROR_LENGTH);
      this.deps.notifyWaiters(state);
      await this.disposeMember(record);
      const runFile = record.runFile;
      record.runFile = null;
      if (runFile !== null) {
        if (options.allowExistingRunFile === true) {
          await runFile.close();
        } else {
          await runFile.discard();
        }
      }
      this.deps.markDirty(state);
      await this.deps.flushActivity(state);
      throw toError(error, record.redact);
    }
  }

  private mapWorkspaceFailure(error: unknown, record: MemberRecord): Error {
    if (!(error instanceof TeamError)) return sanitizeUnexpected(error, record.redact);
    const rawReason = error.details.reason;
    const reason = typeof rawReason === "string" ? rawReason : "workspace-unavailable";
    if (reason === "aborted") {
      if (this.closed) {
        return runtimeError(
          "TEAM_EXTERNAL_RUNTIME_CLOSED",
          "the external teammate runtime closed before " + record.memberId + " was ready",
          { member_id: record.memberId, reason: "closed" },
        );
      }
      return runtimeError(
        "TEAM_INVALID_ARGUMENT",
        "workspace preparation for " + record.memberId + " was cancelled",
        { member_id: record.memberId, reason: "aborted" },
      );
    }
    if (error.code === "TEAM_UNAUTHORIZED") return error;
    return runtimeError(
      "TEAM_EXTERNAL_WORKSPACE_UNAVAILABLE",
      "could not prepare the workspace for " + record.memberId + " (" + reason + "): " + record.redact(error.message),
      {
        member_id: record.memberId,
        workspace_mode: record.workspaceMode,
        reason,
      },
    );
  }

  /** Aborts a member, settles its pending work and disposes its workspace. */
  async kill(board: TaskBoard, memberId: string): Promise<KillResult> {
    this.assertOpen();
    const state = this.deps.boardState(board);
    const id = normalizeMemberId(memberId);
    const record = state.members.get(id);
    if (record === undefined) throw memberNotFound();
    return this.terminateMember(record);
  }

  async terminateMember(record: MemberRecord): Promise<KillResult> {
    const existing = record.killPromise;
    if (existing !== null) return existing;
    // A queued control command must not survive the kill and grant a budget after it.
    this.controls.delete(record);
    // Capture the state before the kill flag rewrites it. A member that already
    // finished cleanly and is only being reaped by Lead must not turn into an error.
    const prevStatus = statusOf(record);
    const finishedCleanly = prevStatus === "idle" && record.lastError === null;
    record.killed = true;
    record.status = "killed";
    this.deps.metering.cancelOverflowRecovery(record);
    this.deps.notifyWaiters(record.state);
    this.deps.noteActivity(record, finishedCleanly ? "completed" : "error");
    this.terminatingMembers.add(record);
    const promise = this.performTermination(record);
    record.killPromise = promise;
    promise.then(
      () => this.terminatingMembers.delete(record),
      () => this.terminatingMembers.delete(record),
    );
    return promise;
  }

  private async performTermination(record: MemberRecord): Promise<KillResult> {
    const agent = record.agent;
    if (agent !== null) {
      try {
        agent.abort();
      } catch {
        // An already idle member has nothing to abort.
      }
    }
    const setup = record.setupPromise;
    if (setup !== null) {
      try {
        await setup;
      } catch {
        // spawn() reports the setup failure; nothing is left to terminate.
      }
    }
    const idleConfirmed = agent === null || await waitBounded(agent.waitForIdle(), IDLE_TIMEOUT_MS);
    const unsubscribe = record.unsubscribe;
    record.unsubscribe = null;
    if (unsubscribe !== null) {
      try {
        unsubscribe();
      } catch {
        // Unsubscribing twice is harmless.
      }
    }
    record.agent = null;
    record.runPromise = null;
    // Kill owns a single member_killed transition and the existing one-shot recovery report.
    const discarded = agent ? this.deps.delivery.detachFollowUps(record, agent, "long-rework") : [];
    await record.reworkSettlement;
    await this.deps.runs.pendingTaskBlocks(record);
    // Settle before publishing the tombstone. Normal retirement already owns
    // the verdict, so the identity guard prevents recursive settlement.
    if (record.reviewTaskId !== undefined) await this.deps.review.finalizeAutomatedReview(record);
    // Killing a member stops its sibling tasks too: they would otherwise stay
    // in_progress forever because no process will ever resume them.
    const interruptedTasks = await this.interruptOwnedTasks(record, MEMBER_KILLED_REASON);
    // The kill settled these tasks itself; the next recovery pass reports them
    // once so callers still receive the ids they would have recovered.
    this.deps.recovery.recordInterruptedByKill(record.state, interruptedTasks);
    for (const origin of discarded) {
      await this.deps.queueWake({ state: record.state, memberId: record.memberId, redact: record.redact }, "error",
        `Pending review rework for ${origin.taskId}@${origin.revision} was discarded when ${record.memberId} was killed. Lead must check the board.`);
    }
    // Do not remove a worktree that an unresponsive provider or tool may still use.
    const cleanup = idleConfirmed ? await this.disposeMember(record) : {
      removed: false,
      warning: "The teammate did not confirm it was idle after abort; workspace cleanup was skipped.",
    };
    const line: Record<string, unknown> = {
      ts: nowIso(),
      member_id: record.memberId,
      event: "killed",
      turn_count: record.turnCount,
      workspace_removed: cleanup.removed,
    };
    if (interruptedTasks.length > 0) line.interrupted_tasks = interruptedTasks.slice();
    if (cleanup.warning !== undefined) line.warning = boundedText(record.redact(cleanup.warning), MAX_JSONL_FIELD_LENGTH);
    record.runFile?.append(line);
    const runFile = record.runFile;
    record.runFile = null;
    if (runFile !== null) await runFile.close();
    await record.transcript.flush().catch(() => undefined);
    record.updatedAt = Date.now();
    this.deps.markDirty(record.state);
    await this.deps.flushActivity(record.state);
    const result: KillResult = {
      member_id: record.memberId,
      status: "killed",
      turn_count: record.turnCount,
      workspace_path: publicWorkspacePath(record.workspacePath, record.redact),
      workspace_removed: cleanup.removed,
    };
    if (cleanup.warning !== undefined) result.warning = boundedText(record.redact(cleanup.warning), MAX_ERROR_LENGTH);
    record.killResult = result;
    this.deps.delivery.clearMemberQueue(record);
    await this.deps.recovery.persistExecution(record, "terminated").catch(() => undefined);
    return result;
  }

  private async disposeMember(record: MemberRecord): Promise<PreparedWorkspaceCleanup> {
    const lease = record.workspaceLease;
    record.workspaceLease = null;
    if (lease === null) return { removed: false };
    if (--lease.references > 0) {
      return record.workspaceMode === "worktree"
        ? { removed: false, warning: "Workspace cleanup deferred until the last reviewer releases it." }
        : { removed: false };
    }
    try {
      return await lease.cleanup();
    } catch (error) {
      return { removed: false, warning: "workspace cleanup failed: " + errorMessageOf(error) };
    }
  }

  /** Marks every in-progress task still owned by one member as interrupted. */
  private async interruptOwnedTasks(record: MemberRecord, reason: string): Promise<string[]> {
    const interrupted: string[] = [];
    let refs: Array<{ readonly id: string; readonly owner: string | null; readonly revision: number }>;
    try {
      refs = await collectTaskRefs(record.board, { status: "in_progress", owner: record.memberId });
    } catch {
      return interrupted;
    }
    for (const ref of refs) {
      try {
        // CAS against the revision seen in the scan, not a fresh owner-only read: a
        // task that changed afterwards is left for the owner/recovery to settle.
        const marked = await record.board.markTaskInterrupted({
          taskId: ref.id,
          reason,
          expectedOwner: record.memberId,
          expectedRevision: ref.revision,
        });
        if (marked !== null) interrupted.push(ref.id);
      } catch {
        // One unreachable task must not hide the rest.
      }
    }
    return interrupted;
  }

  beginControl(record: MemberRecord): { readonly token: number } {
    if (this.controls.has(record)) {
      throw runtimeError(
        "TEAM_CONFLICT",
        "external teammate " + record.redact(record.memberId)
          + " already has a control command in flight; wait for it to settle",
        { member_id: record.redact(record.memberId), reason: "control-in-flight" },
      );
    }
    this.controlCounter += 1;
    const token = { token: this.controlCounter };
    this.controls.set(record, token);
    return token;
  }

  endControl(record: MemberRecord, token: { readonly token: number }): void {
    if (this.controls.get(record) === token) this.controls.delete(record);
  }

  assertControl(record: MemberRecord, token: { readonly token: number }): void {
    if (record.killed) throw memberKilled(record.memberId, record.redact);
    if (this.controls.get(record) !== token) {
      throw runtimeError(
        "TEAM_CONFLICT",
        "the control command for " + record.redact(record.memberId) + " was superseded by a newer command",
        { member_id: record.redact(record.memberId), reason: "control-superseded" },
      );
    }
  }

  /** Aborts every member, disposes every workspace and releases every handle. */
  async close(): Promise<void> {
    if (this.closing !== null) return this.closing;
    this.closed = true;
    this.deps.recovery.stopHeartbeat();
    this.lifetime.abort();
    this.closing = this.performClose();
    return this.closing;
  }

  private async performClose(): Promise<void> {
    const terminations: Promise<unknown>[] = [];
    for (const state of this.deps.boards.values()) {
      for (const record of state.members.values()) {
        if (record.killPromise !== null) {
          terminations.push(record.killPromise.catch(() => undefined));
          continue;
        }
        if (record.killed) continue;
        terminations.push(this.terminateMember(record).catch(() => undefined));
      }
    }
    await Promise.allSettled(terminations);
    const pending = [...this.pendingSetups];
    if (pending.length > 0) await Promise.allSettled(pending);
    await this.deps.recovery.drainHeartbeats();
    for (const state of this.deps.boards.values()) {
      try {
        await Promise.all([state.activityChain, state.wakeChain]);
      } catch {
        // Activity and notifications are advisory; shutdown never fails on them.
      }
    }
    await this.deps.handover.releasePendingHandovers();
  }

  assertOpen(): void {
    if (this.closed) {
      throw runtimeError("TEAM_EXTERNAL_RUNTIME_CLOSED", "the external teammate runtime is closed", {
        reason: "closed",
      });
    }
  }
}
