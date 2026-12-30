import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { ErrorCode, McpError, type CallToolResult, type Tool } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod/v4';
import { APPROVAL_MODES } from '../approval.js';
import { decideUiPlan, readApproval, reviewUiTask, saveApproval, uiPlanDecideArgs, uiTaskReviewArgs } from '../approval-actions.js';
import { generateBoardSummary, type BoardSummaryLiveMember } from '../board-summary.js';
import { archiveBoard, isBoardArchived, isTempWorkspacePath, pickPreferredBoard, readActiveWorkspace, recentBoards, rememberActiveWorkspace, rememberBoard, sameWorkspace, scanWorkspaceBoards, type AvailableBoard } from '../ui/board-recovery.js';
import type { TaskBoard } from '../task-board.js';
import { normalizeBoardId, TeamError } from '../types.js';
import { MAX_MODEL_ALIAS_LENGTH, WORKSPACE_TOOL_NAMES } from '../external/config.js';
import { PROVIDER_PROTOCOLS } from '../external/provider-presets.js';
import { memberCapability, replaceMemberContinuationEvidence, replaceMemberRuntimeEvidence, type MemberCapabilitySource } from '../external/member-capabilities.js';
import { REDACTED, type Redactor } from '../external/redaction-shapes.js';
import { wakeSidecarSettings } from '../wake-queue.js';
import type { DoctorFixActionId, DoctorReport } from '../doctor.js';
import { listRuntimeControlDescriptors } from '../runtime-control.js';
import {
  loadRuntimePolicySettings,
  resolveRuntimePolicy,
  RuntimePolicyPatchSchema,
  saveRuntimePolicyPatch,
  type RuntimePolicyPatch,
} from '../runtime-policy.js';
import { avatarUploadArgs, uiAvatarPng } from '../ui/avatar-upload-schema.js';
import {
  AVATAR_BINDING_KEY_PATTERN, AVATAR_KEY_PATTERN, AVATAR_PACK_ID_PATTERN, AVATAR_PACK_LIMITS,
  PLUGIN_VERSION, SNAPSHOT_IDLE_MAX_MS, UI_MIME_TYPE, UI_NAME, UI_REFRESH_MS, UI_RESOURCE_URI,
  type AvatarSettings, type UiNode, type UiSnapshotUnchanged,
} from '../ui/contract.js';
import { uiI18n } from '../ui/display-helpers.js';
import { boardFields, deferTool, externalMemberId, toolResult, validateExternal } from './shared.js';
import { readUiPreferences, saveUiPreferences, uiPreferencesSaveArgs } from '../ui/preferences.js';
import type { ToolContext } from './context.js';
import { opaqueViewToken, uiBoundArgs, uiResult, uiScopeArgs, uiTaskId, uiTextDescriptor, uiTextRedactor } from './ui-common.js';
import { controlTools, registerUiControls } from './ui-controls.js';

const MCP_UI_EXTENSION = 'io.modelcontextprotocol/ui';
const AGY_UI_EXTENSION = 'com.google.antigravity/ui';

const uiOpenArgs = z.strictObject(boardFields);
const taskListPage = z.strictObject({
  id: uiTaskId, revision: z.number().int().positive(), field: z.enum(["write_scopes", "blocked_by"]), offset: z.number().int().nonnegative(),
}).optional();
const planDetailPage = z.strictObject({ revision: z.number().int().positive(), offset: z.number().int().nonnegative() }).optional();
const snapshotPages = { task_list: taskListPage, plan_detail: planDetailPage };
const snapshotConditional = { since_version: z.string().min(1).max(128).optional() };
const uiSnapshotArgs = z.union([uiBoundArgs.extend({ ...snapshotPages, ...snapshotConditional }), uiOpenArgs.extend(snapshotConditional)]);
const uiBoardSummaryArgs = uiBoundArgs.extend({ format: z.enum(['handover', 'pr']).optional(), locale: z.enum(['zh-CN', 'en']).optional() });
const uiBootstrapArgs = z.strictObject({
  view_token: opaqueViewToken.optional(),
  conversation_id: z.string().max(64).optional(),
  include_archived: z.boolean().optional(),
  switch_workspace_root: z.string().min(1).max(4096).optional(),
});
const uiSelectBoardArgs = z.strictObject({
  workspace_root: z.string().min(1).max(4096), board_id: z.string().min(1).max(64),
  view_token: opaqueViewToken.optional(),
});
const uiApprovalSaveArgs = uiBoundArgs.extend({ scope: z.enum(['workspace', 'global']).default('global'), mode: z.enum(APPROVAL_MODES) });
const uiBoundPreferencesSaveArgs = uiBoundArgs.extend(uiPreferencesSaveArgs.shape);
const uiBoundPlanDecideArgs = uiBoundArgs.extend(uiPlanDecideArgs.shape);
const uiBoundTaskReviewArgs = uiBoundArgs.extend(uiTaskReviewArgs.shape);
const uiTranscriptArgs = uiBoundArgs.extend({
  member_id: externalMemberId, after_index: z.int().min(-1).optional(),
  before_index: z.int().min(0).max(1_000_000).optional(),
  tail: z.boolean().optional(),
  limit: z.int().min(1).max(100).optional(),
});
const uiTaskDiffArgs = uiBoundArgs.extend({
  task_id: uiTaskId, file_path: z.string().optional(), include_workspace_fallback: z.boolean().optional(),
});
const uiBoardArchiveArgs = uiBoundArgs.extend({
  archived: z.boolean().optional(),
  workspace_root: uiSelectBoardArgs.shape.workspace_root.optional(),
  board_id: uiSelectBoardArgs.shape.board_id.optional(),
});
const uiBoardDeleteArgs = uiBoundArgs.extend({
  workspace_root: uiSelectBoardArgs.shape.workspace_root,
  board_id: uiSelectBoardArgs.shape.board_id,
  confirm_board_id: z.string().min(1).max(64),
});
const uiAvatarPackId = z.string().regex(AVATAR_PACK_ID_PATTERN);
const uiAvatarKey = z.string().regex(AVATAR_KEY_PATTERN);
const uiAvatarPackScope = z.enum(['builtin', 'global', 'workspace']);
const uiAvatarCursor = z.int().min(0).max(AVATAR_PACK_LIMITS.pageCursorMax).optional();
const uiAvatarPlaneArgs = uiBoundArgs.extend({ cursor: uiAvatarCursor });
const uiAvatarPackArgs = uiBoundArgs.extend({ pack_id: uiAvatarPackId, pack_scope: uiAvatarPackScope.optional(), cursor: uiAvatarCursor });
const uiAvatarBindingArgs = uiScopeArgs.extend({
  active_pack_id: uiAvatarPackId.nullable(),
  bindings: z.record(z.string().max(AVATAR_PACK_LIMITS.bindingKeyChars).regex(AVATAR_BINDING_KEY_PATTERN), uiAvatarKey.nullable())
    .refine((bindings) => Object.keys(bindings).length <= AVATAR_PACK_LIMITS.bindingPatchEntries),
});
export const uiAvatarUploadArgs = uiBoundArgs.extend(avatarUploadArgs.shape);
const uiAvatarPortraitArgs = uiBoundArgs.extend({ pack_id: uiAvatarPackId, avatar_key: uiAvatarKey });
const uiAvatarPackDeleteArgs = uiScopeArgs.extend({ pack_id: uiAvatarPackId });
const uiAvatarImportBeginArgs = uiScopeArgs.extend({
  // Archive metadata may contain extensions; the importer emits only allowed fields.
  manifest: z.looseObject({ schemaVersion: z.literal(2), id: uiAvatarPackId, avatars: z.record(uiAvatarKey, z.unknown()) }),
  overwrite: z.boolean().optional(),
});
const uiAvatarImportHandleArgs = uiScopeArgs.extend({ import_id: z.string().regex(/^[a-f0-9]{32}$/u) });
const uiAvatarImportFilesArgs = uiAvatarImportHandleArgs.extend({
  files: z.array(z.strictObject({ name: z.string().min(1).max(128), png: uiAvatarPng })).min(1).max(127),
});
const uiAvatarImportCommitArgs = uiAvatarImportHandleArgs.extend({ activate: z.boolean().optional() });

