/**
 * One-Click Environment Doctor (`team_ui_doctor`, v0.5.0 M1).
 *
 * Fast (<1s), read-only diagnostic check covering 4 categories:
 * 1. Plugin version consistency (running server/sidecar vs their own manifests and the live MCP runtime)
 * 2. Sidecar readiness (team-wake enabled, MCP runtime control channel, Lead conversation binding)
 * 3. Network & proxy readiness (redacted proxy env, allowProxyFakeIpWebFetch, model/web routes)
 * 4. Config & board health (corrupt JSON configs, SKILL.md byte budget, stale temp recent boards)
 *
 * Also provides explicit safe one-click fixes (`applyDoctorFix`).
 */
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

import { boardLeadConversation } from "./activity.js";
import { loadModelRegistry } from "./external/config.js";
import { listWebConfig, saveWebConfig } from "./external/web-config.js";
import { probeRuntimeControl } from "./runtime-control.js";
import { inspectRuntimePolicyFile } from "./runtime-policy.js";
import { ConfigFiles, type ConfigScope } from "./state-files.js";
import { TeamError } from "./types.js";
import { uiI18n, type UiI18nDescriptor } from "./ui/display-helpers.js";
import { isTempWorkspacePath } from "./ui/board-recovery.js";
import {
  enableSidecarConfig,
  readWakeConsumerHealth,
  wakeSidecarSettings,
  type WakeConsumerHealth,
  type WakeConsumerStatus,
} from "./wake-queue.js";

const SKILL_HARD_LIMIT_BYTES = 24_000;
const SKILL_TARGET_BYTES = 10_000;
const RECENT_BOARDS_FILE = "recent-boards.json";

/** One human label per consumer status; the raw status stays in `details`. */
const WAKE_CONSUMER_STATUS_LABELS: Readonly<Record<WakeConsumerStatus, string>> = {
  disabled: "消费者未启用",
  ready: "消费者在线，心跳在有效窗口内",
  degraded: "消费者在线但投递未确认",
  starting: "消费者尚未启动（无心跳记录）",
  stopped: "消费者已停止",
  stale: "消费者心跳已过期",
  corrupt: "消费者状态文件损坏",
};

/**
 * Explains one wake consumer health snapshot with the exact numbers the Lead
 * wait gate uses: status, degraded reasons, backlog, unconfirmed gap, the last
 * acknowledged delivery and last delivery failure. Nothing here is inferred
 * from a second health file.
 */
function describeWakeConsumer(health: WakeConsumerHealth): string {
  const label = WAKE_CONSUMER_STATUS_LABELS[health.status] ?? health.status;
  const parts: string[] = [
    health.ready
      ? `${label}（status=${health.status}）`
      : `${label}（status=${health.status}，未就绪，team_external_wait 退回有界等待并回报未确认唤醒）`,
  ];
  if (health.degraded_reasons.length > 0) {
    parts.push(`降级原因 ${health.degraded_reasons.join("、")}`);
  }
  parts.push(
    `本板未确认唤醒 ${health.unconfirmed_total} 条；全局队列待确认 ${health.pending}、投递失败 ${health.failed}、已确认 ${health.delivered}`,
  );
  if (health.last_ack_at !== undefined) {
    parts.push(`最近投递确认 ${health.last_ack_at}`);
  }
  if (health.last_failure !== undefined) {
    parts.push(
      `最近投递失败 ${health.last_failure.category} @ ${health.last_failure.at}${health.last_failure.event_ids.length > 0 ? `（${health.last_failure.event_ids.length} 条未送达）` : ""}`,
    );
  }
  return parts.join("；");
}

