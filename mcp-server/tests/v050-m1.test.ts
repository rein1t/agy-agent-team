/**
 * Antigravity Agent Team v0.5.0 — M1 Acceptance Tests.
 *
 * Covers:
 * 1. Unified runtimePolicy Zod Schema + 3-layer override (incl. modelPolicies) + patch-only persistence + reset
 * 2. Default 60 / 30 turn budgets & Leader auto-continue guardrails (2x / 120 turns / strict / disabled / user override)
 * 3. Inter-turn automatic context compaction (threshold formula, toolCall/toolResult preservation, append-only CompactionEntry, fail-closed compaction_failed)
 * 4. Sidecar <-> MCP local loopback control channel (Bearer auth, Origin rejection, forwarding, offline degradation, runtime service integration)
 * 5. One-click Environment Doctor (4 checks <1s + safe one-click fixes)
 * 6. Ephemeral probe mode isolation (toolWorkspaceRoot reads real workspace without creating .agent-team/)
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";

import { bindNativeMember } from "../src/activity.js";
import { setApprovalMode } from "../src/approval.js";
import { applyDoctorFix, runTeamDoctor } from "../src/doctor.js";
import {
  computeCompactionThreshold,
  isContextOverflowError,
  selectCompactionSplit,
} from "../src/external/compaction.js";
import * as executionRegistry from "../src/external/execution-registry.js";
import { ExternalRuntime } from "../src/external/runtime.js";
import {
  discoverRuntimeControl,
  forwardRuntimeControlTool,
  probeRuntimeControl,
  startRuntimeControlServer,
} from "../src/runtime-control.js";
import {
  loadRuntimePolicySettings,
  resolveRuntimePolicy,
  RUNTIME_POLICY_DEFAULTS,
  saveRuntimePolicyPatch,
} from "../src/runtime-policy.js";
import { TaskBoard } from "../src/task-board.js";
import { registerMemberTools } from "../src/tools/member-tools.js";
import type { ToolContext } from "../src/tools/context.js";
import { registerUiControls } from "../src/tools/ui-controls.js";
import { TeamError } from "../src/types.js";
import { PLUGIN_VERSION } from "../src/ui/contract.js";

const tempDirs: string[] = [];

function makeTempDir(prefix = "v050-m1-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

/** Scratch directories the ephemeral spawn path creates under the OS temp root. */
function ephemeralScratchDirs(): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith("agent-team-ephemeral-")).sort();
}

/** Only the parts of ToolContext the ephemeral spawn path reads before it is refused. */
function ephemeralToolContext(ws: string, board: TaskBoard, runtime: ExternalRuntime): ToolContext {
  return {
    resolveWorkspace: async () => ws,
    boardFor: async () => board,
    externalRuntime: async () => runtime,
    assertActive: () => undefined,
    maxTasks: 256,
  } as unknown as ToolContext;
}

function writeModelsJson(
  home: string,
  models: Record<string, Record<string, unknown>>,
): void {
  const dir = join(home, ".gemini", "config", "agent-team");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "models.json"), JSON.stringify({ models }, null, 2), "utf8");
}

function makeAssistantText(model: Model<Api>, text: string, inputTokens = 100): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: inputTokens,
      output: 40,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: inputTokens + 40,
      cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
    },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

function makeAssistantToolCall(
  model: Model<Api>,
  id: string,
  name: string,
  args: Record<string, unknown>,
  inputTokens = 100,
): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "toolCall", id, name, arguments: args as never }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: inputTokens,
      output: 30,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: inputTokens + 30,
      cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
    },
    stopReason: "toolUse",
    timestamp: Date.now(),
  };
}

function streamOne(msg: AssistantMessage): ReturnType<StreamFn> {
  const s = createAssistantMessageEventStream();
  queueMicrotask(() => {
    s.push({ type: "done", reason: msg.stopReason === "toolUse" ? "toolUse" : "stop", message: msg });
    s.end(msg);
  });
  return s;
}

function streamError(model: Model<Api>, errorMessage: string, billedInput = 0): ReturnType<StreamFn> {
  const s = createAssistantMessageEventStream();
  const msg: AssistantMessage = {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: billedInput,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: billedInput,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
  };
  queueMicrotask(() => {
    s.push({ type: "error", reason: "error", error: msg });
    s.end(msg);
  });
  return s;
}