const uiSettingsId = z.string().min(1).max(64);
const uiSettingsDeleteArgs = uiScopeArgs.extend({ id: uiSettingsId });
const uiWriteOnlyKey = z.string().max(4096).optional();
const uiKeyEnv = z.string().max(128).optional();
const priceRate = z.number().min(0).max(100_000).optional();
const uiModelDraft = z.strictObject({
  id: uiSettingsId, displayName: z.string().min(1).max(128),
  protocol: z.enum(PROVIDER_PROTOCOLS),
  baseUrl: z.string().min(1).max(4096), apiKeyEnv: uiKeyEnv, apiKey: uiWriteOnlyKey,
  clearKey: z.boolean().optional(), presetId: uiSettingsId.optional(),
  models: z.array(z.strictObject({
    id: z.string().min(1).max(200), alias: z.string().max(MAX_MODEL_ALIAS_LENGTH).optional(),
    contextWindow: z.int().min(1).max(10_000_000).optional(), maxTokens: z.int().min(1).max(1_000_000).optional(),
    reasoningEffort: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).optional(),
    maxTurns: z.int().min(1).max(1_000).optional(), allowedTools: z.array(z.enum(WORKSPACE_TOOL_NAMES)).max(WORKSPACE_TOOL_NAMES.length).optional(),
    pricing: z.strictObject({ input: priceRate, output: priceRate, cacheRead: priceRate, cacheWrite: priceRate }).optional(),
  })).max(64).optional(),
});
const uiModelDraftArgs = uiScopeArgs.extend({ draft: uiModelDraft });
const uiWebKind = z.enum(['search', 'fetch']);
const uiWebDraft = z.strictObject({
  kind: uiWebKind, id: uiSettingsId, displayName: z.string().min(1).max(128),
  endpoint: z.string().min(1).max(4096), method: z.enum(['GET', 'POST']),
  authType: z.enum(['bearer', 'header', 'query', 'none']), authName: z.string().max(128).optional(),
  apiKeyEnv: uiKeyEnv, apiKey: uiWriteOnlyKey, clearKey: z.boolean().optional(), enabled: z.boolean().optional(),
  reuseDeepSeekKey: z.boolean().optional(), requestTemplate: z.string().max(16_384).optional(),
  resultsPath: z.string().max(256).optional(), titleField: z.string().max(256).optional(), urlField: z.string().max(256).optional(),
  snippetField: z.string().max(256).optional(), publishedField: z.string().max(256).optional(), contentPath: z.string().max(256).optional(),
});
const uiWebSaveArgs = uiScopeArgs.extend({ change: z.strictObject({
  provider: uiWebDraft.optional(),
  routes: z.strictObject({
    search: uiSettingsId.optional(),
    fetch: uiSettingsId.optional(),
    fallback: z.boolean().optional(),
    allowProxyFakeIpWebFetch: z.boolean().optional(),
  }).optional(),
}) });
const uiWebDeleteArgs = uiSettingsDeleteArgs.extend({ kind: uiWebKind });
const uiWebDraftArgs = uiScopeArgs.extend({ draft: uiWebDraft });
const uiRuntimePolicySaveArgs = uiScopeArgs.extend({
  patch: RuntimePolicyPatchSchema.optional(),
  modelPolicies: z.record(z.string().min(1).max(128), RuntimePolicyPatchSchema.nullable()).optional(),
  reset: z.boolean().optional(),
});
const uiDoctorFixArgs = uiBoundArgs.extend({
  action: z.enum(['enable_sidecar', 'clean_stale_recent_boards', 'enable_proxy_fake_ip_web_fetch']),
});

const appOnly = { ui: { resourceUri: UI_RESOURCE_URI, visibility: ['app'] } };
const appTool = (name: string, description: string, schema: z.ZodObject, readOnly = false) =>
  deferTool(name, description, schema, readOnly, appOnly);
export const uiTools: Tool[] = [
  deferTool('team_ui_open', 'Open the approved board in Antigravity, or restore an existing board when launched without arguments.', uiOpenArgs, true, {
    ui: { resourceUri: UI_RESOURCE_URI, visibility: ['model'] },
    [AGY_UI_EXTENSION]: { entrypoints: [{ type: 'aux_pane', title: UI_NAME }, { type: 'global', title: UI_NAME }] },
  }),
  appTool('team_ui_get_snapshot', 'Board snapshot: CLI uses workspace/board, app uses view token and may send its last snapshot version.',
     z.strictObject({ ...boardFields, view_token: opaqueViewToken.optional(), ...snapshotPages, ...snapshotConditional }), true),
  appTool('team_ui_board_summary', 'Read a redacted Markdown handover or PR summary of the bound board.', uiBoardSummaryArgs, true),
  appTool('team_ui_bootstrap', 'Discover boards and restore the app view.', uiBootstrapArgs, true),
  appTool('team_ui_select_board', 'Select an available board and issue a view token.', uiSelectBoardArgs),
  appTool('team_ui_approval_get', 'Read effective and saved approval modes.', uiBoundArgs, true),
  appTool('team_ui_approval_save', 'Save scoped approval mode.', uiApprovalSaveArgs),
  appTool('team_ui_preferences_get', 'Read global UI preferences.', uiBoundArgs, true),
  appTool('team_ui_preferences_save', 'Save the global UI language preference.', uiBoundPreferencesSaveArgs),
  appTool('team_ui_plan_decide', 'Decide an exact draft revision from the bound board UI.', uiBoundPlanDecideArgs),
  appTool('team_ui_task_review', 'Record a verdict for an eligible task revision from the bound board UI.', uiBoundTaskReviewArgs),
  appTool('team_ui_get_avatars', 'Load active avatar page.', uiAvatarPlaneArgs, true),
  appTool('team_ui_avatar_settings_get', 'List packs, selections and models.', uiBoundArgs, true),
  appTool('team_ui_avatar_pack_get', 'Preview one avatar pack page.', uiAvatarPackArgs, true),
  appTool('team_ui_avatar_bindings_save', 'Select a scoped pack and patch bindings.', uiAvatarBindingArgs),
  appTool('team_ui_avatar_upload', 'Import a PNG avatar and optional state sheets.', uiAvatarUploadArgs),
  appTool('team_ui_avatar_portrait_get', 'Load the active portrait PNG.', uiAvatarPortraitArgs, true),
  appTool('team_ui_avatar_import_begin', 'Validate manifest and begin scoped import.', uiAvatarImportBeginArgs),
  appTool('team_ui_avatar_import_files', 'Stage import PNGs.', uiAvatarImportFilesArgs),
  appTool('team_ui_avatar_import_commit', 'Publish completed import; optionally activate.', uiAvatarImportCommitArgs),
  appTool('team_ui_avatar_import_abort', 'Discard staged import.', uiAvatarImportHandleArgs),
  appTool('team_ui_avatar_pack_delete', 'Delete a writable scoped pack.', uiAvatarPackDeleteArgs),
  appTool('team_ui_member_transcript', 'Read a redacted member transcript page.', uiTranscriptArgs, true),
  appTool('team_ui_models_list', 'List scoped models without credentials.', uiScopeArgs, true),
  appTool('team_ui_models_fetch', 'Fetch provider catalog.', uiModelDraftArgs),
  appTool('team_ui_models_save', 'Save provider and models.', uiModelDraftArgs),
  appTool('team_ui_models_delete', 'Remove provider and aliases.', uiSettingsDeleteArgs),
  appTool('team_ui_models_test', 'Test provider without saving.', uiModelDraftArgs),
  appTool('team_ui_web_config_get', 'List web settings without credentials.', uiScopeArgs, true),
  appTool('team_ui_web_config_save', 'Save web provider or routes.', uiWebSaveArgs),
  appTool('team_ui_web_config_delete', 'Remove web provider override.', uiWebDeleteArgs),
  appTool('team_ui_web_config_test', 'Test web provider without saving.', uiWebDraftArgs),
  appTool('team_ui_sidecar_enable', 'Enable team-wake Sidecar; preserve other settings.', uiBoundArgs),
  appTool('team_ui_task_diff', 'Read scoped task diff; workspace fallback requires opt-in.', uiTaskDiffArgs, true),
  appTool('team_ui_board_archive', 'Archive or restore board without deleting data.', uiBoardArchiveArgs),
  appTool('team_ui_board_delete', 'Permanently delete an archived, inactive board after explicit confirmation.', uiBoardDeleteArgs),
  appTool('team_ui_boards_cleanup', 'Archive completed inactive boards in this workspace.', uiBoundArgs),
  appTool('team_ui_runtime_policy_get', 'Read scoped and effective runtime policy.', uiScopeArgs, true),
  appTool('team_ui_runtime_policy_save', 'Patch or reset scoped runtime policy.', uiRuntimePolicySaveArgs),
  appTool('team_ui_doctor', 'Check environment health (read-only).', uiBoundArgs, true),
  appTool('team_ui_doctor_fix', 'Apply one explicit doctor fix.', uiDoctorFixArgs),
  ...controlTools.map((tool): Tool => {
    // Copy the control description without spreading (which would read its schema).
    let input: Tool['inputSchema'] | undefined;
    return {
      name: tool.name, description: tool.description,
      get inputSchema() { return input ??= tool.inputSchema; },
      set inputSchema(replacement) { input = replacement; },
      annotations: tool.annotations, _meta: appOnly,
    };
  }),
];
const controlNames = new Set(controlTools.map(({ name }) => name));
export const providerProbeTools = new Set(['team_ui_models_fetch', 'team_ui_models_test', 'team_ui_web_config_test']);