function describeWakeConsumerI18n(health: WakeConsumerHealth): UiI18nDescriptor[] {
  const statusLabels: Readonly<Record<WakeConsumerStatus, UiI18nDescriptor>> = {
    disabled: uiI18n("backend.doctor.wake.status.disabled"),
    ready: uiI18n("backend.doctor.wake.status.ready"),
    degraded: uiI18n("backend.doctor.wake.status.degraded"),
    starting: uiI18n("backend.doctor.wake.status.starting"),
    stopped: uiI18n("backend.doctor.wake.status.stopped"),
    stale: uiI18n("backend.doctor.wake.status.stale"),
    corrupt: uiI18n("backend.doctor.wake.status.corrupt"),
  };
  const parts = [statusLabels[health.status], health.ready
    ? uiI18n("backend.doctor.wake.readyStatus", { status: health.status })
    : uiI18n("backend.doctor.wake.notReadyStatus", { status: health.status })];
  if (health.degraded_reasons.length > 0) {
    parts.push(uiI18n("backend.doctor.wake.degradedReasons", { reasons: health.degraded_reasons.join("、") }));
  }
  parts.push(uiI18n("backend.doctor.wake.counts", { unconfirmed: health.unconfirmed_total, pending: health.pending, failed: health.failed, delivered: health.delivered }));
  if (health.last_ack_at !== undefined) {
    parts.push(uiI18n("backend.doctor.wake.lastAck", { at: health.last_ack_at }));
  }
  const failure = health.last_failure;
  if (failure !== undefined) {
    const params = { category: failure.category, at: failure.at };
    parts.push(failure.event_ids.length > 0
      ? uiI18n("backend.doctor.wake.lastFailureCount", { ...params, count: failure.event_ids.length })
      : uiI18n("backend.doctor.wake.lastFailure", params));
  }
  return parts;
}

export type DoctorSeverity = "ok" | "warn" | "error";

export type DoctorFixActionId =
  | "enable_sidecar"
  | "clean_stale_recent_boards"
  | "enable_proxy_fake_ip_web_fetch";

export interface DoctorFixAction {
  readonly id: DoctorFixActionId;
  readonly label: string;
  readonly label_i18n?: UiI18nDescriptor;
}

export interface DoctorCheckItem {
  readonly id: string;
  readonly category: "version" | "sidecar" | "network" | "config";
  readonly title: string;
  readonly status: DoctorSeverity;
  readonly summary: string;
  readonly title_i18n?: UiI18nDescriptor;
  readonly summary_i18n?: UiI18nDescriptor;
  /** Render every part; fall back to summary if a translation is unavailable. */
  readonly summary_i18n_parts?: readonly UiI18nDescriptor[];
  readonly details?: Record<string, unknown>;
  readonly fix_action?: DoctorFixAction;
}

export interface DoctorReport {
  readonly checked_at: string;
  readonly duration_ms: number;
  readonly overall: DoctorSeverity;
  readonly running_version: string;
  readonly runtime_connected: boolean;
  readonly checks: readonly DoctorCheckItem[];
}

export interface DoctorOptions {
  readonly workspaceRoot?: string;
  readonly boardId?: string;
  readonly stateDir?: string;
  readonly home?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly runningVersion: string;
  /** Opt in to UI metadata; legacy Doctor callers keep the exact report shape. */
  readonly includeI18n?: boolean;
  /** True when called directly inside the live MCP Server process (no loopback hop needed). */
  readonly inMcpProcess?: boolean;
  readonly signal?: AbortSignal;
}

/** Only the running module layout can locate the plugin's manifests. */
function ownPluginRoot(): string | null {
  try {
    if (typeof __filename !== "string" || !isAbsolute(__filename)) return null;
    const moduleDir = dirname(realpathSync.native(__filename));
    const parent = dirname(moduleDir);
    const leaf = basename(moduleDir);
    const source = basename(parent) === "mcp-server" && leaf === "src";
    const bundled = basename(parent) === "dist" && (leaf === "mcp-server" || leaf === "sidecar");
    // No ancestor search, workspace fallback, or environment override.
    return source || bundled ? dirname(parent) : null;
  } catch {
    return null;
  }
}