describe("v0.5.0 M1 — unified runtimePolicy", () => {
  it("resolves 3-layer precedence including provider and alias modelPolicies, and persists patch-only", async () => {
    const home = makeTempDir("v050-home-");
    const ws = makeTempDir("v050-ws-");

    // Defaults
    expect(resolveRuntimePolicy({ workspaceRoot: ws, home })).toEqual(RUNTIME_POLICY_DEFAULTS);

    // Save global patch (including default values that must be stripped)
    await saveRuntimePolicyPatch({
      scope: "global",
      home,
      patch: {
        defaultMaxTurns: 80,
        readOnlyMaxTurns: RUNTIME_POLICY_DEFAULTS.readOnlyMaxTurns, // equals default -> stripped
      },
      modelPolicies: {
        "openai-completions": { continueTurnIncrement: 25 },
        "fast-coder": { defaultMaxTurns: 90 },
      },
    });

    const globalRaw = JSON.parse(
      readFileSync(join(home, ".gemini", "config", "agent-team", "runtime-policy.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(globalRaw.defaultMaxTurns).toBe(80);
    expect("readOnlyMaxTurns" in globalRaw).toBe(false);

    // Workspace overrides global
    await saveRuntimePolicyPatch({
      scope: "workspace",
      workspaceRoot: ws,
      home,
      patch: { verifyMaxConsecutiveFailures: 5 },
      modelPolicies: {
        "fast-coder": { compactionThresholdRatio: 0.75 },
      },
    });

    const effective = resolveRuntimePolicy({
      workspaceRoot: ws,
      home,
      provider: "openai-completions",
      modelAlias: "fast-coder",
      overrides: { p2pMaxMessagesPerTask: 8 },
    });
    expect(effective.defaultMaxTurns).toBe(90); // global modelPolicies[alias]
    expect(effective.continueTurnIncrement).toBe(25); // global modelPolicies[provider]
    expect(effective.verifyMaxConsecutiveFailures).toBe(5); // workspace base
    expect(effective.compactionThresholdRatio).toBe(0.75); // workspace modelPolicies[alias]
    expect(effective.p2pMaxMessagesPerTask).toBe(8); // per-call override

    // Reset clears patch back to defaults
    const resetRes = await saveRuntimePolicyPatch({ scope: "workspace", workspaceRoot: ws, home, reset: true });
    expect(resetRes.workspacePatch).toEqual({});
    expect(loadRuntimePolicySettings("workspace", ws, home).effective.verifyMaxConsecutiveFailures).toBe(3);

    // Validation rejects out-of-range maxReviewRounds (> 3)
    await expect(
      saveRuntimePolicyPatch({
        scope: "global",
        home,
        patch: { maxReviewRounds: 4 },
      }),
    ).rejects.toThrow(TeamError);
  });
});

describe("v0.5.0 M1 — 60/30 turn defaults & Leader auto-continue guardrails", () => {
  it("applies 60 coding / 30 read-only defaults and enforces Leader auto-continue guardrails while allowing manual user continue", async () => {
    const home = makeTempDir("v050-guard-home-");
    const ws = makeTempDir("v050-guard-ws-");
    writeFileSync(join(ws, "hello.txt"), "hi\n", "utf8");
    writeModelsJson(home, {
      coder: {
        protocol: "openai-completions",
        baseUrl: "https://api.example.test/v1",
        apiKeyEnv: "TEST_KEY",
        modelId: "coder-1",
        allowedTools: ["read_file"],
      },
    });
    const board = new TaskBoard({ workspaceRoot: ws, boardId: "guard-board" });
    const runtime = new ExternalRuntime({
      policyText: "test",
      home,
      globalConfigPath: join(home, ".gemini", "config", "agent-team", "models.json"),
      env: { TEST_KEY: "sk-test-1234567890" },
    });
    let releaseFirstResponse = () => {};

    try {
      // 1) Coding default = 60, read-only default = 30
      const roSpawn = await runtime.spawn(board, {
        name: "ro-probe",
        modelAlias: "coder",
        rolePrompt: "read only",
        initialMessage: "hi",
        readOnly: true,
        streamFn: (m) => streamOne(makeAssistantText(m, "done")),
      });
      await runtime.wait(board, { memberIds: [roSpawn.member_id], mode: "all", timeoutSeconds: 5 });
      const roSnap = await runtime.status(board, roSpawn.member_id);
      expect("max_turns" in roSnap && roSnap.max_turns).toBe(30);

      const codeSpawn = await runtime.spawn(board, {
        name: "code-worker",
        modelAlias: "coder",
        rolePrompt: "coder",
        initialMessage: "hi",
        streamFn: (m) => streamOne(makeAssistantText(m, "done")),
      });
      await runtime.wait(board, { memberIds: [codeSpawn.member_id], mode: "all", timeoutSeconds: 5 });
      const codeSnap = await runtime.status(board, codeSpawn.member_id);
      expect("max_turns" in codeSnap && codeSnap.max_turns).toBe(60);

      // 2) Leader auto-continue guardrails: maxAutoContinues=2, autoContinueMaxTotalTurns=120
      let callCount = 0;
      const firstResponse = new Promise<void>(resolve => { releaseFirstResponse = resolve; });
      const looped: StreamFn = (m) => {
        const call = ++callCount;
        const reply = () => streamOne(makeAssistantToolCall(m, `tc-${call}`, "read_file", { path: "hello.txt" }));
        return call === 1 ? firstResponse.then(reply) : reply();
      };
      const worker = await runtime.spawn(board, {
        name: "auto-guard",
        modelAlias: "coder",
        rolePrompt: "loop",
        initialMessage: "loop",
        maxTurns: 1,
        streamFn: looped,
      });
      await expect.poll(() => callCount).toBe(1);
      const mixedGrant = { extraTurns: 1, extraTokens: 17, extraCostUsd: 0.01, source: "leader" } as const;
      const running = await runtime.status(board, worker.member_id);
      expect(running).toMatchObject({ status: "running", turn_count: 0, auto_continue_count: 0 });
      await expect(runtime.continueMember(board, worker.member_id, mixedGrant)).rejects.toMatchObject({
        code: "TEAM_CONFLICT", details: { reason: "already-running" },
      });
      expect(await runtime.status(board, worker.member_id)).toEqual(running);
      expect(callCount).toBe(1);
      releaseFirstResponse();
      await runtime.wait(board, { memberIds: [worker.member_id], mode: "all", timeoutSeconds: 5 });
      const firstBlock = await runtime.status(board, worker.member_id);
      expect("status" in firstBlock && firstBlock.status).toBe("blocked");

      // 1st Leader auto-continue succeeds
      await runtime.continueMember(board, worker.member_id, { extraTurns: 1, source: "leader" });
      await runtime.wait(board, { memberIds: [worker.member_id], mode: "all", timeoutSeconds: 5 });

      // 2nd Leader auto-continue succeeds
      await runtime.continueMember(board, worker.member_id, { extraTurns: 1, source: "leader" });
      await runtime.wait(board, { memberIds: [worker.member_id], mode: "all", timeoutSeconds: 5 });

      // 3rd Leader auto-continue is blocked by maxAutoContinues (2)
      const depleted = await runtime.status(board, worker.member_id);
      const requestsAtLimit = callCount;
      const rejectedAtLimit = runtime.continueMember(board, worker.member_id, mixedGrant);
      await expect(rejectedAtLimit).rejects.toThrow(/auto-continue/i);
      await expect(rejectedAtLimit).rejects.toMatchObject({
        code: "TEAM_UNAUTHORIZED", details: { reason: "auto_continue_count_limit", auto_continue_count: 2 },
      });
      expect(await runtime.status(board, worker.member_id)).toEqual(depleted);
      expect(callCount).toBe(requestsAtLimit);

      // Manual user continue STILL succeeds!
      await runtime.continueMember(board, worker.member_id, { extraTurns: 1, source: "user" });
      await runtime.wait(board, { memberIds: [worker.member_id], mode: "all", timeoutSeconds: 5 });

      // Strict approval mode also blocks Leader auto-continue
      await setApprovalMode("workspace", "strict", ws);
      const strictWorker = await runtime.spawn(board, {
        name: "strict-guard",
        modelAlias: "coder",
        rolePrompt: "loop",
        initialMessage: "loop",
        maxTurns: 1,
        streamFn: looped,
      });
      await runtime.wait(board, { memberIds: [strictWorker.member_id], mode: "all", timeoutSeconds: 5 });
      const strictBefore = await runtime.status(board, strictWorker.member_id);
      const requestsAtStrict = callCount;
      const rejectedInStrict = runtime.continueMember(board, strictWorker.member_id, mixedGrant);
      await expect(rejectedInStrict).rejects.toThrow(/strict/i);
      await expect(rejectedInStrict).rejects.toMatchObject({ code: "TEAM_UNAUTHORIZED", details: { reason: "strict_approval_mode" } });
      expect(await runtime.status(board, strictWorker.member_id)).toEqual(strictBefore);
      expect(callCount).toBe(requestsAtStrict);
    } finally {
      releaseFirstResponse();
      await runtime.close();
      await board.close();
    }
  }, 15_000);

  it("uses cumulative runtime turns and the actual Leader grant across prompt windows without charging UI grants", async () => {
    const home = makeTempDir("v050-03b-home-");
    const ws = makeTempDir("v050-03b-ws-");
    writeFileSync(join(ws, "hello.txt"), "synthetic", "utf8");
    writeModelsJson(home, { coder: {
      protocol: "openai-completions", baseUrl: "https://api.example.test/v1",
      apiKeyEnv: "TEST_KEY", modelId: "fixture", allowedTools: ["read_file"], maxTurns: 7,
    } });
    const scope = { scope: "workspace" as const, workspaceRoot: ws, home };
    await saveRuntimePolicyPatch({ ...scope, patch: {
      readOnlyMaxTurns: 3, continueTurnIncrement: 3, maxAutoContinues: 1, autoContinueMaxTotalTurns: 8,
    } });
    await setApprovalMode("workspace", "auto", ws, home);
    const board = new TaskBoard({ workspaceRoot: ws, boardId: "03b-guard" });
    const runtime = new ExternalRuntime({
      policyText: "test", home, globalConfigPath: join(home, ".gemini", "config", "agent-team", "models.json"),
      env: { TEST_KEY: "sk-test-1234567890" },
    });
    const context = {
      boardFor: async () => board, externalRuntime: async () => runtime,
      currentRuntime: Promise.resolve(runtime), assertActive: () => undefined,
    } as unknown as ToolContext;
    const { dispatchMemberTool } = registerMemberTools(context);
    const { handleRuntimeControlTool } = registerUiControls(context, () => board);
    const signal = new AbortController().signal;
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    try {
      const common = { modelAlias: "coder", rolePrompt: "fixture", initialMessage: "first prompt" };
      let readOnlyRequests = 0;
      const readOnly = await runtime.spawn(board, { ...common, name: "model-limit", readOnly: true,
        maxTotalTokens: 10_000, maxCostUsd: 1,
        streamFn: m => { readOnlyRequests += 1; return streamOne(makeAssistantText(m, "done")); } });
      await runtime.wait(board, { memberIds: [readOnly.member_id], mode: "all", timeoutSeconds: 5 });
      expect(await runtime.status(board, readOnly.member_id)).toMatchObject({ max_turns: 7 });

      let requests = 0;
      const worker = await runtime.spawn(board, {
        ...common, name: "worker", maxTurns: 4, maxTotalTokens: 10_000, maxCostUsd: 1,
        streamFn: m => {
          requests += 1;
          return requests === 2 ? streamOne(makeAssistantText(m, "first prompt done"))
            : streamOne(makeAssistantToolCall(m, `read-${requests}`, "read_file", { path: "hello.txt" }));
        },
      });
      const { member_id } = worker;
      const status = () => runtime.status(board, member_id);
      const settle = () => runtime.wait(board, { memberIds: [member_id], mode: "all", timeoutSeconds: 5 });
      await settle();
      expect(await status()).toMatchObject({ status: "idle", max_turns: 4, turn_count: 2 });

      // The live member keeps the policy resolved when its record was created.
      await saveRuntimePolicyPatch({ ...scope, patch: { allowLeaderAutoContinue: false, continueTurnIncrement: 1 } });
      await runtime.message(board, { memberId: member_id, message: "keep reading" });
      await settle();
      const before = await status();
      expect(before).toMatchObject({
        status: "blocked", turn_count: 6, auto_continue_count: 0, continue_turn_increment: 3,
        auto_continue_max_total_turns: 8, allow_leader_auto_continue: true,
        budget: { turns: { used: 4, limit: 4 } },
      });
      await expect(dispatchMemberTool("team_external_message", {
        member_id, continue_turns: 3, continue_tokens: 17, continue_cost_usd: 0.01,
      }, signal)).rejects.toMatchObject({ details: { reason: "auto_continue_turn_cap", next_max_turns: 9, cap: 8 } });
      expect(await status()).toEqual(before);
      expect(requests).toBe(6);

      // A smaller actual Leader request fits exactly; the UI request later bypasses only the Leader limits.
      await dispatchMemberTool("team_external_message", { member_id, continue_turns: 2 }, signal);
      await settle();
      expect(await status()).toMatchObject({ turn_count: 8, auto_continue_count: 1, budget: { turns: { used: 6, limit: 6 } } });
      await handleRuntimeControlTool("team_ui_member_action", {
        workspace_root: ws, board_id: board.boardId, member_id, action: "continue", extra_turns: 3,
      }, signal);
      await settle();
      expect(await status()).toMatchObject({ turn_count: 11, auto_continue_count: 1, budget: { turns: { used: 9, limit: 9 } } });

      // A member created while Leader continuations are disabled keeps that decision even after settings reopen them.
      let disabledRequests = 0;
      const disabled = await runtime.spawn(board, {
        ...common, name: "disabled", maxTurns: 1, maxTotalTokens: 10_000, maxCostUsd: 1,
        streamFn: m => streamOne(makeAssistantToolCall(m, `disabled-${++disabledRequests}`, "read_file", { path: "hello.txt" })),
      });
      const disabledStatus = () => runtime.status(board, disabled.member_id);
      const settleDisabled = () => runtime.wait(board, { memberIds: [disabled.member_id], mode: "all", timeoutSeconds: 5 });
      await settleDisabled();
      const disabledBefore = await disabledStatus();
      expect(disabledBefore).toMatchObject({ status: "blocked", allow_leader_auto_continue: false, auto_continue_count: 0 });
      await saveRuntimePolicyPatch({ ...scope, patch: { allowLeaderAutoContinue: true } });
      expect(resolveRuntimePolicy({ workspaceRoot: ws, home }).allowLeaderAutoContinue).toBe(true);
      await expect(dispatchMemberTool("team_external_message", {
        member_id: disabled.member_id, continue_turns: 1, continue_tokens: 17, continue_cost_usd: 0.01,
      }, signal)).rejects.toMatchObject({ code: "TEAM_UNAUTHORIZED", details: { reason: "auto_continue_disabled" } });
      expect(await disabledStatus()).toEqual(disabledBefore);
      expect(disabledRequests).toBe(1);
      await handleRuntimeControlTool("team_ui_member_action", {
        workspace_root: ws, board_id: board.boardId, member_id: disabled.member_id, action: "continue", extra_turns: 1,
      }, signal);
      await settleDisabled();
      expect(await disabledStatus()).toMatchObject({ turn_count: 2, auto_continue_count: 0 });

      // Hold only the durable write for an otherwise valid grant, then cancel the member before it can restart.
      const cancelledStatus = () => runtime.status(board, readOnly.member_id);
      const beforeCancel = await cancelledStatus();
      expect(beforeCancel).toMatchObject({ status: "idle", turn_count: 1, auto_continue_count: 0 });
      let enterWrite!: () => void;
      let releaseWrite!: () => void;
      const entered = new Promise<void>(resolve => { enterWrite = resolve; });
      const release = new Promise<void>(resolve => { releaseWrite = resolve; });
      const originalWrite = executionRegistry.writeExecutionSnapshot;
      const write = vi.spyOn(executionRegistry, "writeExecutionSnapshot").mockImplementation(async (dir, data) => {
        if (data.member_id === readOnly.member_id && data.status === "running") {
          enterWrite();
          await release;
        }
        await originalWrite(dir, data);
      });
      const grant = dispatchMemberTool("team_external_message", {
        member_id: readOnly.member_id, continue_turns: 2, continue_tokens: 17, continue_cost_usd: 0.01,
      }, signal).then(result => ({ result }), (error: unknown) => ({ error }));
      const killed = { code: "TEAM_EXTERNAL_MEMBER_KILLED", details: { reason: "killed" } };
      try {
        expect(await Promise.race([entered.then(() => true), grant.then(() => false)])).toBe(true);
        const kill = runtime.kill(board, readOnly.member_id);
        releaseWrite();
        const [outcome, terminated] = await Promise.all([grant, kill]);
        expect(outcome).toMatchObject({ error: killed });
        expect(terminated).toMatchObject({ status: "killed" });
      } finally {
        releaseWrite();
        await grant;
        write.mockRestore();
      }
      const tombstone = { ...beforeCancel, status: "killed" };
      expect(await cancelledStatus()).toEqual(tombstone);
      await expect(handleRuntimeControlTool("team_ui_member_action", {
        workspace_root: ws, board_id: board.boardId, member_id: readOnly.member_id, action: "continue",
        extra_turns: 2, extra_tokens: 17, extra_cost_usd: 0.01,
      }, signal)).rejects.toMatchObject(killed);
      expect(await cancelledStatus()).toEqual(tombstone);
      expect(readOnlyRequests).toBe(1);
    } finally {
      try {
        await runtime.close();
        await board.close();
      } finally {
        vi.unstubAllEnvs();
      }
    }
  }, 15_000);
});

describe("v0.5.0 M1 — inter-turn automatic context compaction", () => {
  it("computes threshold without subtracting maxTokens and preserves toolCall/toolResult pairs", () => {
    // 200k window, 64k maxTokens: threshold must be min(160k, 200k - 16384) = 160,000 (NOT 200k - 64k)
    expect(computeCompactionThreshold(200_000, RUNTIME_POLICY_DEFAULTS).threshold).toBe(160_000);
    // 1M window capped at 400k -> min(320k, 400k - 16384) = 320,000
    expect(computeCompactionThreshold(1_000_000, RUNTIME_POLICY_DEFAULTS).threshold).toBe(320_000);
    // P2-22: an inherited reserve larger than half the effective window is clamped, so a 16k window
    // keeps a usable threshold instead of collapsing to 1 (previously 16384 - 13384 = 3000 was the
    // reserve bound and a 13_384 reserve nearly consumed the whole window).
    expect(computeCompactionThreshold(16_384, { ...RUNTIME_POLICY_DEFAULTS, compactionReserveTokens: 13_384 }).threshold).toBe(8_193);
    // Overflow detection
    expect(isContextOverflowError("This model's maximum context length is 128000 tokens")).toBe(true);
    expect(isContextOverflowError("network timeout")).toBe(false);

    // Split never separates toolCall and toolResult
    const msgs = [
      { role: "user", content: [{ type: "text", text: "A".repeat(4000) }], timestamp: 1 },
      { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "read_file", arguments: {} }], timestamp: 2 },
      { role: "toolResult", toolCallId: "t1", toolName: "read_file", content: [{ type: "text", text: "ok" }], isError: false, timestamp: 3 },
      { role: "assistant", content: [{ type: "text", text: "final" }], timestamp: 4 },
    ] as never[];
    const splitIndex = selectCompactionSplit(msgs, 50);
    expect(splitIndex).toBeGreaterThan(0);
    // Kept slice must never start with a dangling toolResult
    expect((msgs[splitIndex] as unknown as { role?: string } | undefined)?.role).not.toBe("toolResult");
  });

  it("triggers inter-turn compaction, appends immutable CompactionEntry, and fails closed on compaction error", async () => {
    const home = makeTempDir("v050-cmp-home-");
    const ws = makeTempDir("v050-cmp-ws-");
    writeFileSync(join(ws, "big.txt"), "X".repeat(8000), "utf8");
    writeModelsJson(home, {
      tiny: {
        protocol: "openai-completions",
        baseUrl: "https://api.example.test/v1",
        apiKeyEnv: "TEST_KEY",
        modelId: "tiny-1",
        contextWindow: 16_384,
        allowedTools: ["read_file"],
      },
    });
    // Set aggressive compaction policy for deterministic test trigger
    await saveRuntimePolicyPatch({
      scope: "workspace",
      workspaceRoot: ws,
      home,
      patch: {
        compactionEffectiveWindowCap: 16_384,
        compactionThresholdRatio: 0.5,
        // P2-22: the reserve is clamped to half the effective window (8191), so the threshold is
        // min(8192, 16384 - 8191) = 8192 tokens rather than the old 3000 tokens.
        compactionReserveTokens: 13_384,
        compactionKeepRecentTokens: 2048,
      },
    });

    const board = new TaskBoard({ workspaceRoot: ws, boardId: "cmp-board" });
    const runtime = new ExternalRuntime({
      policyText: "test",
      home,
      globalConfigPath: join(home, ".gemini", "config", "agent-team", "models.json"),
      env: { TEST_KEY: "sk-test-1234567890" },
    });

    try {
      let step = 0;
      let activeHistory: Awaited<ReturnType<ExternalRuntime["memberTranscriptTail"]>> | undefined;
      const observed: { text: string; compaction: boolean }[] = [];
      const contextText = (messages: readonly unknown[]): string => messages.map((message) => {
        const content = (message as { content?: unknown }).content;
        if (typeof content === "string") return content;
        if (!Array.isArray(content)) return "";
        return content.map((part) => {
          if (part === null || typeof part !== "object") return "";
          const item = part as { type?: unknown; text?: unknown };
          return item.type === "text" && typeof item.text === "string" ? item.text : "";
        }).join("\n");
      }).join("\n");
      const streamFn: StreamFn = (m, ctx) => {
        const isCompactionCall = ctx.messages.some(
          (msg) => msg.role === "user" && typeof msg.content !== "string" && msg.content.some((b) => b.type === "text" && b.text.includes("Conversation segment to compact:")),
        );
        observed.push({ text: contextText(ctx.messages), compaction: isCompactionCall });
        if (isCompactionCall) {
          return streamOne(
            makeAssistantText(
              m,
              "## 目标\n读取大文件\n## 约束\n只读\n## 当前进展\n已读取两次\n## 关键决策\n继续汇总\n## 下一步\n输出结论\n## 累计修改文件清单\n无",
            ),
          );
        }
        step += 1;
        if (step <= 3) {
          // 8_000-token anchor keeps the transcript estimate (8_000 + trailing toolResult ~2_012)
          // above the new 8_192 threshold so inter-turn compaction is still exercised.
          return streamOne(makeAssistantToolCall(m, `r-${step}`, "read_file", { path: "big.txt" }, 8000));
        }
        if (step === 4) {
          return runtime.memberTranscriptTail(board, "ext:compactor", 20).then(page => {
            activeHistory = page;
            return streamOne(makeAssistantText(m, "compaction verified"));
          });
        }
        return streamOne(makeAssistantText(m, "compaction verified"));
      };

      const spawned = await runtime.spawn(board, {
        name: "compactor",
        modelAlias: "tiny",
        rolePrompt: "read big file",
        initialMessage: "read big.txt three times",
        streamFn,
      });
      await runtime.wait(board, { memberIds: [spawned.member_id], mode: "all", timeoutSeconds: 10 });
      const snap = await runtime.status(board, spawned.member_id);
      expect("status" in snap && snap.status).toBe("idle");
      expect("compaction_count" in snap && (snap.compaction_count ?? 0)).toBeGreaterThanOrEqual(1);

      // P2-05: the compacted transcript must be committed, not just returned for one request.
      // Turn 4 (the first response after the summary) already sees it.
      const responses = (): { text: string; compaction: boolean }[] => observed.filter((entry) => !entry.compaction);
      expect(responses()).toHaveLength(4);
      // The model saw a summary, but user-visible indices keep the original turn.
      expect(activeHistory?.entries.map(entry => entry.index)).toEqual([0, 1, 2, 3, 4, 5, 6]);
      expect(activeHistory?.entries[0]?.blocks[0]?.text).toBe("read big.txt three times");
      expect((await runtime.memberTranscript(board, spawned.member_id, activeHistory?.next_index)).entries
        .map(entry => entry.index)).toEqual([7]);
      // This transcript keeps re-crossing the threshold (the kept recent turn itself anchors
      // ~8k tokens), so summarize collisions are expected here; what matters is that each
      // post-compaction request sees exactly one summary and the old history is gone.
      expect(observed.filter((entry) => entry.compaction).length).toBeGreaterThanOrEqual(1);
      expect(responses()[3]?.text).toContain("[Context Compacted");
      expect(responses()[3]?.text.match(/\[Context Compacted/g) ?? []).toHaveLength(1);
      expect(responses()[3]?.text).not.toContain("read big.txt three times");
      const compactionsAfterFirstRun = observed.filter((entry) => entry.compaction).length;
      const total = 3 * 8_030 + (1 + compactionsAfterFirstRun) * 140;
      expect(snap).toMatchObject({ usage: { total_tokens: total }, prompt_usage: { total_tokens: total },
        usage_by_model: [{ requests: observed.length, total_tokens: total }] });
      for (const request of observed.filter(row => row.compaction)) {
        expect(request.text.match(/已读取两次/gu)?.length ?? 0).toBeLessThanOrEqual(1);
      }
      // A brand-new prompt replays the committed agent transcript instead of the old history.
      await runtime.message(board, { memberId: spawned.member_id, message: "report the current status" });
      await runtime.wait(board, { memberIds: [spawned.member_id], mode: "all", timeoutSeconds: 10 });
      // A second prompt still observes the same single summary: it is durable, not re-summarized.
      await runtime.message(board, { memberId: spawned.member_id, message: "report once more" });
      await runtime.wait(board, { memberIds: [spawned.member_id], mode: "all", timeoutSeconds: 10 });
      expect(observed.filter((entry) => entry.compaction)).toHaveLength(compactionsAfterFirstRun);
      const secondPrompt = responses()[4]?.text ?? "";
      expect(secondPrompt).toContain("[Context Compacted");
      expect(secondPrompt).not.toContain("read big.txt three times");
      expect(secondPrompt.match(/\[Context Compacted/g) ?? []).toHaveLength(1);
      const thirdPrompt = responses()[5]?.text ?? "";
      expect(thirdPrompt).toContain("[Context Compacted");
      expect(thirdPrompt).not.toContain("read big.txt three times");

      // Verify append-only JSONL contains a compaction entry and preserved earlier entries
      const extDir = join(ws, ".agent-team", "cmp-board", "external");
      const jsonlName = readdirSync(extDir).find((f) => f.endsWith(".jsonl"));
      expect(jsonlName).toBeDefined();
      const jsonlPath = join(extDir, jsonlName!);
      const lines = readFileSync(jsonlPath, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
      expect(lines.some((entry) => entry.event === "compaction")).toBe(true);
      expect(lines.some((entry) => entry.event === "spawned")).toBe(true);

      // Fail-closed test: compaction error blocks member with compaction_failed
      let failStep = 0;
      const failingStream = vi.fn<StreamFn>((m, ctx) => {
        const isCompactionCall = ctx.messages.some(
          (msg) => msg.role === "user" && typeof msg.content !== "string" && msg.content.some((b) => b.type === "text" && b.text.includes("Conversation segment to compact:")),
        );
        if (isCompactionCall) {
          return streamError(m, "compaction upstream 500", 19);
        }
        failStep += 1;
        if (failStep <= 3) {
          return streamOne(makeAssistantToolCall(m, `f-${failStep}`, "read_file", { path: "big.txt" }, 8000));
        }
        return streamOne(makeAssistantText(m, "should not reach"));
      });
      const failSpawn = await runtime.spawn(board, {
        name: "fail-compactor",
        modelAlias: "tiny",
        rolePrompt: "read big file",
        initialMessage: "read big.txt",
        streamFn: failingStream,
      });
      await runtime.wait(board, { memberIds: [failSpawn.member_id], mode: "all", timeoutSeconds: 10 });
      const failSnap = await runtime.status(board, failSpawn.member_id);
      expect("status" in failSnap && failSnap.status).toBe("blocked");
      expect("block_reason" in failSnap && failSnap.block_reason).toBe("compaction_failed");
      expect(failSnap).toMatchObject({ usage: { total_tokens: failStep * 8_030 + 19 },
        usage_by_model: [{ requests: failStep + 1, total_tokens: failStep * 8_030 + 19 }] });
      const requestedBudget = { extraTurns: 2, extraTokens: 17, extraCostUsd: 0.01, source: "leader" } as const;
      const failedRequests = failingStream.mock.calls.length;
      await expect(runtime.continueMember(board, failSpawn.member_id, requestedBudget)).rejects.toMatchObject({
        code: "TEAM_CONFLICT", details: { reason: "compaction_failed" },
      });
      expect(await runtime.status(board, failSpawn.member_id)).toMatchObject({
        status: "blocked", block_reason: "compaction_failed", usage_by_model: [{ requests: failStep + 1 }],
      });
      expect(await runtime.status(board, failSpawn.member_id)).toEqual(failSnap);
      expect(failingStream).toHaveBeenCalledTimes(failedRequests);

      // P2-22 counterexample: the same 16k window with a 4_000-token anchor stays below the
      // clamped 8_192 threshold, so a short transcript must not trigger any compaction.
      let shortStep = 0;
      const shortStream: StreamFn = (m) => {
        shortStep += 1;
        return shortStep <= 3
          ? streamOne(makeAssistantToolCall(m, `s-${shortStep}`, "read_file", { path: "big.txt" }, 4000))
          : streamOne(makeAssistantText(m, "short transcript done"));
      };
      const shortSpawn = await runtime.spawn(board, {
        name: "short-compactor",
        modelAlias: "tiny",
        rolePrompt: "read a short file",
        initialMessage: "read big.txt three times",
        streamFn: shortStream,
      });
      await runtime.wait(board, { memberIds: [shortSpawn.member_id], mode: "all", timeoutSeconds: 10 });
      const shortSnap = await runtime.status(board, shortSpawn.member_id);
      expect("status" in shortSnap && shortSnap.status).toBe("idle");
      expect((shortSnap as { compaction_count?: number }).compaction_count ?? 0).toBe(0);
      const shortRequests = shortStep;
      await expect(runtime.continueMember(board, shortSpawn.member_id, { ...requestedBudget, retryCompaction: true }))
        .rejects.toMatchObject({ code: "TEAM_CONFLICT", details: { reason: "not-compaction-blocked" } });
      expect(await runtime.status(board, shortSpawn.member_id)).toEqual(shortSnap);
      expect(shortStep).toBe(shortRequests);
    } finally {
      await runtime.close();
      await board.close();
    }
  });
});

describe("v0.5.0 M1 — MCP local control channel", () => {
  it("cancels a running handler when the client disconnects after a complete POST", async () => {
    const home = makeTempDir("v060-control-");
    let started!: (signal: AbortSignal) => void;
    const ready = new Promise<AbortSignal>((resolve) => { started = resolve; });
    const handle = await startRuntimeControlServer({
      version: "0.6.0", home,
      handler: async (_name, _args, signal) => {
        started(signal);
        if (!signal.aborted) {
          await new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
        }
        return {};
      },
    });
    const client = http.request({
      host: "127.0.0.1", port: handle.port, path: "/control/tool", method: "POST",
      headers: { Authorization: `Bearer ${handle.token}` },
    });
    try {
      client.on("error", () => { /* local destroy can yield ECONNRESET */ });
      client.end(JSON.stringify({ name: "team_ui_member_action", args: { action: "continue" } }));
      const signal = await ready;
      expect(signal.aborted).toBe(false);
      const cancelled = new Promise<void>((done) => signal.addEventListener("abort", () => done(), { once: true }));
      client.destroy();
      await cancelled;
      expect(signal.aborted).toBe(true);
    } finally {
      client.destroy();
      await handle.close();
    }
  });

  it("authenticates loopback calls, forwards control tools, rejects Origin/bad token, and degrades cleanly offline", async () => {
    const home = makeTempDir("v050-ctrl-home-");
    const ws = makeTempDir("v050-ctrl-ws-");
    const received: Array<{ name: string; args: Record<string, unknown> }> = [];

    const handle = await startRuntimeControlServer({
      version: "0.5.0",
      workspaceRoot: ws,
      home,
      handler: async (name, args, signal) => {
        // A completed request body emits close before the response is sent.
        await new Promise<void>((done) => setImmediate(done));
        signal.throwIfAborted();
        received.push({ name, args });
        return { ok_from_mcp: true, member_id: args.member_id ?? null };
      },
    });

    try {
      const desc = discoverRuntimeControl(ws, home);
      expect(desc?.port).toBe(handle.port);

      const health = await probeRuntimeControl(ws, home);
      expect(health.connected).toBe(true);
      expect(health.version).toBe("0.5.0");

      const forwarded = await forwardRuntimeControlTool(
        "team_ui_member_action",
        { workspace_root: ws, board_id: "default", member_id: "ext:w1", action: "continue" },
        { workspaceRoot: ws, home },
      );
      expect(forwarded).toEqual({ ok_from_mcp: true, member_id: "ext:w1" });
      expect(received).toHaveLength(1);

      // Reject unauthorized & browser Origin requests
      const badTokenStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port: handle.port, path: "/control/health", method: "GET", headers: { Authorization: "Bearer wrong" } },
          (res) => { res.resume(); resolve(res.statusCode ?? 0); },
        );
        req.on("error", reject);
        req.end();
      });
      expect(badTokenStatus).toBe(401);

      const originStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: handle.port,
            path: "/control/health",
            method: "GET",
            headers: { Authorization: `Bearer ${handle.token}`, Origin: "http://evil.example" },
          },
          (res) => { res.resume(); resolve(res.statusCode ?? 0); },
        );
        req.on("error", reject);
        req.end();
      });
      expect(originStatus).toBe(403);

      await forwardRuntimeControlTool("team_ui_worktree_gc", { workspace_root: ws, board_id: "default", dry_run: true }, { workspaceRoot: ws, home });
      expect(received.at(-1)?.name).toBe("team_ui_worktree_gc");
    } finally {
      await handle.close();
    }

    // After close, descriptor is cleaned up and calls degrade with TEAM_RUNTIME_UNAVAILABLE
    expect(existsSync(handle.descriptorPath)).toBe(false);
    expect((await probeRuntimeControl(ws, home)).connected).toBe(false);
    await expect(
      forwardRuntimeControlTool(
        "team_ui_member_action",
        { workspace_root: ws, board_id: "default", member_id: "ext:w1", action: "continue" },
        { workspaceRoot: ws, home },
      ),
    ).rejects.toMatchObject({ code: "TEAM_RUNTIME_UNAVAILABLE" });
  });
});