interface SnapshotObservation {
  version: string;
  evidence: string;
  observedAt: number;
  expiresAt: number;
}

interface ViewSession { board: TaskBoard; expiresAt: number; snapshot?: SnapshotObservation }
const MAX_VIEWS = 32;
const VIEW_TTL_MS = 30 * 60_000;
const MAX_APP_ASSET_BYTES = 800 * 1024;

interface WorkspaceOption {
  workspace_root: string;
  label: string;
}

function workspaceLabelOf(root: string): string {
  const cleaned = root.replace(/[\\/]+$/u, '');
  const base = basename(cleaned);
  return base || cleaned || root;
}

function boardSelection(
  board: TaskBoard,
  boards: AvailableBoard[],
  token: string,
  workspaces?: WorkspaceOption[],
  activeWorkspaceRoot?: string,
): CallToolResult {
  const extra = {
    ...(activeWorkspaceRoot === undefined ? {} : { active_workspace_root: activeWorkspaceRoot }),
    ...(workspaces && workspaces.length >= 2 ? { workspaces } : {}),
  };
  return uiResult(
    { board_id: board.boardId, workspace_root: board.workspaceRoot, boards, ...extra },
    { token },
  );
}

function boundedAvatarResult(body: Record<string, unknown>): CallToolResult {
  if (Buffer.byteLength(JSON.stringify(body)) > MAX_APP_ASSET_BYTES) {
    throw new TeamError('TEAM_INVALID_ARGUMENT', 'The local avatar response is too large. Reduce its image or frame sizes.');
  }
  return uiResult(body);
}

function doctorReportText(report: DoctorReport, redact: Redactor) {
  const { overall, duration_ms, runtime_connected } = report;
  return { overall, duration_ms, runtime_connected, checks: report.checks.map(check => ({
    id: check.id, status: check.status, title: redact(check.title),
    title_i18n: uiTextDescriptor(check.title_i18n, redact),
    ...(check.id === 'network_proxy' && check.status === 'error' ? {
      // This branch wraps a thrown config error, not a curated diagnostic.
      summary: 'Unable to read the Web configuration safely.',
      summary_i18n: uiI18n('backend.doctor.summary.webConfigFailed', { detail: REDACTED }),
    } : {
      summary: redact(check.summary), summary_i18n: uiTextDescriptor(check.summary_i18n, redact),
      summary_i18n_parts: check.summary_i18n_parts?.map(part => uiTextDescriptor(part, redact)),
    }),
    ...(check.fix_action && { fix_action: {
      id: check.fix_action.id, label: redact(check.fix_action.label),
      label_i18n: uiTextDescriptor(check.fix_action.label_i18n, redact),
    } }),
  })) };
}

export const htmlResource = { uri: UI_RESOURCE_URI, name: UI_NAME, mimeType: UI_MIME_TYPE };
const MAX_APP_DOCUMENT_BYTES = 10 * 1024 * 1024;

export async function readUiResource() {
  const uiDirectory = resolve(__dirname, '../ui');
  const htmlPath = resolve(uiDirectory, 'task-board.html');
  try {
    const directory = await lstat(uiDirectory);
    const initial = await lstat(htmlPath);
    if (!directory.isDirectory() || directory.isSymbolicLink() || !initial.isFile() || initial.nlink !== 1 || initial.size > MAX_APP_DOCUMENT_BYTES) {
      throw new Error('invalid html');
    }
    const flags = constants.O_RDONLY | (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const file = await open(htmlPath, flags);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.nlink !== 1 || info.dev !== initial.dev || info.ino !== initial.ino || info.size !== initial.size) {
        throw new Error('invalid html');
      }
      const data = Buffer.alloc(info.size);
      let offset = 0;
      while (offset < data.length) {
        const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
        if (bytesRead === 0) throw new Error('invalid html');
        offset += bytesRead;
      }
      const final = await file.stat();
      if (final.size !== info.size || final.mtimeMs !== info.mtimeMs) throw new Error('invalid html');
      return { contents: [{ ...htmlResource, text: data.toString('utf8'), _meta: { ui: { csp: {} } } }] };
    } finally {
      await file.close();
    }
  } catch {
    throw new McpError(ErrorCode.InternalError, 'The packaged task board view is unavailable. Rebuild or reinstall the plugin.');
  }
}

/** Replaces live-member fields on a node; a missing or different generation never matches. */
export function applyLiveMemberCapabilities(node: UiNode, member: MemberCapabilitySource): boolean {
  const createdAt = node.created_at === undefined ? Number.NaN : Date.parse(node.created_at);
  if (!Number.isFinite(createdAt) || createdAt !== member.created_at) return false;
  const capabilities = memberCapability(member);
  node.can_message = capabilities.can_message;
  node.can_continue = capabilities.can_continue;
  node.can_switch_model = capabilities.can_switch_model;
  node.can_kill = capabilities.can_kill;
  node.can_resume = capabilities.can_resume;
  if (capabilities.read_only === undefined) delete node.read_only;
  else node.read_only = capabilities.read_only;
  if (capabilities.continue_turn_increment === undefined) delete node.continue_turn_increment;
  else node.continue_turn_increment = capabilities.continue_turn_increment;
  if (capabilities.turns_used === undefined) delete node.turns_used;
  else node.turns_used = capabilities.turns_used;
  if (capabilities.max_turns === undefined) delete node.max_turns;
  else node.max_turns = capabilities.max_turns;
  replaceMemberContinuationEvidence(node, capabilities);
  replaceMemberRuntimeEvidence(node, capabilities);
  if (capabilities.budget_exhausted === undefined) delete node.budget_exhausted;
  else node.budget_exhausted = [...capabilities.budget_exhausted];
  if (capabilities.block_reason === undefined) delete node.block_reason;
  else node.block_reason = capabilities.block_reason;
  return true;
}