function readJsonVersion(filePath: string): string | null {
  try {
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 256 * 1024) return null;
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<string, unknown>;
    return typeof parsed.version === "string" && parsed.version.trim().length > 0 ? parsed.version.trim() : null;
  } catch {
    return null;
  }
}

function redactProxyUrl(raw: string | undefined): string | null {
  if (!raw || raw.trim().length === 0) return null;
  try {
    const url = new URL(raw.trim());
    return `${url.protocol}//${url.hostname}${url.port ? `:${url.port}` : ""}`;
  } catch {
    return "[configured-invalid-url]";
  }
}

function checkJsonFileSafe(scope: ConfigScope, fileName: string, workspaceRoot?: string, home?: string): string | null {
  try {
    new ConfigFiles(scope, workspaceRoot, home).read(fileName);
    return null;
  } catch (error) {
    return `${scope}/${fileName}: ${error instanceof Error ? error.message : "corrupt JSON"}`;
  }
}

function countStaleRecentBoards(home: string): { total: number; stale: number } {
  try {
    const raw = new ConfigFiles("global", undefined, home).read(RECENT_BOARDS_FILE);
    const list = Array.isArray(raw?.boards) ? raw.boards : [];
    let stale = 0;
    for (const entry of list) {
      if (entry === null || typeof entry !== "object") {
        stale += 1;
        continue;
      }
      const root = (entry as Record<string, unknown>).workspace_root;
      if (typeof root !== "string" || isTempWorkspacePath(root) || !existsSync(root)) {
        stale += 1;
      }
    }
    return { total: list.length, stale };
  } catch {
    return { total: 0, stale: 0 };
  }
}