describe("v0.5.0 M1 — One-Click Environment Doctor", () => {
  it("runs all 4 checks under 1s and applies safe one-click fixes", async () => {
    const home = makeTempDir("v050-doc-home-");
    const ws = makeTempDir("v050-doc-ws-");
    // Seed a stale temp recent-boards entry and disable allowProxyFakeIpWebFetch
    const cfgDir = join(home, ".gemini", "config", "agent-team");
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      join(cfgDir, "recent-boards.json"),
      JSON.stringify({ boards: [{ workspace_root: join(tmpdir(), "nonexistent-board-xyz"), board_id: "old" }] }),
      "utf8",
    );
    writeFileSync(
      join(cfgDir, "web-tools.json"),
      JSON.stringify({ routes: { allowProxyFakeIpWebFetch: false } }),
      "utf8",
    );

    const report = await runTeamDoctor({
      workspaceRoot: ws,
      boardId: "default",
      home,
      env: { HTTPS_PROXY: "http://user:secret@127.0.0.1:7890" },
      runningVersion: "0.5.0",
    });

    expect(report.duration_ms).toBeLessThan(1000);
    expect(report.checks.map((c) => c.id)).toEqual([
      "version_consistency",
      "sidecar_readiness",
      "network_proxy",
      "config_board_health",
    ]);
    const configCheck = report.checks.find((c) => c.id === "config_board_health")!;
    expect(configCheck.summary).not.toContain("MODEL.md");
    expect(configCheck.details?.skill_target_bytes).toBe(10_000);

    // Proxy credentials must be redacted
    const netCheck = report.checks.find((c) => c.id === "network_proxy")!;
    expect(JSON.stringify(netCheck)).not.toContain("secret");
    expect(netCheck.fix_action?.id).toBe("enable_proxy_fake_ip_web_fetch");

    // Apply all 3 safe fixes
    const fix1 = await applyDoctorFix("enable_sidecar", { workspaceRoot: ws, home, env: {}, runningVersion: "0.5.0" });
    expect(fix1.fixed).toBe(true);
    expect(fix1.message).toBe("已在全局配置中启用 agent-team/team-wake Sidecar。");
    expect(fix1.report.checks.find((c) => c.id === "sidecar_readiness")?.details?.sidecar_enabled).toBe(true);

    const fix2 = await applyDoctorFix("enable_proxy_fake_ip_web_fetch", {
      workspaceRoot: ws,
      home,
      env: { HTTPS_PROXY: "http://127.0.0.1:7890" },
      runningVersion: "0.5.0",
    });
    expect(fix2.fixed).toBe(true);
    expect(fix2.report.checks.find((c) => c.id === "network_proxy")?.status).toBe("ok");

    const fix3 = await applyDoctorFix("clean_stale_recent_boards", { workspaceRoot: ws, home, env: {}, runningVersion: "0.5.0" });
    expect(fix3.fixed).toBe(true);
    expect(fix3.report.checks.find((c) => c.id === "config_board_health")?.details?.stale_recent_boards).toBe(0);
  });
});