export function registerUiTools(context: ToolContext) {
  const { server, appWorkspace, hostRoots, stateDir, boardFor, assertActive, externalRuntime } = context;
  const viewerSessions = new Map<string, ViewSession>();
  const deletingViews = new Set<string>();
  const viewBoardKey = (root: string, id: string) => process.platform === 'win32'
    ? `${root.toLowerCase()}\0${id.toLowerCase()}` : `${root}\0${id}`;
  function assertViewAvailable(board: TaskBoard): void {
    if (deletingViews.has(viewBoardKey(board.workspaceRoot, board.boardId))) {
      throw new TeamError('TEAM_CONFLICT', 'The board is being deleted.');
    }
  }
  const { dispatchUiControl, handleRuntimeControlTool } = registerUiControls(context, requireView);

  function hasUiHost(): boolean {
    const extensions = server.getClientCapabilities()?.extensions;
    return extensions?.[MCP_UI_EXTENSION] !== undefined || extensions?.[AGY_UI_EXTENSION] !== undefined;
  }

  function openView(board: TaskBoard): string {
    assertViewAvailable(board);
    const now = Date.now();
    for (const [token, session] of viewerSessions) {
      if (session.expiresAt <= now) viewerSessions.delete(token);
    }
    while (viewerSessions.size >= MAX_VIEWS) {
      const oldest = viewerSessions.keys().next().value;
      if (oldest === undefined) break;
      viewerSessions.delete(oldest);
    }
    const token = randomBytes(32).toString('base64url');
    viewerSessions.set(token, { board, expiresAt: now + VIEW_TTL_MS });
    return token;
  }

  function requireViewSession(token: string): ViewSession {
    const session = viewerSessions.get(token);
    const now = Date.now();
    if (!hasUiHost() || !session || session.expiresAt <= now) {
      viewerSessions.delete(token);
      throw new TeamError('TEAM_UI_VIEW_EXPIRED', 'This view has expired or cannot be used here. Reopen the board.');
    }
    assertViewAvailable(session.board);
    // Touch the entry in LRU order; closing a pane does not send teardown.
    viewerSessions.delete(token);
    session.expiresAt = now + VIEW_TTL_MS;
    viewerSessions.set(token, session);
    return session;
  }

  function requireView(token: string): TaskBoard {
    return requireViewSession(token).board;
  }

  type SnapshotModule = typeof import('../ui/snapshot.js');
  async function makeUiSnapshot(board: TaskBoard, withActions: boolean,
    prepared?: Awaited<ReturnType<SnapshotModule['prepareUiSnapshot']>>,
    observation?: Parameters<SnapshotModule['buildUiSnapshot']>[3],
    policy?: ReturnType<typeof resolveRuntimePolicy>,
  ) {
    const { buildUiSnapshot } = await import('../ui/snapshot.js');
    const snapshot = await buildUiSnapshot(board, context.providerEnv, prepared, observation);
    policy ??= resolveRuntimePolicy({ workspaceRoot: board.workspaceRoot });
    snapshot.runtime_connected = false;
    snapshot.continue_turn_increment = policy.continueTurnIncrement;
    if (!withActions || context.currentRuntime === undefined) return snapshot;
    // Persisted activity can outlive the server. Never show a no-longer-live action.
    try {
      const runtime = await context.currentRuntime;
      const live = await runtime.status(board);
      if ('members' in live) {
        snapshot.runtime_connected = true;
        const statuses = new Map(live.members.map((member) => [member.member_id, member]));
        for (const node of snapshot.nodes) {
          if (node.kind !== 'external') continue;
          const member = statuses.get(node.id);
          if (!member || !applyLiveMemberCapabilities(node, member)) continue;
        }
      }
    } catch { /* Stale activity stays read-only. */ }
    return snapshot;
  }

  async function snapshotForApp(session: ViewSession, since: string | undefined, signal: AbortSignal) {
    const { board } = session;
    const { prepareUiSnapshot } = await import('../ui/snapshot.js');
    let uncertain = false;
    const doubt = () => { uncertain = true; };
    const policy = resolveRuntimePolicy({ workspaceRoot: board.workspaceRoot, onLayerReadError: doubt });
    const [prepared, marker, journal] = await Promise.all([
      prepareUiSnapshot(board, context.providerEnv),
      isBoardArchived(board.workspaceRoot, stateDir, board.boardId, doubt).catch(() => { doubt(); return null; }),
      board.readSnapshotRevision?.().catch(() => { doubt(); return undefined; }),
    ]);
    const configuredRoot = process.env.AGENT_TEAM_WORKSPACE_ROOT;
    const activeHint = configuredRoot === undefined ? readActiveWorkspace(undefined, doubt) : null;
    const activeHintWorkspace = activeHint ? appWorkspace(activeHint.workspace_root) : undefined;
    if (activeHint && activeHintWorkspace === undefined) doubt();
    let workspaceChanged = false;
    if (activeHintWorkspace !== undefined && !sameWorkspace(activeHintWorkspace, board.workspaceRoot)) {
      const hostScope = await hostRoots(signal);
      if (hostScope.kind === 'unavailable') doubt();
      workspaceChanged = hostScope.kind === 'rootless';
    }
    assertActive(signal);
    const evidence = uncertain || workspaceChanged || journal === undefined || prepared.version === undefined
      ? undefined : JSON.stringify([journal, prepared.version, marker, policy, configuredRoot, activeHintWorkspace]);
    const previous = session.snapshot;
    const now = Date.now();
    const nextRefreshMs = (expiresAt: number, at: number) => Math.max(0, Math.min(SNAPSHOT_IDLE_MAX_MS, expiresAt - at));
    if (since !== undefined && previous?.version === since && evidence !== undefined && evidence === previous.evidence
      && context.currentRuntime === undefined && prepared.now >= previous.observedAt && now >= prepared.now
      && Math.min(previous.expiresAt, prepared.expiresAt) - now > UI_REFRESH_MS) {
      const result: UiSnapshotUnchanged = { unchanged: true, version: previous.version,
        nextRefreshMs: nextRefreshMs(Math.min(previous.expiresAt, prepared.expiresAt), now) };
      return uiResult({ ...result });
    }

    const observation = { expiresAt: Infinity, mayHaveLiveReview: false };
    const snapshot = await makeUiSnapshot(board, true, prepared, observation, policy);
    // Bracket the projection with the journal fence. A concurrent append must
    // not associate the full payload with an older proof on the next poll.
    let version: string | undefined;
    session.snapshot = undefined;
    if (evidence !== undefined && !observation.mayHaveLiveReview && context.currentRuntime === undefined
      && await board.readSnapshotRevision().catch(() => undefined) === journal) {
      const observedAt = Date.now();
      if (observedAt >= prepared.now && observation.expiresAt > observedAt && context.currentRuntime === undefined) {
        version = randomBytes(18).toString('base64url');
        session.snapshot = { version, evidence, observedAt: prepared.now, expiresAt: observation.expiresAt };
      }
    }
    assertActive(signal);
    return uiResult({ ...snapshot, archived: marker?.archived === true, ...(workspaceChanged ? { workspace_changed: true } : {}),
      ...(version === undefined ? {} : { version }), nextRefreshMs: nextRefreshMs(observation.expiresAt, Date.now()) });
  }

  async function availableBoards(
    signal: AbortSignal,
    bound?: TaskBoard,
    options: { includeArchived?: boolean; conversationId?: string; switchWorkspaceRoot?: string } = {},
  ): Promise<{
    boards: AvailableBoard[]; preferred?: AvailableBoard; recommended?: AvailableBoard;
    activeWorkspaceRoot?: string; workspaces: WorkspaceOption[]; boundInScope: boolean;
  }> {
    const configured = process.env.AGENT_TEAM_WORKSPACE_ROOT;
    const scope = configured === undefined ? await hostRoots(signal) : { kind: 'scoped', roots: [configured] } as const;
    if (scope.kind === 'unavailable') return { boards: [], workspaces: [], boundInScope: false };
    const rootlessHost = scope.kind === 'rootless';
    let boundInScope = rootlessHost;
    const { switchWorkspaceRoot } = options;
    const recent = recentBoards();
    const scanOptions = { includeArchived: options.includeArchived === true };
    const roots: string[] = [];
    let activeWorkspaceRoot: string | undefined;
    let scopedWorkspaceRoot: string | undefined;
    let knownWorkspaceRoots: string[] = [];

    if (scope.kind === 'scoped') {
      for (const candidate of scope.roots) {
        const workspace = appWorkspace(candidate);
        if (workspace === undefined || roots.some((root) => sameWorkspace(root, workspace))) continue;
        // A valid view can prioritize its root, but never add an unadvertised one.
        if (bound && sameWorkspace(workspace, bound.workspaceRoot)) {
          boundInScope = true;
          roots.unshift(workspace);
        } else if (roots.length < 10) {
          roots.push(workspace);
        }
        if (roots.length >= 10 && (!bound || boundInScope)) {
          roots.length = 10;
          break;
        }
      }
      // Honor an explicit request (workspace switch) or the remembered active
      // workspace when it belongs to an approved root; otherwise keep roots[0].
      const workspaceHint = switchWorkspaceRoot ?? readActiveWorkspace()?.workspace_root;
      const matchedRoot = workspaceHint === undefined ? undefined : roots.find((root) => sameWorkspace(root, workspaceHint));
      activeWorkspaceRoot = matchedRoot ?? roots[0];
      scopedWorkspaceRoot = matchedRoot;
      knownWorkspaceRoots = [...roots];
    } else {
      // Strict per-project isolation for rootless hosts (e.g., Antigravity Aux Pane):
      // resolve ONE active project workspace and never mix boards from other projects.
      let descriptors: ReturnType<typeof listRuntimeControlDescriptors> = [];
      try { descriptors = listRuntimeControlDescriptors(); } catch { descriptors = []; }
      const activeHint = readActiveWorkspace();
      const nonTempCandidates: string[] = [];
      const tempCandidates: string[] = [];
      const addCandidate = (raw: string | undefined) => {
        if (!raw) return;
        const workspace = appWorkspace(raw);
        if (workspace === undefined) return;
        const bucket = isTempWorkspacePath(workspace) ? tempCandidates : nonTempCandidates;
        if (!bucket.some((known) => sameWorkspace(known, workspace))) bucket.push(workspace);
      };
      addCandidate(activeHint?.workspace_root);
      addCandidate(bound?.workspaceRoot);
      for (const desc of descriptors) addCandidate(desc.workspaceRoot);
      for (const item of recent) addCandidate(item.workspace_root);
      addCandidate(process.cwd());
      const ordered = nonTempCandidates.length > 0 ? nonTempCandidates : tempCandidates;
      knownWorkspaceRoots = ordered.slice(0, 10);
      const target = switchWorkspaceRoot === undefined ? undefined
        : knownWorkspaceRoots.find((root) => sameWorkspace(root, switchWorkspaceRoot));
      activeWorkspaceRoot = target ?? knownWorkspaceRoots[0];
      if (activeWorkspaceRoot !== undefined) roots.push(activeWorkspaceRoot);
    }

    const workspaces: WorkspaceOption[] = knownWorkspaceRoots.map((root) => ({
      workspace_root: root,
      label: workspaceLabelOf(root),
    }));

    const choices: AvailableBoard[] = [];
    for (const root of roots) {
      if (signal.aborted) break;
      choices.push(...await scanWorkspaceBoards(root, stateDir, signal, scanOptions));
    }
    const matches = (choice: AvailableBoard, root: string, id: string) =>
      sameWorkspace(choice.workspace_root, root) && sameWorkspace(choice.board_id, id);
    const keepBound = switchWorkspaceRoot === undefined && boundInScope && bound !== undefined
      && (activeWorkspaceRoot === undefined || sameWorkspace(bound.workspaceRoot, activeWorkspaceRoot) || !rootlessHost);
    if (bound && keepBound && !choices.some((choice) => matches(choice, bound.workspaceRoot, bound.boardId))) {
      const marker = await isBoardArchived(bound.workspaceRoot, stateDir, bound.boardId).catch(() => null);
      choices.unshift({ workspace_root: bound.workspaceRoot, board_id: bound.boardId, task_count: 0, updated_at: new Date(0).toISOString(),
        ...(marker?.archived ? { archived: true } : {}) });
    }
    assertActive(signal);
    const scopedRecent = activeWorkspaceRoot === undefined
      ? recent
      : recent.filter((item) => sameWorkspace(item.workspace_root, activeWorkspaceRoot));
    const pool = scopedWorkspaceRoot === undefined
      ? choices
      : choices.filter((choice) => sameWorkspace(choice.workspace_root, scopedWorkspaceRoot));
    const recommended = pickPreferredBoard(pool, { conversationId: options.conversationId, recent: scopedRecent });
    const boundChoice = bound && keepBound
      ? choices.find((choice) => matches(choice, bound.workspaceRoot, bound.boardId)) : undefined;
    const preferred = bound && !boundInScope && switchWorkspaceRoot === undefined ? undefined : boundChoice ?? recommended;
    const displayed = choices.slice(0, 256);
    if (preferred && !displayed.includes(preferred)) displayed[displayed.length - 1] = preferred;
    return { boards: displayed, preferred, recommended, activeWorkspaceRoot, workspaces, boundInScope };
  }

  async function restoreDiscoveredView(
    { boards, preferred, activeWorkspaceRoot, workspaces }: Awaited<ReturnType<typeof availableBoards>>,
    signal: AbortSignal,
    output: 'app' | 'compact' = 'app',
  ): Promise<CallToolResult> {
    if (!preferred) {
      const wsExtra = workspaces.length >= 2 ? { workspaces } : {};
      const selection = { needs_selection: true };
      return uiResult(output === 'compact' ? selection : { boards, ...selection, ...wsExtra });
    }
    const board = await boardFor(preferred, signal);
    assertActive(signal);
    const token = openView(board);
    // team_ui_open is model-visible; leave workspace and menu data app-only.
    return output === 'compact' ? uiResult({ board_id: board.boardId }, { token })
      : boardSelection(board, boards, token, workspaces, activeWorkspaceRoot);
  }

  // Selection and archive must resolve the exact same set of workspace/board pairs.
  async function menuTarget(signal: AbortSignal, bound: TaskBoard | undefined, root: string, id: string) {
    const boardId = normalizeBoardId(id);
    const { boards, workspaces } = await availableBoards(signal, bound, { includeArchived: true, switchWorkspaceRoot: root });
    const option = boards.find((choice) =>
      sameWorkspace(choice.workspace_root, root) && sameWorkspace(choice.board_id, boardId));
    if (!option) throw new TeamError('TEAM_UNAUTHORIZED', 'This board is unavailable in the current app.');
    return { option, boards, workspaces };
  }

  function requireAppHost(): void {
    if (!hasUiHost()) throw new TeamError('TEAM_UNAUTHORIZED', 'This operation is available in the Agent Team app.');
  }

  async function dispatchConnectionSettings(name: string, rawArgs: unknown, signal: AbortSignal): Promise<CallToolResult> {
    requireAppHost();
    // Validate the app capability before importing provider code or consulting storage.
    const bound = validateExternal(uiBoundArgs.loose(), rawArgs);
    const board = requireView(bound.view_token);
    const ctx = { workspaceRoot: board.workspaceRoot, env: context.providerEnv };
    const modelPrefix = 'team_ui_models_';
    const webPrefix = 'team_ui_web_config_';
    let result: Record<string, unknown>;
    if (name.startsWith(modelPrefix)) {
      const providers = await import('../external/provider-settings.js');
      signal.throwIfAborted();
      switch (name.slice(modelPrefix.length)) {
        case 'list': {
          const { scope } = validateExternal(uiScopeArgs, rawArgs);
          result = { ...await providers.listModelProviders(ctx, scope) };
          break;
        }
        case 'save': {
          const { scope, draft } = validateExternal(uiModelDraftArgs, rawArgs);
          result = { ...await providers.saveModelProvider(ctx, scope, draft) };
          break;
        }
        case 'delete': {
          const { scope, id } = validateExternal(uiSettingsDeleteArgs, rawArgs);
          result = { ...await providers.deleteModelProvider(ctx, scope, id) };
          break;
        }
        case 'fetch': {
          const { scope, draft } = validateExternal(uiModelDraftArgs, rawArgs);
          result = { ...await providers.discoverModelProvider(ctx, scope, draft, signal) };
          break;
        }
        case 'test': {
          const { scope, draft } = validateExternal(uiModelDraftArgs, rawArgs);
          result = { ...await providers.testModelProvider(ctx, scope, draft, signal) };
          break;
        }
        default: throw new TeamError('TEAM_INVALID_ARGUMENT', 'Unknown model settings tool.');
      }
    } else {
      const web = await import('../external/web-config.js');
      signal.throwIfAborted();
      switch (name.slice(webPrefix.length)) {
        case 'get': {
          const { scope } = validateExternal(uiScopeArgs, rawArgs);
          result = { ...await web.listWebConfig(ctx, scope) };
          break;
        }
        case 'save': {
          const { scope, change } = validateExternal(uiWebSaveArgs, rawArgs);
          result = { ...await web.saveWebConfig(ctx, scope, change) };
          break;
        }
        case 'delete': {
          const { scope, kind, id } = validateExternal(uiWebDeleteArgs, rawArgs);
          result = { ...await web.deleteWebProvider(ctx, scope, kind, id) };
          break;
        }
        case 'test': {
          const { scope, draft } = validateExternal(uiWebDraftArgs, rawArgs);
          result = { ...await web.testWebProvider(ctx, scope, draft, signal) };
          break;
        }
        default: throw new TeamError('TEAM_INVALID_ARGUMENT', 'Unknown web settings tool.');
      }
    }
    if (Buffer.byteLength(JSON.stringify(result)) > 2 * 1024 * 1024) {
      throw new TeamError('TEAM_INVALID_ARGUMENT', 'The settings response is too large. Reduce the configured catalog.');
    }
    // Mirror only the bounded, credential-redacted settings view, never the draft or raw settings.
    return uiResult(result);
  }

  async function avatarModelRows(workspaceRoot: string): Promise<Pick<AvatarSettings, 'models' | 'modelsUnavailable'>> {
    const env = context.providerEnv;
    try {
      const [{ isModelAlias, loadModelRegistry }, { createWebRedactor }] = await Promise.all([
        import('../external/config.js'), import('../external/web-config.js'),
      ]);
      const registry = loadModelRegistry(workspaceRoot, { env });
      const redact = createWebRedactor({ workspaceRoot, env }, registry.redact);
      const models = registry.listModels().flatMap(({ model_alias: alias, model_id: id }) => {
        if (!isModelAlias(alias) || redact(alias) !== alias) return [];
        return [{ alias, label: redact(id) === id ? id : alias }];
      });
      return { models };
    } catch {
      // Avatars remain configurable when an unrelated provider file is broken.
      return { models: [], modelsUnavailable: true };
    }
  }

  async function dispatchAvatarImport(name: string, rawArgs: unknown, signal: AbortSignal): Promise<CallToolResult> {
    // Count the arguments before schema parsing or sanitation can discard any input.
    let bytes: number;
    try {
      bytes = Buffer.byteLength(JSON.stringify(rawArgs));
    } catch {
      throw new TeamError('TEAM_INVALID_ARGUMENT', 'Invalid avatar import arguments.');
    }
    if (bytes > 352 * 1024) throw new TeamError('TEAM_INVALID_ARGUMENT', 'An avatar import request may total at most 352 KiB.');
    const { view_token } = validateExternal(uiBoundArgs.loose(), rawArgs);
    const { workspaceRoot } = requireView(view_token);
    const importer = await import('../ui/avatar-pack-import.js');
    switch (name) {
      case 'team_ui_avatar_import_begin':
        return uiResult(await importer.beginAvatarPackImport(workspaceRoot, validateExternal(uiAvatarImportBeginArgs, rawArgs), signal));
      case 'team_ui_avatar_import_files':
        return uiResult(await importer.uploadAvatarPackFiles(workspaceRoot, validateExternal(uiAvatarImportFilesArgs, rawArgs), signal));
      case 'team_ui_avatar_import_commit':
        return uiResult(await importer.commitAvatarPackImport(workspaceRoot, validateExternal(uiAvatarImportCommitArgs, rawArgs), signal));
      case 'team_ui_avatar_import_abort':
        return uiResult(await importer.abortAvatarPackImport(workspaceRoot, validateExternal(uiAvatarImportHandleArgs, rawArgs)));
      default:
        throw new TeamError('TEAM_INVALID_ARGUMENT', 'Unknown avatar pack import tool.');
    }
  }

  async function dispatchAvatarTool(name: string, rawArgs: unknown, signal: AbortSignal): Promise<CallToolResult> {
    const { view_token } = validateExternal(uiBoundArgs.loose(), rawArgs);
    const { workspaceRoot } = requireView(view_token);
    const avatars = await import('../ui/avatar-settings.js');
    signal.throwIfAborted();

    async function settingsResponse(): Promise<CallToolResult> {
      const [settings, modelRows] = await Promise.all([avatars.getAvatarSettings(workspaceRoot), avatarModelRows(workspaceRoot)]);
      return boundedAvatarResult({ ...settings, ...modelRows });
    }

    switch (name) {
      case 'team_ui_get_avatars': {
        const { cursor } = validateExternal(uiAvatarPlaneArgs, rawArgs);
        const plane = await avatars.getAvatarPlane(workspaceRoot, cursor);
        return boundedAvatarResult({ ...plane });
      }
      case 'team_ui_avatar_settings_get':
        validateExternal(uiBoundArgs, rawArgs);
        return settingsResponse();
      case 'team_ui_avatar_pack_get': {
        const { pack_id, pack_scope, cursor } = validateExternal(uiAvatarPackArgs, rawArgs);
        const pack = await avatars.getAvatarPack(workspaceRoot, pack_id, pack_scope, cursor);
        return boundedAvatarResult({ ...pack });
      }
      case 'team_ui_avatar_portrait_get': {
        const { avatar_key, pack_id } = validateExternal(uiAvatarPortraitArgs, rawArgs);
        const portrait = await avatars.getAvatarPortrait(workspaceRoot, avatar_key, pack_id);
        return boundedAvatarResult({ ...portrait });
      }
      case 'team_ui_avatar_bindings_save':
        await avatars.saveAvatarBindings(workspaceRoot, validateExternal(uiAvatarBindingArgs, rawArgs));
        return settingsResponse();
      case 'team_ui_avatar_upload':
        await avatars.uploadAvatar(workspaceRoot, validateExternal(uiAvatarUploadArgs, rawArgs));
        return settingsResponse();
      case 'team_ui_avatar_pack_delete':
        return uiResult(await avatars.deleteAvatarPack(workspaceRoot, validateExternal(uiAvatarPackDeleteArgs, rawArgs), signal));
      default:
        throw new TeamError('TEAM_INVALID_ARGUMENT', 'Unknown avatar tool.');
    }
  }

  async function dispatchUiTool(name: string, rawArgs: unknown, signal: AbortSignal): Promise<CallToolResult> {
    assertActive(signal);
    if (controlNames.has(name)) return dispatchUiControl(name, rawArgs, signal);
    if (name.startsWith('team_ui_models_') || name.startsWith('team_ui_web_config_')) {
      return dispatchConnectionSettings(name, rawArgs, signal);
    }
    switch (name) {
      case 'team_ui_open': {
        const args = validateExternal(uiOpenArgs, rawArgs);
        const hosted = hasUiHost();
        if (hosted && args.workspace_root === undefined && args.board_id === undefined) {
          // Manual entrypoints pass {}. Discover only existing boards instead of
          // resolving omitted arguments to a default board and materializing it.
          return restoreDiscoveredView(await availableBoards(signal), signal, 'compact');
        }
        const board = await boardFor(args, signal);
        // Explicit opens remain discoverable; legacy snapshot adapters may not support materialization.
        if (typeof board.initializeForOpen === 'function') await board.initializeForOpen();
        if (!hosted) {
          const snapshot = await makeUiSnapshot(board, false);
          await rememberBoard(board);
          return toolResult(snapshot);
        }
        await rememberBoard(board);
        return uiResult({ board_id: board.boardId }, { token: openView(board) });
      }
      case 'team_ui_bootstrap': {
        requireAppHost();
        const args = validateExternal(uiBootstrapArgs, rawArgs);
        const bound = args.view_token === undefined ? undefined : requireView(args.view_token);
        const opts = {
          includeArchived: args.include_archived === true,
          ...(args.conversation_id === undefined ? {} : { conversationId: args.conversation_id }),
        };
        const switchWorkspaceRoot = args.switch_workspace_root;
        if (switchWorkspaceRoot !== undefined) {
          // Authorize the target and select its board using the same root query.
          const { boards, preferred, workspaces } = await availableBoards(signal, bound, { ...opts, switchWorkspaceRoot });
          const target = workspaces.find((item) => sameWorkspace(item.workspace_root, switchWorkspaceRoot));
          if (!target) throw new TeamError('TEAM_UNAUTHORIZED', 'This workspace is unavailable in the current app.');
          const board = preferred === undefined ? undefined : await boardFor(preferred, signal);
          assertActive(signal);
          await rememberActiveWorkspace(target.workspace_root);
          assertActive(signal);
          if (!board) {
            const wsExtra = workspaces.length >= 2 ? { workspaces } : {};
            return uiResult({
              boards,
              needs_selection: true,
              workspace_changed: true,
              active_workspace_root: target.workspace_root,
              ...wsExtra,
            });
          }
          return boardSelection(board, boards, openView(board), workspaces, target.workspace_root);
        }
        const discovery = await availableBoards(signal, bound, opts);
        const { boards, recommended, activeWorkspaceRoot, workspaces, boundInScope } = discovery;
        const wsExtra = workspaces.length >= 2 ? { workspaces } : {};
        const workspaceChanged = bound !== undefined
          && activeWorkspaceRoot !== undefined
          && !sameWorkspace(bound.workspaceRoot, activeWorkspaceRoot);
        if (boundInScope && bound && args.view_token !== undefined) {
          const extra = {
            ...(activeWorkspaceRoot === undefined ? {} : { active_workspace_root: activeWorkspaceRoot }),
            ...(workspaceChanged ? { workspace_changed: true } : {}),
            ...(recommended === undefined ? {} : {
              recommended_board_id: recommended.board_id,
              recommended_workspace_root: recommended.workspace_root,
            }),
            ...wsExtra,
          };
          return uiResult(
            { board_id: bound.boardId, workspace_root: bound.workspaceRoot, boards, ...extra },
            { token: args.view_token },
          );
        }
        return restoreDiscoveredView(discovery, signal);
      }
      case 'team_ui_select_board': {
        requireAppHost();
        const args = validateExternal(uiSelectBoardArgs, rawArgs);
        const bound = args.view_token === undefined ? undefined : requireView(args.view_token);
        const { option, boards, workspaces } = await menuTarget(signal, bound, args.workspace_root, args.board_id);
        const board = await boardFor(option, signal);
        await rememberBoard(board);
        return boardSelection(board, boards, openView(board), workspaces, board.workspaceRoot);
      }
      case 'team_ui_approval_get': {
        const { view_token } = validateExternal(uiBoundArgs, rawArgs);
        return uiResult({ ...readApproval(requireView(view_token).workspaceRoot, { env: context.providerEnv }), ...wakeSidecarSettings() });
      }
      case 'team_ui_approval_save': {
        const args = validateExternal(uiApprovalSaveArgs, rawArgs);
        const board = requireView(args.view_token);
        assertActive(signal);
        const settings = await saveApproval(board.workspaceRoot, args.scope, args.mode, { env: context.providerEnv });
        return uiResult({ ...settings, ...wakeSidecarSettings() });
      }
      case 'team_ui_plan_decide': {
        const { view_token, ...args } = validateExternal(uiBoundPlanDecideArgs, rawArgs);
        const board = requireView(view_token);
        assertActive(signal);
        return uiResult(await decideUiPlan(board, args, { env: context.providerEnv }));
      }
      case 'team_ui_task_review': {
        const { view_token, ...args } = validateExternal(uiBoundTaskReviewArgs, rawArgs);
        const board = requireView(view_token);
        assertActive(signal);
        return uiResult(await reviewUiTask(board, args, { env: context.providerEnv }));
      }
      case 'team_ui_board_summary': {
        const args = validateExternal(uiBoardSummaryArgs, rawArgs);
        const board = requireView(args.view_token);
        assertActive(signal);
        const redact = uiTextRedactor(await context.verifyRedactorFor(board.workspaceRoot));
        let liveMembers: readonly BoardSummaryLiveMember[] | undefined;
        if (context.currentRuntime !== undefined) {
          try {
            const runtime = await context.currentRuntime;
            const live = await runtime.status(board);
            if ('members' in live) liveMembers = live.members;
          } catch { /* Stay read-only if live evidence is unavailable. */ }
        }
        const summary = await generateBoardSummary(board, { format: args.format, locale: args.locale, redact, liveMembers });
        return uiResult({ ...summary });
      }
      case 'team_ui_get_snapshot': {
        const args = validateExternal(uiSnapshotArgs, rawArgs);
        if ('view_token' in args) {
          const session = requireViewSession(args.view_token);
          const { board } = session;
          if (args.since_version !== undefined && (args.plan_detail || args.task_list)) {
            throw new TeamError('TEAM_INVALID_ARGUMENT', 'A conditional version can only be used with the main snapshot.');
          }
          if (args.plan_detail) {
            if (args.task_list) throw new TeamError('TEAM_INVALID_ARGUMENT', 'Request only one snapshot page.');
            const { readPlanDetail } = await import('../ui/snapshot.js');
            const page = await readPlanDetail(board, args.plan_detail, context.providerEnv);
            return uiResult({ ...page });
          }
          if (args.task_list) {
            const { readTaskListPage } = await import('../ui/snapshot.js');
            const page = await readTaskListPage(board, args.task_list, context.providerEnv);
            return uiResult(page);
          }
          return snapshotForApp(session, args.since_version, signal);
        }
        if (hasUiHost()) throw new TeamError('TEAM_INVALID_ARGUMENT', 'Open the view first to select a board.');
        return toolResult(await makeUiSnapshot(await boardFor(args, signal), false));
      }
      case 'team_ui_get_avatars':
      case 'team_ui_avatar_settings_get':
      case 'team_ui_avatar_pack_get':
      case 'team_ui_avatar_bindings_save':
      case 'team_ui_avatar_upload':
      case 'team_ui_avatar_portrait_get':
      case 'team_ui_avatar_pack_delete':
        return dispatchAvatarTool(name, rawArgs, signal);
      case 'team_ui_avatar_import_begin':
      case 'team_ui_avatar_import_files':
      case 'team_ui_avatar_import_commit':
      case 'team_ui_avatar_import_abort':
        return dispatchAvatarImport(name, rawArgs, signal);
      case 'team_ui_sidecar_enable': {
        const { view_token } = validateExternal(uiBoundArgs, rawArgs);
        requireView(view_token);
        assertActive(signal);
        const { enableSidecarConfig } = await import('../wake-queue.js');
        const result = await enableSidecarConfig();
        // The UI reloads approval and does not need the host config path in its acknowledgement.
        return uiResult({ ...result }, { acknowledgement: { enabled: true } });
      }
      case 'team_ui_task_diff': {
        return dispatchUiControl(name, rawArgs, signal);
      }
      case 'team_ui_board_archive': {
        const args = validateExternal(uiBoardArchiveArgs, rawArgs);
        const board = requireView(args.view_token);
        // Settings omit both fields. The menu may act on another visible board without
        // selecting it, activating its runtime or changing the recent-board order.
        let root = board.workspaceRoot, id = board.boardId;
        if (args.workspace_root !== undefined || args.board_id !== undefined) {
          if (args.workspace_root === undefined || args.board_id === undefined) {
            throw new TeamError('TEAM_INVALID_ARGUMENT', 'Specify workspace_root and board_id together.');
          }
          const { option } = await menuTarget(signal, board, args.workspace_root, args.board_id);
          root = option.workspace_root;
          id = option.board_id;
        }
        assertActive(signal);
        // board.stateDir is already absolute, resolved against the *current* workspace.
        const result = await archiveBoard(root, stateDir, id, args.archived !== false);
        return uiResult({ ...result });
      }
      case 'team_ui_board_delete': {
        requireAppHost();
        const args = validateExternal(uiBoardDeleteArgs, rawArgs);
        const board = requireView(args.view_token);
        const confirmedBoardId = normalizeBoardId(args.confirm_board_id);
        const { option } = await menuTarget(signal, board, args.workspace_root, args.board_id);
        const { workspace_root: workspaceRoot, board_id: boardId } = option;
        if (confirmedBoardId !== boardId) {
          throw new TeamError('TEAM_INVALID_ARGUMENT', 'The confirmation must match board_id exactly.');
        }
        const key = viewBoardKey(workspaceRoot, boardId);
        const isTarget = (candidate: TaskBoard) => viewBoardKey(candidate.workspaceRoot, candidate.boardId) === key;
        const runtime = await context.currentRuntime;
        const protectedBoardIds = runtime?.protectedBoardIdsForWorkspace(workspaceRoot);
        const { deleteArchivedBoard } = await import('../ui/board-recovery.js');
        let releaseEviction: (() => void) | undefined;
        try {
          assertActive(signal);
          const result = await deleteArchivedBoard({ workspaceRoot, stateDir, boardId, signal, protectedBoardIds,
            beforeRemove: async () => {
              if (deletingViews.has(key)) throw new TeamError('TEAM_CONFLICT', 'The board is being deleted.');
              deletingViews.add(key);
              try {
                const release = await context.evictBoard(workspaceRoot, boardId);
                releaseEviction = () => { release(); deletingViews.delete(key); };
              } catch (error) {
                deletingViews.delete(key);
                throw error;
              }
            },
          });
          return uiResult({ ...result, workspace_root: workspaceRoot, deleted_current: isTarget(board) });
        } finally {
          if (releaseEviction !== undefined) {
            // Evicted sessions reference a closed TaskBoard even if a late disk check fails.
            for (const [token, session] of viewerSessions) {
              if (isTarget(session.board)) viewerSessions.delete(token);
            }
            releaseEviction();
          }
        }
      }
      case 'team_ui_boards_cleanup': {
        const { view_token } = validateExternal(uiBoundArgs, rawArgs);
        const board = requireView(view_token);
        assertActive(signal);
        const { cleanupCompletedBoards, shouldSkipBoardCleanup } = await import('../ui/board-recovery.js');
        let active: Set<string> | undefined;
        if (context.currentRuntime !== undefined) {
          try {
            active = (await context.currentRuntime).activeBoardIdsForWorkspace(board.workspaceRoot);
          } catch {
            active = undefined;
          }
        }
        const result = await cleanupCompletedBoards(board.workspaceRoot, board.stateDir, signal, active, (boardId, boardDir) =>
          shouldSkipBoardCleanup({ workspaceRoot: board.workspaceRoot, stateDir: board.stateDir, boardId, boardDir, signal }));
        return uiResult({ ...result });
      }
      case 'team_ui_member_transcript': {
        const args = validateExternal(uiTranscriptArgs, rawArgs);
        const board = requireView(args.view_token);
        const runtime = await externalRuntime();
        assertActive(signal);
        if (args.tail === true && (args.before_index !== undefined || args.after_index !== undefined)) {
          throw new TeamError('TEAM_INVALID_ARGUMENT', 'tail cannot be combined with before_index or after_index.');
        }
        if (args.before_index !== undefined && args.after_index !== undefined) {
          throw new TeamError('TEAM_INVALID_ARGUMENT', 'before_index cannot be combined with after_index.');
        }
        // The first page of a transcript is the newest window; older windows follow
        // the before_index cursor so a large history never has to be read at once.
        const page = args.tail === true
          ? await runtime.memberTranscriptTail(board, args.member_id, args.limit)
          : args.before_index !== undefined
            ? await runtime.memberTranscriptBefore(board, args.member_id, args.before_index, args.limit)
            : await runtime.memberTranscript(board, args.member_id, args.after_index, args.limit);
        return uiResult({ ...page });
      }
      case 'team_ui_preferences_get': {
        const { view_token } = validateExternal(uiBoundArgs, rawArgs);
        requireView(view_token);
        return uiResult({ preferences: readUiPreferences() });
      }
      case 'team_ui_preferences_save': {
        const { view_token, locale } = validateExternal(uiBoundPreferencesSaveArgs, rawArgs);
        requireView(view_token);
        return uiResult({ preferences: await saveUiPreferences({ locale }) });
      }
      case 'team_ui_runtime_policy_get': {
        const args = validateExternal(uiScopeArgs, rawArgs);
        const board = requireView(args.view_token);
        const policy = loadRuntimePolicySettings(args.scope, board.workspaceRoot);
        // The form only consumes base policy fields, never per-model overrides or their keys.
        const { scope, defaults, effective } = policy;
        const { modelPolicies: _globalModels, ...globalPatch } = policy.globalPatch;
        const { modelPolicies: _workspaceModels, ...workspacePatch } = policy.workspacePatch;
        return uiResult({ ...policy }, { textFallback: { scope, defaults, effective, globalPatch, workspacePatch } });
      }
      case 'team_ui_runtime_policy_save': {
        const args = validateExternal(uiRuntimePolicySaveArgs, rawArgs);
        const board = requireView(args.view_token);
        const saved = await saveRuntimePolicyPatch({
          scope: args.scope,
          workspaceRoot: board.workspaceRoot,
          ...(args.reset === true ? { reset: true } : {}),
          ...(args.patch === undefined ? {} : { patch: args.patch as RuntimePolicyPatch }),
          ...(args.modelPolicies === undefined
            ? {}
            : { modelPolicies: args.modelPolicies as Record<string, RuntimePolicyPatch | null> }),
        });
        // Both App callers only check success; the policy form fetches the effective settings again.
        return uiResult({ ...saved }, { acknowledgement: { scope: saved.scope, model_policy_count: Object.keys(saved.modelPolicies).length } });
      }
      case 'team_ui_doctor': {
        const { view_token } = validateExternal(uiBoundArgs, rawArgs);
        const board = requireView(view_token);
        const { runTeamDoctor } = await import('../doctor.js');
        assertActive(signal);
        const report = await runTeamDoctor({
          workspaceRoot: board.workspaceRoot,
          boardId: board.boardId,
          stateDir: board.stateDir,
          env: context.providerEnv,
          runningVersion: PLUGIN_VERSION,
          inMcpProcess: true,
          includeI18n: true,
          signal,
        });
        const redact = uiTextRedactor(await context.verifyRedactorFor(board.workspaceRoot));
        return uiResult({ ...report }, { textFallback: doctorReportText(report, redact) });
      }
      case 'team_ui_doctor_fix': {
        const args = validateExternal(uiDoctorFixArgs, rawArgs);
        const board = requireView(args.view_token);
        const { applyDoctorFix } = await import('../doctor.js');
        assertActive(signal);
        const result = await applyDoctorFix(args.action as DoctorFixActionId, {
          workspaceRoot: board.workspaceRoot,
          boardId: board.boardId,
          stateDir: board.stateDir,
          env: context.providerEnv,
          runningVersion: PLUGIN_VERSION,
          inMcpProcess: true,
          includeI18n: true,
          signal,
        });
        const redact = uiTextRedactor(await context.verifyRedactorFor(board.workspaceRoot));
        const { fixed, action, message, message_i18n, report } = result;
        return uiResult({ ...result }, { textFallback: {
          fixed, action, message: redact(message), message_i18n: uiTextDescriptor(message_i18n, redact),
          report: doctorReportText(report, redact),
        } });
      }
      default: throw new TeamError('TEAM_INVALID_ARGUMENT', 'Unknown task board view tool.');
    }
  }

  return { dispatchUiTool, handleRuntimeControlTool };
}