export async function runTeamDoctor(options: DoctorOptions): Promise<DoctorReport> {
  const startedAt = Date.now();
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const stateDir = options.stateDir ?? ".agent-team";
  const checks: DoctorCheckItem[] = [];

  // 1. Runtime control channel & version consistency
  const runtimeHealth = options.inMcpProcess
    ? { connected: true, pid: process.pid, version: options.runningVersion }
    : await probeRuntimeControl(options.workspaceRoot, home, options.signal);

  const pluginRoot = ownPluginRoot();
  const pkgVersion = pluginRoot === null ? null : readJsonVersion(join(pluginRoot, "package.json"));
  const pluginVersion = pluginRoot === null ? null : readJsonVersion(join(pluginRoot, "plugin.json"));
  const mismatches: string[] = [];
  if (pkgVersion && pkgVersion !== options.runningVersion) {
    mismatches.push(`package.json=${pkgVersion}`);
  }
  if (pluginVersion && pluginVersion !== options.runningVersion) {
    mismatches.push(`plugin.json=${pluginVersion}`);
  }
  if (runtimeHealth.connected && runtimeHealth.version && runtimeHealth.version !== options.runningVersion) {
    mismatches.push(`mcp=${runtimeHealth.version}`);
  }

  checks.push({
    id: "version_consistency",
    category: "version",
    title: "插件版本一致性",
    title_i18n: uiI18n("backend.doctor.title.version"),
    status: mismatches.length === 0 ? "ok" : "warn",
    summary: mismatches.length === 0
      ? `运行版本 v${options.runningVersion}${pkgVersion || pluginVersion ? " 与插件清单一致" : ""}`
      : `运行版本 v${options.runningVersion} 与 ${mismatches.join("、")} 不一致，建议重新构建或重启宿主`,
    summary_i18n: mismatches.length > 0
      ? uiI18n("backend.doctor.summary.versionMismatch", { version: options.runningVersion, mismatches: mismatches.join("、") })
      : pkgVersion || pluginVersion
        ? uiI18n("backend.doctor.summary.versionMatches", { version: options.runningVersion })
        : uiI18n("backend.doctor.summary.version", { version: options.runningVersion }),
    details: {
      running_version: options.runningVersion,
      package_version: pkgVersion,
      plugin_version: pluginVersion,
      mcp_version: runtimeHealth.version ?? null,
    },
  });

  // 2. Sidecar readiness
  //
  // Reuse the wake consumer health reader the Lead wait gate already trusts
  // instead of keeping a second health file: enabled + a live control channel
  // proves nothing about consumption, so the doctor must explain the same
  // heartbeat, backlog, ack and failure numbers that gate uses before it
  // short-circuits a wait.
  const wakeSettings = wakeSidecarSettings(home);
  const leadBinding = options.workspaceRoot && options.boardId
    ? await boardLeadConversation({ workspaceRoot: options.workspaceRoot, stateDir, boardId: options.boardId }).catch(() => null)
    : null;
  const leadBound = leadBinding !== null;
  const wakeHealth = await readWakeConsumerHealth({
    home,
    ...(options.boardId === undefined ? {} : { boardId: options.boardId }),
    ...(leadBinding === null ? {} : { conversationId: leadBinding.conversation_id }),
  });
  const wakeEnabled = wakeSettings.sidecar_enabled || wakeHealth.enabled;
  const sidecarStatus: DoctorSeverity = !wakeEnabled
    ? "warn"
    : runtimeHealth.connected && wakeHealth.ready
      ? "ok"
      : "warn";
  const sidecarSummary = wakeSettings.sidecar_id === null
    ? "无法识别当前插件的 team-wake Sidecar，不能修改宿主启用配置。请检查插件安装。"
    : !wakeEnabled
      ? "team-wake Sidecar 尚未在全局配置中启用，无法自动唤醒 Lead"
      : `${
        runtimeHealth.connected
          ? `Sidecar 已启用，MCP 控制通道在线${leadBound ? "，已绑定当前 Lead 对话" : "（尚未绑定 Lead 对话）"}`
          : "Sidecar 已启用，但当前未检测到活跃 MCP 运行时（可在对话中调用任一看板工具拉起）"
      }；${describeWakeConsumer(wakeHealth)}`;

  checks.push({
    id: "sidecar_readiness",
    category: "sidecar",
    title: "Sidecar 与运行通道就绪状态",
    title_i18n: uiI18n("backend.doctor.title.sidecar"),
    status: sidecarStatus,
    summary: sidecarSummary,
    ...(wakeSettings.sidecar_id === null
      ? { summary_i18n: uiI18n("backend.doctor.wake.unidentifiedSidecar") }
      : !wakeEnabled
        ? { summary_i18n: uiI18n("backend.doctor.wake.sidecarDisabled") }
        : { summary_i18n_parts: [
          runtimeHealth.connected
            ? leadBound
              ? uiI18n("backend.doctor.wake.sidecarLeadBound")
              : uiI18n("backend.doctor.wake.sidecarLeadUnbound")
            : uiI18n("backend.doctor.wake.sidecarOffline"),
          ...describeWakeConsumerI18n(wakeHealth),
        ] }),
    details: {
      ...wakeSettings,
      sidecar_enabled: wakeEnabled,
      runtime_connected: runtimeHealth.connected,
      mcp_pid: runtimeHealth.pid ?? null,
      lead_bound: leadBound,
      wake_consumer_status: wakeHealth.status,
      wake_ready: wakeHealth.ready,
      wake_degraded: wakeHealth.degraded,
      wake_degraded_reasons: wakeHealth.degraded_reasons,
      wake_stale_after_ms: wakeHealth.stale_after_ms,
      wake_pending: wakeHealth.pending,
      wake_unconfirmed: wakeHealth.unconfirmed_total,
      wake_failed: wakeHealth.failed,
      wake_delivered: wakeHealth.delivered,
      wake_heartbeat_at: wakeHealth.heartbeat_at ?? null,
      wake_last_ack_at: wakeHealth.last_ack_at ?? null,
      wake_last_failure: wakeHealth.last_failure ?? null,
    },
    ...(!wakeEnabled && wakeSettings.sidecar_id !== null
      ? { fix_action: { id: "enable_sidecar", label: "一键启用 Sidecar", label_i18n: uiI18n("backend.doctor.label.sidecar") } }
      : {}),
  });

  // 3. Network & proxy readiness
  const httpsProxy = redactProxyUrl(env.HTTPS_PROXY ?? env.https_proxy);
  const httpProxy = redactProxyUrl(env.HTTP_PROXY ?? env.http_proxy);
  const hasProxyEnv = httpsProxy !== null || httpProxy !== null;
  let allowProxyFakeIpWebFetch = true;
  let webSearchRoute = "auto";
  let webFetchRoute = "http";
  let webConfigError: string | null = null;
  if (options.workspaceRoot) {
    try {
      const webCfg = listWebConfig({ workspaceRoot: options.workspaceRoot, env, home }, "workspace");
      allowProxyFakeIpWebFetch = webCfg.routes.allowProxyFakeIpWebFetch;
      webSearchRoute = webCfg.routes.search;
      webFetchRoute = webCfg.routes.fetch;
    } catch (error) {
      webConfigError = error instanceof Error ? error.message : "Failed to read web config.";
    }
  }

  let configuredModels = 0;
  try {
    const registry = loadModelRegistry(options.workspaceRoot ?? home, {
      env,
      globalConfigPath: join(home, ".gemini", "config", "agent-team", "models.json"),
    });
    configuredModels = registry.listModels().length;
  } catch {
    // Reported under config health below.
  }

  const proxy = httpsProxy ?? httpProxy;
  const proxyMismatch = hasProxyEnv && !allowProxyFakeIpWebFetch;
  const networkParams = { models: configuredModels, search: webSearchRoute, fetch: webFetchRoute };
  checks.push({
    id: "network_proxy",
    category: "network",
    title: "网络、代理与模型路由",
    title_i18n: uiI18n("backend.doctor.title.network"),
    status: webConfigError ? "error" : proxyMismatch ? "warn" : "ok",
    summary: webConfigError
      ? `联网配置读取失败：${webConfigError}`
      : proxyMismatch
        ? `检测到代理环境变量（${httpsProxy ?? httpProxy}），但 web_fetch 代理/Fake-IP 开关已关闭`
        : `已配置 ${configuredModels} 个外部模型；联网路由 search=${webSearchRoute} / fetch=${webFetchRoute}；代理/Fake-IP=${allowProxyFakeIpWebFetch ? "开启" : "关闭"}${hasProxyEnv ? `（${httpsProxy ?? httpProxy}）` : ""}`,
    summary_i18n: webConfigError
      ? uiI18n("backend.doctor.summary.webConfigFailed", { detail: webConfigError })
      : proxyMismatch && proxy !== null
        ? uiI18n("backend.doctor.summary.proxyMismatch", { proxy })
        : proxy !== null
          ? uiI18n("backend.doctor.summary.proxyEnabledWithUrl", { ...networkParams, proxy })
          : allowProxyFakeIpWebFetch
            ? uiI18n("backend.doctor.summary.proxyEnabled", networkParams)
            : uiI18n("backend.doctor.summary.proxyDisabled", networkParams),
    details: {
      configured_models: configuredModels,
      https_proxy: httpsProxy,
      http_proxy: httpProxy,
      no_proxy_set: Boolean(env.NO_PROXY ?? env.no_proxy),
      allow_proxy_fake_ip_web_fetch: allowProxyFakeIpWebFetch,
      web_search_route: webSearchRoute,
      web_fetch_route: webFetchRoute,
    },
    ...(proxyMismatch
      ? { fix_action: { id: "enable_proxy_fake_ip_web_fetch", label: "开启代理 / Fake-IP 兼容", label_i18n: uiI18n("backend.doctor.label.proxy") } }
      : {}),
  });

  // 4. Config & board health
  const corruptConfigs: string[] = [];
  for (const name of ["models.json", "web-tools.json", "config.json"]) {
    const gErr = checkJsonFileSafe("global", name, undefined, home);
    if (gErr) corruptConfigs.push(gErr);
    if (options.workspaceRoot) {
      const wErr = checkJsonFileSafe("workspace", name, options.workspaceRoot, home);
      if (wErr) corruptConfigs.push(wErr);
    }
  }
  const gPolicy = inspectRuntimePolicyFile("global", undefined, home);
  if (!gPolicy.valid) corruptConfigs.push(`global/runtime-policy.json: ${gPolicy.error ?? "invalid"}`);
  if (options.workspaceRoot) {
    const wPolicy = inspectRuntimePolicyFile("workspace", options.workspaceRoot, home);
    if (!wPolicy.valid) corruptConfigs.push(`workspace/runtime-policy.json: ${wPolicy.error ?? "invalid"}`);
  }

  let skillBytes: number | null = null;
  let skillHeadroom: number | null = null;
  if (options.workspaceRoot) {
    const skillPath = join(options.workspaceRoot, "skills", "agent-team", "SKILL.md");
    try {
      const stat = lstatSync(skillPath);
      if (stat.isFile() && !stat.isSymbolicLink()) {
        skillBytes = stat.size;
        skillHeadroom = SKILL_HARD_LIMIT_BYTES - stat.size;
      }
    } catch {
      // Workspace may not be the plugin repo itself.
    }
  }

  const recentStats = countStaleRecentBoards(home);
  const skillOverLimit = skillBytes !== null && skillBytes > SKILL_HARD_LIMIT_BYTES;
  const configStatus: DoctorSeverity = corruptConfigs.length > 0 || skillOverLimit
    ? "error"
    : recentStats.stale > 0 || (skillBytes !== null && skillBytes >= SKILL_TARGET_BYTES)
      ? "warn"
      : "ok";

  const configSummaryParts: string[] = [];
  if (corruptConfigs.length > 0) configSummaryParts.push(`发现 ${corruptConfigs.length} 个损坏配置文件`);
  else configSummaryParts.push("配置文件 JSON 完整");
  if (skillBytes !== null) {
    configSummaryParts.push(`SKILL.md ${skillBytes} B（目标 < ${SKILL_TARGET_BYTES} B，宿主余量 ${skillHeadroom} B）`);
  }
  if (recentStats.stale > 0) {
    configSummaryParts.push(`发现 ${recentStats.stale} 条失效或临时工作区看板记录`);
  }

  checks.push({
    id: "config_board_health",
    category: "config",
    title: "配置、SKILL 体积与看板健康度",
    title_i18n: uiI18n("backend.doctor.title.config"),
    status: configStatus,
    summary: configSummaryParts.join("；"),
    summary_i18n_parts: [
      corruptConfigs.length > 0
        ? uiI18n("backend.doctor.summary.corruptConfigs", { count: corruptConfigs.length })
        : uiI18n("backend.doctor.summary.validConfig"),
      ...(skillBytes === null || skillHeadroom === null ? [] : [
        uiI18n("backend.doctor.summary.skillBytes", { bytes: skillBytes, target: SKILL_TARGET_BYTES, headroom: skillHeadroom }),
      ]),
      ...(recentStats.stale === 0 ? [] : [uiI18n("backend.doctor.summary.staleBoards", { count: recentStats.stale })]),
    ],
    details: {
      corrupt_configs: corruptConfigs,
      skill_bytes: skillBytes,
      skill_hard_limit: SKILL_HARD_LIMIT_BYTES,
      skill_target_bytes: SKILL_TARGET_BYTES,
      skill_headroom_bytes: skillHeadroom,
      recent_boards_total: recentStats.total,
      stale_recent_boards: recentStats.stale,
    },
    ...(recentStats.stale > 0
      ? { fix_action: { id: "clean_stale_recent_boards", label: "清理无效临时看板记录", label_i18n: uiI18n("backend.doctor.label.recentBoards") } }
      : {}),
  });

  const overall: DoctorSeverity = checks.some((c) => c.status === "error")
    ? "error"
    : checks.some((c) => c.status === "warn")
      ? "warn"
      : "ok";

  return {
    checked_at: new Date().toISOString(),
    duration_ms: Date.now() - startedAt,
    overall,
    running_version: options.runningVersion,
    runtime_connected: runtimeHealth.connected,
    checks: options.includeI18n ? checks : checks.map(({ title_i18n: _title, summary_i18n: _summary, summary_i18n_parts: _parts, ...check }) => {
      if (check.fix_action === undefined) return check;
      const { label_i18n: _label, ...fix_action } = check.fix_action;
      return { ...check, fix_action };
    }),
  };
}