describe("DIAG-001 — Doctor version sources", () => {
  const otherPackageVersion = "17.23.41";
  const otherPluginVersion = "28.37.59";
  const ownPackageName = "antigravity-agent-team";
  const ownPluginName = "agent-team";
  const fixtureRequire = createRequire(import.meta.url);
  let doctorBundle: Uint8Array;

  beforeAll(async () => {
    // Exercise real module-relative paths without touching the repo or an installed host.
    const { outputFiles } = await build({
      entryPoints: [fileURLToPath(new URL("../src/doctor.ts", import.meta.url))],
      bundle: true, platform: "node", target: "node22", format: "cjs", write: false,
      plugins: [{
        name: "share-fixture-lockfile",
        setup(builder) {
          // Resolve from the test, not the temporary bundle. Every fixture then
          // shares one Node module instead of installing its own exit listeners.
          builder.onResolve({ filter: /^proper-lockfile$/ }, () => ({
            path: fixtureRequire.resolve("proper-lockfile"), external: true,
          }));
        },
      }],
    });
    doctorBundle = outputFiles[0]!.contents;
  }, 20_000);

  function manifests(root: string, pkg: Record<string, unknown>, plugin: Record<string, unknown>): void {
    writeFileSync(join(root, "package.json"), JSON.stringify(pkg), "utf8");
    writeFileSync(join(root, "plugin.json"), JSON.stringify(plugin), "utf8");
  }

  function versioned(root: string, pkg = PLUGIN_VERSION, plugin = PLUGIN_VERSION): void {
    manifests(root, { name: ownPackageName, version: pkg }, { name: ownPluginName, version: plugin });
  }

  function loadAt(root: string, layout: "mcp-server/src" | "dist/mcp-server" | "dist/sidecar" = "dist/mcp-server") {
    const bundleDir = join(root, ...layout.split("/"));
    mkdirSync(bundleDir, { recursive: true });
    const entry = join(bundleDir, "doctor.cjs");
    writeFileSync(entry, doctorBundle);
    return (fixtureRequire(entry) as { runTeamDoctor: typeof runTeamDoctor }).runTeamDoctor;
  }

  function versionCheck(report: Awaited<ReturnType<typeof runTeamDoctor>>) {
    expect(report.checks.map(({ id }) => id)).toEqual(["version_consistency", "sidecar_readiness", "network_proxy", "config_board_health"]);
    return report.checks[0];
  }

  it.each([["business-package", "other-plugin"], [ownPackageName, ownPluginName]])(
    "does not derive plugin versions from workspace manifests named %s and %s", async (packageName, pluginName) => {
      const install = makeTempDir("diag-installed-");
      const workspaceRoot = makeTempDir("diag-business-");
      versioned(install);
      manifests(workspaceRoot, { name: packageName, version: otherPackageVersion }, { name: pluginName, version: otherPluginVersion });
      const report = await loadAt(install)({ workspaceRoot, home: makeTempDir("diag-home-"),
        env: { PLUGIN_ROOT: workspaceRoot }, inMcpProcess: true, runningVersion: PLUGIN_VERSION });
      expect(versionCheck(report)).toEqual({
        id: "version_consistency", category: "version", title: "插件版本一致性", status: "ok",
        summary: `运行版本 v${PLUGIN_VERSION} 与插件清单一致`,
        details: { running_version: PLUGIN_VERSION, package_version: PLUGIN_VERSION, plugin_version: PLUGIN_VERSION, mcp_version: PLUGIN_VERSION },
      });
    },
  );

  it.each(["missing files", "missing version fields"] as const)("does not warn with %s", async (missing) => {
    const install = makeTempDir("diag-installed-");
    const workspaceRoot = makeTempDir("diag-no-manifests-");
    if (missing === "missing version fields") {
      manifests(install, { name: ownPackageName }, { name: ownPluginName });
      manifests(workspaceRoot, { name: "business-package" }, { name: "other-plugin" });
    }
    const report = await loadAt(install)({ workspaceRoot, home: makeTempDir("diag-home-"), env: {},
      inMcpProcess: true, runningVersion: PLUGIN_VERSION });
    expect(versionCheck(report)).toEqual({
      id: "version_consistency", category: "version", title: "插件版本一致性", status: "ok",
      summary: `运行版本 v${PLUGIN_VERSION}`,
      details: { running_version: PLUGIN_VERSION, package_version: null, plugin_version: null, mcp_version: PLUGIN_VERSION },
    });
  });

  it.each(["missing own manifests", "invalid own versions"] as const)("does not fall back to workspace manifests with %s", async (state) => {
    const install = makeTempDir("diag-installed-");
    const workspaceRoot = makeTempDir("diag-foreign-");
    versioned(workspaceRoot, otherPackageVersion, otherPluginVersion);
    if (state === "invalid own versions") manifests(install, { name: ownPackageName, version: 123 }, { name: ownPluginName, version: " " });
    const report = await loadAt(install)({ workspaceRoot, home: makeTempDir("diag-home-"),
      env: { PLUGIN_ROOT: workspaceRoot }, inMcpProcess: true, runningVersion: PLUGIN_VERSION });
    expect(versionCheck(report)).toEqual({
      id: "version_consistency", category: "version", title: "插件版本一致性", status: "ok",
      summary: `运行版本 v${PLUGIN_VERSION}`,
      details: { running_version: PLUGIN_VERSION, package_version: null, plugin_version: null, mcp_version: PLUGIN_VERSION },
    });
  });

  it("recognizes the running plugin source checkout even without workspace manifests", async () => {
    const report = await runTeamDoctor({ workspaceRoot: makeTempDir("diag-workspace-"), home: makeTempDir("diag-home-"),
      env: {}, inMcpProcess: true, runningVersion: PLUGIN_VERSION });
    expect(versionCheck(report)).toEqual({
      id: "version_consistency", category: "version", title: "插件版本一致性", status: "ok",
      summary: `运行版本 v${PLUGIN_VERSION} 与插件清单一致`,
      details: { running_version: PLUGIN_VERSION, package_version: PLUGIN_VERSION, plugin_version: PLUGIN_VERSION, mcp_version: PLUGIN_VERSION },
    });
  });

  it("recognizes a plugin source project with matching manifests", async () => {
    const source = makeTempDir("diag-source-");
    versioned(source);
    const report = await loadAt(source, "mcp-server/src")({ workspaceRoot: source, home: makeTempDir("diag-home-"), env: {},
      inMcpProcess: true, runningVersion: PLUGIN_VERSION });
    expect(versionCheck(report)).toEqual({
      id: "version_consistency", category: "version", title: "插件版本一致性", status: "ok",
      summary: `运行版本 v${PLUGIN_VERSION} 与插件清单一致`,
      details: { running_version: PLUGIN_VERSION, package_version: PLUGIN_VERSION, plugin_version: PLUGIN_VERSION, mcp_version: PLUGIN_VERSION },
    });
  });

  it.each([
    ["package.json", otherPackageVersion, PLUGIN_VERSION, `package.json=${otherPackageVersion}`],
    ["plugin.json", PLUGIN_VERSION, otherPluginVersion, `plugin.json=${otherPluginVersion}`],
  ] as const)("warns when only the running bundle’s %s has a version mismatch", async (_file, pkgVersion, pluginVersion, mismatch) => {
    const install = makeTempDir("diag-installed-");
    versioned(install, pkgVersion, pluginVersion);
    const report = await loadAt(install, "dist/sidecar")({ home: makeTempDir("diag-home-"), env: {},
      inMcpProcess: true, runningVersion: PLUGIN_VERSION });
    expect(versionCheck(report)).toEqual({
      id: "version_consistency", category: "version", title: "插件版本一致性", status: "warn",
      summary: `运行版本 v${PLUGIN_VERSION} 与 ${mismatch} 不一致，建议重新构建或重启宿主`,
      details: { running_version: PLUGIN_VERSION, package_version: pkgVersion, plugin_version: pluginVersion, mcp_version: PLUGIN_VERSION },
    });
  });

  it("still warns when the live loopback MCP runtime reports a different version", async () => {
    const workspaceRoot = makeTempDir("diag-runtime-workspace-");
    const home = makeTempDir("diag-runtime-home-");
    const handle = await startRuntimeControlServer({ version: otherPackageVersion, workspaceRoot, home, handler: async () => ({}) });
    try {
      const report = await loadAt(makeTempDir("diag-no-manifests-"))({ workspaceRoot, home, env: {}, runningVersion: PLUGIN_VERSION });
      expect(report.runtime_connected).toBe(true);
      expect(versionCheck(report)).toEqual({
        id: "version_consistency", category: "version", title: "插件版本一致性", status: "warn",
        summary: `运行版本 v${PLUGIN_VERSION} 与 mcp=${otherPackageVersion} 不一致，建议重新构建或重启宿主`,
        details: { running_version: PLUGIN_VERSION, package_version: null, plugin_version: null, mcp_version: otherPackageVersion },
      });
    } finally {
      await handle.close();
    }
  });
});

/**
 * R18: the doctor reuses `readWakeConsumerHealth` (the reader the Lead wait gate
 * trusts) and explains its exact numbers instead of keeping a second health file.
 * An enabled Sidecar plus a live control channel never proves consumption.
 */
describe("v0.5.0 M1 — Doctor reuses the wake consumer health (R18)", () => {
  const BOARD_ID = "release-board";
  const LEAD_CONVERSATION = "6f0c4d21-8b7e-4f39-a5c2-1d9e7b3a8c40";
  const OTHER_CONVERSATION = "2a7b9c14-5d6e-4a28-b3f9-0c1d8e5f7a62";
  const ACK_AT = "2026-12-01T09:59:30.000Z";

  const teamDirectory = (home: string): string => join(home, ".gemini", "config", "agent-team");

  const enableSidecar = (home: string, entry: Record<string, unknown> = { enabled: true }): void => {
    mkdirSync(join(home, ".gemini", "config"), { recursive: true });
    writeFileSync(
      join(home, ".gemini", "config", "config.json"),
      JSON.stringify({ sidecars: { "agent-team/team-wake": entry } }),
      "utf8",
    );
  };

  /** Seeds the heartbeat and cursor file the team-wake consumer publishes. */
  const writeConsumerState = (home: string, extra: Record<string, unknown> = {}): void => {
    mkdirSync(teamDirectory(home), { recursive: true });
    const now = Date.now();
    writeFileSync(
      join(teamDirectory(home), "wake-sidecar-state.json"),
      JSON.stringify({
        delivered: [],
        heartbeatAt: new Date(now).toISOString(),
        startedAt: new Date(now - 60_000).toISOString(),
        lastAckAt: ACK_AT,
        pid: 4242,
        ...extra,
      }),
      "utf8",
    );
  };

  /** Appends one wake event through the real bounded queue writer. */
  const enqueue = async (
    home: string,
    overrides: Record<string, unknown> = {},
  ): Promise<{ eventId: string; summary: string }> => {
    const { enqueueWake } = await import("../src/wake-queue.js");
    return enqueueWake({
      conversationId: LEAD_CONVERSATION,
      boardId: BOARD_ID,
      memberId: "ext:r18-worker",
      kind: "message",
      summary: "Proactive help request",
      ...overrides,
    } as never, home);
  };

  const sidecarCheck = (report: Awaited<ReturnType<typeof runTeamDoctor>>) => {
    const check = report.checks.find((item) => item.id === "sidecar_readiness");
    expect(check).toBeDefined();
    return check!;
  };

  it("keeps the pre-enable contract and reports the disabled consumer", async () => {
    const home = makeTempDir("v050-r18-off-home-");
    const ws = makeTempDir("v050-r18-off-ws-");
    const check = sidecarCheck(await runTeamDoctor({
      workspaceRoot: ws,
      boardId: BOARD_ID,
      home,
      env: {},
      runningVersion: "0.5.0",
    }));
    expect(check.status).toBe("warn");
    expect(check.fix_action?.id).toBe("enable_sidecar");
    expect(check.summary).toContain("尚未在全局配置中启用");
    expect(check.details).toMatchObject({
      sidecar_enabled: false,
      runtime_connected: false,
      lead_bound: false,
      wake_consumer_status: "disabled",
      wake_ready: false,
      wake_last_ack_at: null,
      wake_last_failure: null,
    });
  });

  it.each([
    { label: "explicit", entry: { enabled: true } },
    { label: "host-metadata", entry: { projectId: "team-project", schemaVersion: 1 } },
    { label: "heartbeat-only" },
  ])("reports ok when the channel and consumer are live ($label)", async ({ label, entry }) => {
    const home = makeTempDir(`v050-r18-ready-${label}-home-`);
    const ws = makeTempDir("v050-r18-ready-ws-");
    if (entry !== undefined) enableSidecar(home, entry);
    writeConsumerState(home);
    const report = await runTeamDoctor({
      workspaceRoot: ws,
      boardId: BOARD_ID,
      home,
      env: {},
      runningVersion: "0.5.0",
      inMcpProcess: true,
    });
    const check = sidecarCheck(report);
    expect(check.status).toBe("ok");
    expect(check.fix_action).toBeUndefined();
    expect(check.summary).toContain("Sidecar 已启用，MCP 控制通道在线");
    expect(check.summary).toContain("消费者在线");
    expect(check.summary).toContain(`最近投递确认 ${ACK_AT}`);
    expect(check.details).toMatchObject({
      sidecar_enabled: true,
      runtime_connected: true,
      lead_bound: false,
      wake_consumer_status: "ready",
      wake_ready: true,
      wake_degraded: false,
      wake_degraded_reasons: [],
      wake_pending: 0,
      wake_unconfirmed: 0,
      wake_failed: 0,
      wake_delivered: 0,
      wake_stale_after_ms: 5_000,
      wake_last_ack_at: ACK_AT,
      wake_last_failure: null,
    });
    expect(check.details).not.toHaveProperty("wake_ack_meaning");
    expect(check.details).not.toHaveProperty("wake_ack_meaning_i18n");
  });

  it.each([
    { label: "starting", skipState: true, expected: "消费者尚未启动" },
    { label: "corrupt", raw: "{ not json", expected: "消费者状态文件损坏" },
    { label: "stopped", makeExtra: () => ({ heartbeatAt: new Date(Date.now() - 2_000).toISOString(), stoppedAt: new Date(Date.now() - 1_000).toISOString() }), expected: "消费者已停止" },
    { label: "stale", makeExtra: () => ({ heartbeatAt: new Date(Date.now() - 30_000).toISOString() }), expected: "消费者心跳已过期" },
  ])("warns instead of reporting ok while the consumer is $label", async ({ label, skipState, makeExtra, raw, expected }) => {
    const home = makeTempDir(`v050-r18-${label}-home-`);
    const ws = makeTempDir(`v050-r18-${label}-ws-`);
    enableSidecar(home);
    if (skipState) {
      // No state file means starting.
    } else if (raw === undefined) {
      writeConsumerState(home, makeExtra ? makeExtra() : {});
    } else {
      mkdirSync(teamDirectory(home), { recursive: true });
      writeFileSync(join(teamDirectory(home), "wake-sidecar-state.json"), raw, "utf8");
    }
    const report = await runTeamDoctor({
      workspaceRoot: ws,
      boardId: BOARD_ID,
      home,
      env: {},
      runningVersion: "0.5.0",
      inMcpProcess: true,
    });
    const check = sidecarCheck(report);
    expect(report.runtime_connected).toBe(true);
    expect(check.status).toBe("warn");
    expect(check.details).toMatchObject({ sidecar_enabled: true, wake_consumer_status: label, wake_ready: false });
    expect(check.summary).toContain(expected);
    expect(check.summary).toContain("退回有界等待");
  });

  it("reports the latest delivery failure and confirmation", async () => {
    const home = makeTempDir("v050-r18-failed-home-");
    const ws = makeTempDir("v050-r18-failed-ws-");
    enableSidecar(home);
    const dead = await enqueue(home, { summary: "Proactive help request that never arrived" });
    const delivered = await enqueue(home, { summary: "Earlier update" });
    writeConsumerState(home, {
      delivered: [delivered.eventId],
      failed: [dead.eventId],
      lastFailure: { at: ACK_AT, category: "rate_limited", eventIds: [dead.eventId] },
    });
    const check = sidecarCheck(await runTeamDoctor({
      workspaceRoot: ws,
      boardId: BOARD_ID,
      home,
      env: {},
      runningVersion: "0.5.0",
      inMcpProcess: true,
    }));
    expect(check.status).toBe("warn");
    expect(check.details).toMatchObject({
      wake_consumer_status: "degraded",
      wake_ready: false,
      wake_degraded: true,
      wake_degraded_reasons: ["delivery_failed"],
      wake_pending: 1,
      wake_unconfirmed: 1,
      wake_failed: 1,
      wake_delivered: 1,
      wake_last_ack_at: ACK_AT,
    });
    expect(check.details?.wake_last_failure).toEqual({
      at: ACK_AT,
      category: "rate_limited",
      event_ids: [dead.eventId],
    });
    expect(check.summary).toContain("降级原因 delivery_failed");
    expect(check.summary).toContain(`最近投递失败 rate_limited @ ${ACK_AT}`);
    expect(check.summary).toContain(`最近投递确认 ${ACK_AT}`);
  });

  it.each([2, 33])("deducts delivered notices from a degraded wait with %i wakes", async (count) => {
    const home = makeTempDir();
    const ws = makeTempDir();
    const board = new TaskBoard({ workspaceRoot: ws, boardId: BOARD_ID });
    const queue = await import("../src/wake-queue.js");
    const readHealth = queue.readWakeConsumerHealth;
    const health = vi.spyOn(queue, "readWakeConsumerHealth").mockImplementation((opts) => readHealth({ ...opts, home }));
    try {
      enableSidecar(home);
      await bindNativeMember(board, { conversationId: LEAD_CONVERSATION, memberId: "lead", role: "lead" });
      const { updateBoardActivity } = await import("../src/activity.js");
      await updateBoardActivity(board, (doc) => { doc.lead_conversation_id = LEAD_CONVERSATION; });
      mkdirSync(teamDirectory(home), { recursive: true });
      const events = Array.from({ length: count }, (_, i) => ({
        eventId: `evt_${String(i + 1).padStart(26, "0")}`, createdAt: new Date().toISOString(),
        conversationId: LEAD_CONVERSATION, boardId: BOARD_ID, memberId: "ext:r18-worker",
        kind: "message", summary: `wake-${i}`,
      }));
      writeFileSync(join(teamDirectory(home), "wake-queue.jsonl"), events.map((event) => JSON.stringify(event)).join("\n") + "\n");
      const messages = [{ member_id: "ext:r18-worker", summary: `wake-${count - 1}` }];
      const runtime = { wait: async () => ({ messages }) } as unknown as ExternalRuntime;
      const { dispatchMemberTool } = registerMemberTools(ephemeralToolContext(ws, board, runtime));
      const result = await dispatchMemberTool("team_external_wait", { board_id: BOARD_ID }, new AbortController().signal);
      expect(result).toMatchObject({ sidecar_wake_degraded: true, sidecar_health: { unconfirmed_total: count },
        unconfirmed_wakes: events.slice(-queue.MAX_UNCONFIRMED_WAKES, -1) });
      if (count > queue.MAX_UNCONFIRMED_WAKES) {
        expect(result).toMatchObject({ unconfirmed_wakes_truncated: true, unconfirmed_wakes_total: count - 1 });
      } else {
        expect(result).not.toHaveProperty("unconfirmed_wakes_truncated");
        expect(result).not.toHaveProperty("unconfirmed_wakes_total");
      }
    } finally {
      health.mockRestore();
      await board.close();
    }
  });

  it("reports a backlog as a degraded consumer instead of a healthy one", async () => {
    const home = makeTempDir("v050-r18-backlog-home-");
    const ws = makeTempDir("v050-r18-backlog-ws-");
    enableSidecar(home);
    mkdirSync(teamDirectory(home), { recursive: true });
    const nowIso = new Date().toISOString();
    const lines = Array.from({ length: 33 }, (_, index) =>
      JSON.stringify({
        eventId: `evt_${String(index + 1).padStart(26, "0")}`,
        createdAt: nowIso,
        conversationId: LEAD_CONVERSATION,
        boardId: BOARD_ID,
        memberId: "ext:r18-worker",
        kind: "message",
        summary: "Backlog wake " + index,
      }),
    ).join("\n") + "\n";
    writeFileSync(join(teamDirectory(home), "wake-queue.jsonl"), lines, "utf8");
    writeConsumerState(home);
    const check = sidecarCheck(await runTeamDoctor({
      workspaceRoot: ws,
      boardId: BOARD_ID,
      home,
      env: {},
      runningVersion: "0.5.0",
      inMcpProcess: true,
    }));
    expect(check.status).toBe("warn");
    expect(check.details).toMatchObject({
      wake_consumer_status: "degraded",
      wake_ready: false,
      wake_degraded_reasons: ["backlog"],
      wake_pending: 33,
      wake_unconfirmed: 33,
    });
    expect(check.summary).toContain("降级原因 backlog");
  });

  it("attributes the gap to this board and this Lead conversation only", async () => {
    const home = makeTempDir("v050-r18-scope-home-");
    const ws = makeTempDir("v050-r18-scope-ws-");
    enableSidecar(home);
    const { updateBoardActivity } = await import("../src/activity.js");
    const board = new TaskBoard({ workspaceRoot: ws, boardId: BOARD_ID });
    await bindNativeMember(board, { conversationId: LEAD_CONVERSATION, memberId: "lead", role: "lead" });
    await updateBoardActivity(
      { workspaceRoot: ws, stateDir: ".agent-team", boardId: BOARD_ID },
      (doc) => { doc.lead_conversation_id = LEAD_CONVERSATION; },
    );

    const mine = await enqueue(home, { summary: "Proactive help request for this Lead" });
    const otherConversation = await enqueue(home, { conversationId: OTHER_CONVERSATION, summary: "Another Lead" });
    const otherBoard = await enqueue(home, { boardId: "other-board", summary: "Another board" });
    writeConsumerState(home);

    const check = sidecarCheck(await runTeamDoctor({
      workspaceRoot: ws,
      boardId: BOARD_ID,
      home,
      env: {},
      runningVersion: "0.5.0",
      inMcpProcess: true,
    }));
    expect(check.details).toMatchObject({ lead_bound: true, wake_unconfirmed: 1, wake_pending: 3, wake_ready: true });
    expect(check.summary).toContain("已绑定当前 Lead 对话");
    expect(check.summary).toContain("本板未确认唤醒 1 条");
    const rendered = JSON.stringify(check);
    expect(rendered).not.toContain(mine.eventId);
    expect(rendered).not.toContain(otherConversation.eventId);
    expect(rendered).not.toContain(otherBoard.eventId);
  });
});