/** Applies one of the explicitly allowlisted safe doctor fixes and returns a fresh report. */
export async function applyDoctorFix(
  fixId: DoctorFixActionId,
  options: DoctorOptions,
): Promise<{ fixed: boolean; action: DoctorFixActionId; message: string; message_i18n?: UiI18nDescriptor; report: DoctorReport }> {
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  let message = "";
  let messageI18n: UiI18nDescriptor;

  switch (fixId) {
    case "enable_sidecar": {
      const { sidecar_id } = await enableSidecarConfig(home);
      message = `已在全局配置中启用 ${sidecar_id} Sidecar。`;
      messageI18n = uiI18n("backend.doctor.message.sidecarEnabled", { sidecarId: sidecar_id });
      break;
    }
    case "enable_proxy_fake_ip_web_fetch": {
      if (!options.workspaceRoot) {
        throw new TeamError("TEAM_INVALID_ARGUMENT", "workspace_root is required to update web proxy settings.",
          options.includeI18n ? { message_i18n: uiI18n("backend.doctor.message.workspaceRequired") } : undefined);
      }
      await saveWebConfig(
        { workspaceRoot: options.workspaceRoot, env, home },
        "global",
        { routes: { allowProxyFakeIpWebFetch: true } },
      );
      // If the workspace layer explicitly overrides allowProxyFakeIpWebFetch to false, update it too
      // so the fix immediately takes effect in the current workspace.
      try {
        const wsCfg = listWebConfig({ workspaceRoot: options.workspaceRoot, env, home }, "workspace");
        if (!wsCfg.routes.allowProxyFakeIpWebFetch) {
          await saveWebConfig(
            { workspaceRoot: options.workspaceRoot, env, home },
            "workspace",
            { routes: { allowProxyFakeIpWebFetch: true } },
          );
        }
      } catch {
        // Ignore if workspace web config is unreadable; global update already succeeded.
      }
      message = "已开启全局 web_fetch 代理 / Fake-IP 兼容开关（并同步清理工作区禁用覆盖）。";
      messageI18n = uiI18n("backend.doctor.message.proxyEnabled");
      break;
    }
    case "clean_stale_recent_boards": {
      let removed = 0;
      await new ConfigFiles("global", undefined, home).update(RECENT_BOARDS_FILE, (current) => {
        const list = Array.isArray(current.boards) ? current.boards : [];
        const kept = list.filter((entry) => {
          if (entry === null || typeof entry !== "object") {
            removed += 1;
            return false;
          }
          const root = (entry as Record<string, unknown>).workspace_root;
          if (typeof root !== "string" || isTempWorkspacePath(root) || !existsSync(root)) {
            removed += 1;
            return false;
          }
          return true;
        });
        return { boards: kept };
      });
      message = `已清理 ${removed} 条失效或临时工作区看板记录。`;
      messageI18n = uiI18n("backend.doctor.message.staleBoardsRemoved", { removed });
      break;
    }
    default:
      throw new TeamError("TEAM_INVALID_ARGUMENT", `Unsupported doctor fix action: ${String(fixId)}`,
        options.includeI18n ? { message_i18n: uiI18n("backend.doctor.message.unsupported", { action: String(fixId) }) } : undefined);
  }

  const report = await runTeamDoctor(options);
  return { fixed: true, action: fixId, message, ...(options.includeI18n ? { message_i18n: messageI18n } : {}), report };
}