describe("v0.5.0 M1 — Ephemeral probe mode isolation", () => {
  it("runs a read-only probe against real workspace via toolWorkspaceRoot without creating .agent-team/ in real workspace", async () => {
    const home = makeTempDir("v050-eph-home-");
    const realWs = makeTempDir("v050-eph-real-");
    const scratchWs = makeTempDir("v050-eph-scratch-");
    writeFileSync(join(realWs, "README.md"), "ephemeral probe target\n", "utf8");

    // Put models.json in global config so realWs has ZERO .agent-team/ directory
    const globalModels = join(home, "models.json");
    writeFileSync(
      globalModels,
      JSON.stringify({
        models: {
          probe: {
            protocol: "openai-completions",
            baseUrl: "https://api.example.test/v1",
            apiKeyEnv: "TEST_KEY",
            modelId: "probe-1",
            allowedTools: ["read_file"],
          },
        },
      }),
      "utf8",
    );

    const ephBoard = new TaskBoard({ workspaceRoot: scratchWs, boardId: "ephemeral-1234" });
    const runtime = new ExternalRuntime({
      policyText: "test",
      home,
      globalConfigPath: globalModels,
      env: { TEST_KEY: "sk-test-1234567890" },
    });

    try {
      let step = 0;
      let readOutput = "";
      const spawned = await runtime.spawn(ephBoard, {
        name: "probe",
        modelAlias: "probe",
        rolePrompt: "probe",
        initialMessage: "read README.md",
        readOnly: true,
        toolWorkspaceRoot: realWs,
        streamFn: (m, ctx) => {
          step += 1;
          if (step === 1) {
            return streamOne(makeAssistantToolCall(m, "p1", "read_file", { path: "README.md" }));
          }
          const toolMsg = ctx.messages.find((msg) => msg.role === "toolResult");
          if (toolMsg && toolMsg.role === "toolResult") {
            readOutput = toolMsg.content.map((b) => (b.type === "text" ? b.text : "")).join("");
          }
          return streamOne(makeAssistantText(m, "probe done"));
        },
      });
      await runtime.wait(ephBoard, { memberIds: [spawned.member_id], mode: "all", timeoutSeconds: 5 });
      expect(readOutput).toContain("ephemeral probe target");
      // Real workspace was NEVER polluted with .agent-team/
      expect(existsSync(join(realWs, ".agent-team"))).toBe(false);
    } finally {
      await runtime.close();
      await ephBoard.close();
    }
  });
});

describe("v0.5.0 M1 — Review Fix Regressions (F2, F5, F6)", () => {
  it("F2: continueMember grants exact extraTurns allowance instead of multiplying cumulative maxTurns", async () => {
    const home = makeTempDir("v050-f2-home-");
    const ws = makeTempDir("v050-f2-ws-");
    writeFileSync(join(ws, "hello.txt"), "hi\n", "utf8");
    writeModelsJson(home, {
      coder: {
        protocol: "openai-completions",
        baseUrl: "https://api.example.test/v1",
        apiKeyEnv: "TEST_KEY",
        modelId: "coder-1",
        allowedTools: ["read_file"],
      },
    });
    await setApprovalMode("workspace", "auto", ws, home);
    const board = new TaskBoard({ workspaceRoot: ws, boardId: "f2-board" });
    const runtime = new ExternalRuntime({
      policyText: "test",
      home,
      globalConfigPath: join(home, ".gemini", "config", "agent-team", "models.json"),
      env: { TEST_KEY: "sk-test-1234567890" },
    });

    try {
      let call = 0;
      const spawned = await runtime.spawn(board, {
        name: "worker",
        modelAlias: "coder",
        rolePrompt: "coder",
        initialMessage: "keep reading",
        maxTurns: 2,
        streamFn: (m) => {
          call += 1;
          return streamOne(makeAssistantToolCall(m, `read-${call}`, "read_file", { path: "hello.txt" }));
        },
      });
      await runtime.wait(board, { memberIds: [spawned.member_id], mode: "all", timeoutSeconds: 5 });
      const snap1 = await runtime.status(board, spawned.member_id);
      expect("turn_count" in snap1 && snap1.turn_count).toBe(2);
      expect("status" in snap1 && snap1.status).toBe("blocked");

      await runtime.continueMember(board, spawned.member_id, { extraTurns: 2, source: "leader" });
      await runtime.wait(board, { memberIds: [spawned.member_id], mode: "all", timeoutSeconds: 5 });
      const snap2 = await runtime.status(board, spawned.member_id);
      expect("turn_count" in snap2 && snap2.turn_count).toBe(4);
      expect("status" in snap2 && snap2.status).toBe("blocked");
    } finally {
      await runtime.close();
      await board.close();
    }
  });

  it("F5: enforces runtimePolicy.verifyMaxConsecutiveFailures on verify_cmd failures", async () => {
    const home = makeTempDir("v050-f5-home-");
    const ws = makeTempDir("v050-f5-ws-");
    writeModelsJson(home, {
      coder: {
        protocol: "openai-completions",
        baseUrl: "https://api.example.test/v1",
        apiKeyEnv: "TEST_KEY",
        modelId: "coder-1",
        allowedTools: ["read_file", "write_file"],
      },
    });
    await setApprovalMode("workspace", "auto", ws, home);
    await saveRuntimePolicyPatch({
      scope: "workspace",
      workspaceRoot: ws,
      home,
      patch: { verifyMaxConsecutiveFailures: 2 },
    });
    const board = new TaskBoard({ workspaceRoot: ws, boardId: "f5-board" });
    const task = await board.createTask({
      subject: "Failing verify",
      description: "Must block after 2 verify failures",
      verifyCmd: "node -e \"process.exit(1)\"",
    });
    await board.updateTask({
      taskId: task.id,
      expectedRevision: task.revision,
      action: "claim",
      caller: "ext:dev",
      callerRole: "member",
    });

    const runtime = new ExternalRuntime({
      policyText: "test",
      home,
      globalConfigPath: join(home, ".gemini", "config", "agent-team", "models.json"),
      env: { ...process.env, TEST_KEY: "sk-test-1234567890" },
    });
    try {
      let step = 0;
      const spawned = await runtime.spawn(board, {
        name: "dev",
        modelAlias: "coder",
        rolePrompt: "coder",
        initialMessage: "complete task",
        streamFn: (m) => {
          step += 1;
          if (step === 1) {
            return streamOne(makeAssistantToolCall(m, "c1", "team_task_update", {
              task_id: task.id,
              expected_revision: 2,
              action: "complete",
              output: "try 1",
            }));
          }
          if (step === 2) {
            return streamOne(makeAssistantToolCall(m, "c2", "team_task_update", {
              task_id: task.id,
              expected_revision: 3,
              action: "complete",
              output: "try 2",
            }));
          }
          return streamOne(makeAssistantText(m, "stopped after verify block"));
        },
      });
      await runtime.wait(board, { memberIds: [spawned.member_id], mode: "all", timeoutSeconds: 10 });
      const finalTask = await board.getTask({ taskId: task.id });
      expect(finalTask.status).toBe("blocked");
      expect(finalTask.verify_failures).toBe(2);
    } finally {
      await runtime.close();
      await board.close();
    }
  });

  it("F6: workspace can override global runtimePolicy back to default and deep-merges modelPolicies", async () => {
    const home = makeTempDir("v050-f6-home-");
    const ws = makeTempDir("v050-f6-ws-");

    await saveRuntimePolicyPatch({
      scope: "global",
      home,
      patch: { defaultMaxTurns: 80 },
      modelPolicies: {
        "fast-coder": { defaultMaxTurns: 90, continueTurnIncrement: 25 },
      },
    });
    await saveRuntimePolicyPatch({
      scope: "workspace",
      workspaceRoot: ws,
      home,
      patch: { defaultMaxTurns: RUNTIME_POLICY_DEFAULTS.defaultMaxTurns },
      modelPolicies: {
        "fast-coder": { compactionThresholdRatio: 0.75 },
      },
    });

    const effective = resolveRuntimePolicy({ workspaceRoot: ws, home });
    expect(effective.defaultMaxTurns).toBe(RUNTIME_POLICY_DEFAULTS.defaultMaxTurns);

    const settings = loadRuntimePolicySettings("workspace", ws, home);
    expect(settings.modelPolicies["fast-coder"]).toMatchObject({
      defaultMaxTurns: 90,
      continueTurnIncrement: 25,
      compactionThresholdRatio: 0.75,
    });
  });

  it("keeps a workspace alias pinned against an inherited provider rule", async () => {
    const home = makeTempDir();
    const workspaceRoot = makeTempDir();
    const target = { home, workspaceRoot, modelAlias: "probe", provider: "openai-completions" };
    const workspace = { scope: "workspace" as const, home, workspaceRoot };
    await saveRuntimePolicyPatch({
      scope: "global", home, modelPolicies: { [target.provider]: { continueTurnIncrement: 9 } },
    });
    expect(resolveRuntimePolicy(target).continueTurnIncrement).toBe(9);
    await saveRuntimePolicyPatch({
      ...workspace, modelPolicies: { probe: { continueTurnIncrement: RUNTIME_POLICY_DEFAULTS.continueTurnIncrement } },
    });
    await saveRuntimePolicyPatch({ ...workspace, patch: { verifyMaxConsecutiveFailures: 4 } });
    expect(resolveRuntimePolicy(target).continueTurnIncrement).toBe(RUNTIME_POLICY_DEFAULTS.continueTurnIncrement);
    await saveRuntimePolicyPatch({ ...workspace, modelPolicies: { probe: null } });
    expect(resolveRuntimePolicy(target).continueTurnIncrement).toBe(9);
  });

  it("preserves an alias equal to the global alias over a workspace provider", async () => {
    const home = makeTempDir();
    const workspaceRoot = makeTempDir();
    const target = { home, workspaceRoot, modelAlias: "probe", provider: "openai-completions" };
    const workspace = { scope: "workspace" as const, home, workspaceRoot };
    const probe = { defaultMaxTurns: 18 };
    await saveRuntimePolicyPatch({ scope: "global", home, modelPolicies: { probe } });
    await saveRuntimePolicyPatch({
      ...workspace, modelPolicies: { probe, [target.provider]: { defaultMaxTurns: 9 } },
    });
    expect(resolveRuntimePolicy(target).defaultMaxTurns).toBe(18);
    await saveRuntimePolicyPatch({ ...workspace, patch: { verifyMaxConsecutiveFailures: 4 } });
    expect(resolveRuntimePolicy(target).defaultMaxTurns).toBe(18);
    await saveRuntimePolicyPatch({ ...workspace, modelPolicies: { probe: null } });
    expect(resolveRuntimePolicy(target).defaultMaxTurns).toBe(9);
  });

  it("P2-06: normalizes modelPolicies against the inherited same-key rule in higher layers", async () => {
    const home = makeTempDir("v050-p206-home-");
    const ws = makeTempDir("v050-p206-ws-");

    // A global alias/provider rule wins over defaults. A workspace entry that pins the alias back to
    // the built-in value must survive the round trip instead of being stripped as "equal to defaults".
    await saveRuntimePolicyPatch({
      scope: "global",
      home,
      modelPolicies: {
        "fast-coder": { defaultMaxTurns: 9, continueTurnIncrement: 25 },
        "openai-completions": { continueTurnIncrement: 25 },
      },
    });
    await saveRuntimePolicyPatch({
      scope: "workspace",
      workspaceRoot: ws,
      home,
      modelPolicies: {
        "fast-coder": { defaultMaxTurns: RUNTIME_POLICY_DEFAULTS.defaultMaxTurns },
        "openai-completions": { continueTurnIncrement: RUNTIME_POLICY_DEFAULTS.continueTurnIncrement },
      },
    });

    const workspaceFile = JSON.parse(
      readFileSync(join(ws, ".agent-team", "runtime-policy.json"), "utf8"),
    ) as { modelPolicies?: Record<string, Record<string, number>> };
    expect(workspaceFile.modelPolicies?.["fast-coder"]?.defaultMaxTurns).toBe(RUNTIME_POLICY_DEFAULTS.defaultMaxTurns);
    expect(workspaceFile.modelPolicies?.["openai-completions"]?.continueTurnIncrement).toBe(
      RUNTIME_POLICY_DEFAULTS.continueTurnIncrement,
    );
    expect(resolveRuntimePolicy({ workspaceRoot: ws, home, modelAlias: "fast-coder" }).defaultMaxTurns).toBe(60);
    expect(resolveRuntimePolicy({ workspaceRoot: ws, home, provider: "openai-completions" }).continueTurnIncrement).toBe(30);

    // Deep merge keeps the pinned value while adding an unrelated field, and editing an unrelated base
    // field must not drop the pinned model entry.
    await saveRuntimePolicyPatch({
      scope: "workspace",
      workspaceRoot: ws,
      home,
      modelPolicies: { "fast-coder": { compactionThresholdRatio: 0.75 } },
    });
    await saveRuntimePolicyPatch({
      scope: "workspace",
      workspaceRoot: ws,
      home,
      patch: { verifyMaxConsecutiveFailures: 5 },
    });
    let settings = loadRuntimePolicySettings("workspace", ws, home);
    expect(settings.workspacePatch.modelPolicies?.["fast-coder"]).toMatchObject({
      defaultMaxTurns: 60,
      compactionThresholdRatio: 0.75,
    });
    expect(settings.workspacePatch.verifyMaxConsecutiveFailures).toBe(5);

    // A -> B -> A keeps the workspace alias pinned to the default at every step.
    await saveRuntimePolicyPatch({
      scope: "workspace",
      workspaceRoot: ws,
      home,
      modelPolicies: { "fast-coder": { defaultMaxTurns: 45 } },
    });
    expect(resolveRuntimePolicy({ workspaceRoot: ws, home, modelAlias: "fast-coder" }).defaultMaxTurns).toBe(45);
    await saveRuntimePolicyPatch({
      scope: "workspace",
      workspaceRoot: ws,
      home,
      modelPolicies: { "fast-coder": { defaultMaxTurns: RUNTIME_POLICY_DEFAULTS.defaultMaxTurns } },
    });
    settings = loadRuntimePolicySettings("workspace", ws, home);
    expect(settings.workspacePatch.modelPolicies?.["fast-coder"]?.defaultMaxTurns).toBe(60);
    expect(resolveRuntimePolicy({ workspaceRoot: ws, home, modelAlias: "fast-coder" }).defaultMaxTurns).toBe(60);

    // Without a higher-layer same-key rule an explicit built-in value is still stripped (patch-only).
    await saveRuntimePolicyPatch({
      scope: "workspace",
      workspaceRoot: ws,
      home,
      modelPolicies: { "plain-alias": { defaultMaxTurns: RUNTIME_POLICY_DEFAULTS.defaultMaxTurns } },
    });
    settings = loadRuntimePolicySettings("workspace", ws, home);
    expect(settings.workspacePatch.modelPolicies?.["plain-alias"]).toBeUndefined();
  });
});


describe("v0.5.0 M1 — Ephemeral spawn option validation", () => {
  it("keeps a scratch board until its last member is killed", async () => {
    const ws = makeTempDir();
    const board = new TaskBoard({ workspaceRoot: ws, boardId: "default" });
    const members = [{ member_id: "ext:probe", status: "running" }, { member_id: "ext:peer", status: "idle" }];
    let scratch = "";
    const runtime = {
      spawn: async (target: TaskBoard) => { scratch = target.workspaceRoot; return members[0]; },
      kill: async (target: TaskBoard, id: string) => {
        expect(target.workspaceRoot).toBe(scratch);
        const member = members.find((entry) => entry.member_id === id)!;
        member.status = "killed";
        return member;
      },
      status: async () => ({ members }),
    } as unknown as ExternalRuntime;
    const { dispatchMemberTool, closeEphemeralBoards } = registerMemberTools(ephemeralToolContext(ws, board, runtime));
    const signal = new AbortController().signal;
    try {
      const { board_id } = await dispatchMemberTool("team_external_spawn", {
        workspace_root: ws, ephemeral: true, model_alias: "probe", name: "probe", role_prompt: "probe", initial_message: "start",
      }, signal) as { board_id: string };
      expect(existsSync(scratch)).toBe(true);
      await dispatchMemberTool("team_external_kill", { board_id, member_id: "ext:probe" }, signal);
      expect(existsSync(scratch)).toBe(true);
      await dispatchMemberTool("team_external_kill", { board_id, member_id: "ext:peer" }, signal);
      expect(existsSync(scratch)).toBe(false);
    } finally {
      await closeEphemeralBoards();
      await board.close();
    }
  });

  it("rejects auto_claim, context_mode: fork and fork_from_member_id when ephemeral: true", async () => {
    const home = makeTempDir("v050-eph-args-home-");
    const ws = makeTempDir("v050-eph-args-ws-");
    writeModelsJson(home, {
      probe: {
        protocol: "openai-completions",
        baseUrl: "https://api.example.test/v1",
        apiKeyEnv: "TEST_KEY",
        modelId: "probe-1",
        allowedTools: ["read_file"],
      },
    });
    const approvalBoard = new TaskBoard({ workspaceRoot: ws, boardId: "default" });
    const runtime = new ExternalRuntime({
      policyText: "test",
      home,
      globalConfigPath: join(home, ".gemini", "config", "agent-team", "models.json"),
      env: { TEST_KEY: "test-value" },
    });
    const { dispatchMemberTool } = registerMemberTools(ephemeralToolContext(ws, approvalBoard, runtime));
    const signal = new AbortController().signal;
    const base = {
      workspace_root: ws, name: "probe", model_alias: "probe",
      role_prompt: "probe", initial_message: "probe", ephemeral: true,
    };
    const before = ephemeralScratchDirs();
    try {
      await expect(dispatchMemberTool("team_external_spawn", { ...base, auto_claim: true }, signal))
        .rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT", message: expect.stringContaining("ephemeral: true does not support auto_claim") });
      await expect(dispatchMemberTool("team_external_spawn", { ...base, context_mode: "fork" }, signal))
        .rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT", message: expect.stringContaining("ephemeral: true does not support context_mode") });
      await expect(dispatchMemberTool("team_external_spawn", { ...base, fork_from_member_id: "ext:other" }, signal))
        .rejects.toMatchObject({ code: "TEAM_INVALID_ARGUMENT", message: expect.stringContaining("ephemeral: true does not support fork_from_member_id") });
      // A refused spawn never leaves a scratch board behind.
      expect(ephemeralScratchDirs()).toEqual(before);
    } finally {
      await runtime.close();
      await approvalBoard.close();
    }
  });

  it("accepts explicit auto_claim: false and context_mode: fresh when ephemeral: true", async () => {
    const home = makeTempDir("v050-eph-ok-home-");
    const ws = makeTempDir("v050-eph-ok-ws-");
    writeModelsJson(home, {
      probe: {
        protocol: "openai-completions",
        baseUrl: "https://api.example.test/v1",
        apiKeyEnv: "TEST_KEY",
        modelId: "probe-1",
        allowedTools: ["read_file"],
      },
    });
    await setApprovalMode("workspace", "auto", ws, home);
    const approvalBoard = new TaskBoard({ workspaceRoot: ws, boardId: "default" });
    const runtime = new ExternalRuntime({
      policyText: "test",
      home,
      globalConfigPath: join(home, ".gemini", "config", "agent-team", "models.json"),
      env: { TEST_KEY: "test-value" },
      streamFn: (m) => streamOne(makeAssistantText(m, "probe done")),
    });
    const { dispatchMemberTool, closeEphemeralBoards } = registerMemberTools(ephemeralToolContext(ws, approvalBoard, runtime));
    const before = new Set(ephemeralScratchDirs());
    try {
      const spawned = await dispatchMemberTool("team_external_spawn", {
        workspace_root: ws, name: "probe", model_alias: "probe",
        role_prompt: "probe", initial_message: "probe",
        ephemeral: true, auto_claim: false, context_mode: "fresh",
      }, new AbortController().signal) as { member_id: string; board_id: string; ephemeral?: boolean };
      expect(spawned.ephemeral).toBe(true);
      expect(spawned.board_id).toMatch(/^ephemeral-[0-9a-f]{8}$/);
      const created = ephemeralScratchDirs().filter((name) => !before.has(name));
      expect(created).toHaveLength(1);
      await dispatchMemberTool("team_external_wait", {
        workspace_root: ws, board_id: spawned.board_id,
        member_ids: [spawned.member_id], mode: "all", timeout_seconds: 5,
      }, new AbortController().signal);
      await closeEphemeralBoards();
      await expect.poll(() => created.filter((name) => ephemeralScratchDirs().includes(name))).toEqual([]);
    } finally {
      await closeEphemeralBoards();
      await runtime.close();
      await approvalBoard.close();
    }
  });
});
