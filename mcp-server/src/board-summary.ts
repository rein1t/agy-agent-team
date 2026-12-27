import { readBoardActivity, type ActivityMember, type ActivityModelUsage, type ActivityUsage } from './activity.js';
import type { ReasoningEffort } from './external/config.js';
import { reasoningEffortOf } from './external/member-capabilities.js';
import { conservativeRedact, REDACTED, redactCredentialShapes } from './external/redaction-shapes.js';
import { sliceSurrogateSafe } from './external/utf16-slice.js';
import type { TaskBoard } from './task-board.js';
import type { CompactTaskView } from './types.js';

export type BoardSummaryFormat = 'handover' | 'pr';
export type BoardSummaryLocale = 'zh-CN' | 'en';
export interface BoardSummaryLiveMember {
  readonly member_id: string;
  readonly created_at?: number;
  readonly reasoning_effort?: ReasoningEffort;
}
export interface BoardSummaryResult {
  board_id: string;
  format: BoardSummaryFormat;
  locale: BoardSummaryLocale;
  markdown: string;
  truncated: boolean;
  byte_length: number;
  generated_at: string;
}

const MAX_BYTES = 65_536;
const COMPACT_FIELD_BYTES = 48;
const TASK_STATES = ['completed', 'in_progress', 'pending', 'blocked', 'interrupted'] as const;
const REVIEW_STATES = ['passed', 'caught_and_fixed', 'in_review', 'changes_requested', 'pending', 'not_required'] as const;
const TOKEN_FIELDS = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'] as const;
type Tokens = Required<ActivityUsage>;
type Price = { known?: number; complete: boolean };
type Section = { header: string; rows: string[] };
const emptyTokens = (): Tokens => ({ input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 });
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

function sumTokens(rows: readonly ActivityUsage[]): Tokens {
  const total = emptyTokens();
  for (const row of rows) for (const key of TOKEN_FIELDS) total[key] += row[key] ?? 0;
  return total;
}

function modelPrice(model: ActivityModelUsage): Price {
  return { known: model.cost_usd, complete: model.priced && model.cost_usd !== undefined };
}

function sumPrices(prices: readonly Price[]): Price {
  let known: number | undefined;
  for (const price of prices) if (price.known !== undefined) known = (known ?? 0) + price.known;
  return { known, complete: prices.length > 0 && prices.every(price => price.complete) };
}

function memberPrice(member: ActivityMember, models: readonly ActivityModelUsage[]): Price {
  // Buckets break down the aggregate; never add both. Without the member's
  // own total, bucket prices only establish a known subtotal.
  return {
    known: member.cost_usd ?? sumPrices(models.map(modelPrice)).known,
    complete: member.cost_usd !== undefined && models.every(model => modelPrice(model).complete),
  };
}

function verification(task: CompactTaskView): 'pass' | 'fail' | 'unknown' | 'none' {
  if (!task.verify_cmd) return 'none';
  const summary = task.verify_summary ?? '';
  if ((task.verify_failures ?? 0) > 0 || /^verify_cmd (?:failed|timed out)\b/u.test(summary)) return 'fail';
  if (task.status === 'completed' && (task.verify_attempts ?? 0) > 0 && /^verify_cmd passed \(exit 0,/u.test(summary)) return 'pass';
  return 'unknown';
}

/** Only slice already-redacted, unescaped text so neither secrets nor broken Markdown entities cross the boundary. */
function fitField(text: string, limit: number): string {
  if (bytes(text) <= limit) return text;
  const budget = limit - bytes('…');
  let lo = 0;
  let hi = Math.min(text.length, budget);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (bytes(sliceSurrogateSafe(text, 0, mid)) <= budget) lo = mid;
    else hi = mid - 1;
  }
  return `${sliceSurrogateSafe(text, 0, lo)}…`;
}

function escapeCell(text: string): string {
  // Entities keep raw HTML and Markdown delimiters from changing the table.
  return text.replace(/[&<>|\\`\[\]*~]/gu, char => `&#${char.charCodeAt(0)};`);
}

function table(...columns: string[]): string {
  return `| ${columns.join(' | ')} |\n| ${columns.map(() => '---').join(' | ')} |\n`;
}

function row(...cells: string[]): string {
  return `| ${cells.join(' | ')} |\n`;
}

function renderSections(sections: readonly Section[]): string {
  return sections.map(({ header, rows }) => header + rows.join('')).join('\n');
}

/** Keep every heading and the board-wide totals, cutting only at complete row/list-item boundaries. */
function fitSections(sections: Section[], notice: string): string {
  let remaining = MAX_BYTES - bytes(renderSections(sections.map(({ header }) => ({ header, rows: [] }))) + notice);
  const kept = sections.map(({ header }) => ({ header, rows: [] as string[] }));
  const order = [4, 1, 2, 3]; // Open items, task division, member totals, model breakdown.
  function appendRows(index: number, start: number, end: number): void {
    const { rows } = sections[index]!;
    for (let i = start; i < Math.min(end, rows.length); i += 1) {
      const line = rows[i]!;
      const size = bytes(line);
      if (size > remaining) break;
      kept[index]!.rows.push(line);
      remaining -= size;
    }
  }
  // Keep a first row in each populated section, then use the remaining budget
  // for open items and division before lower-priority usage details.
  for (const index of order) appendRows(index, 0, 1);
  for (const index of order) if (kept[index]!.rows.length) appendRows(index, 1, Infinity);
  return renderSections(kept) + notice;
}

/** Deterministic Markdown from journal, activity, and optional live member evidence; never initializes a board. */
export async function generateBoardSummary(board: TaskBoard, options: {
  format?: BoardSummaryFormat;
  locale?: BoardSummaryLocale;
  liveMembers?: readonly BoardSummaryLiveMember[];
  redact: (text: string) => string;
  now?: () => Date;
}): Promise<BoardSummaryResult> {
  const { format = 'handover', locale = 'zh-CN', redact, now = () => new Date() } = options;
  const [snapshot, activity] = await Promise.all([
    board.readSnapshot(), readBoardActivity(board.workspaceRoot, board.stateDir, board.boardId),
  ]);
  const t = (zh: string, en: string) => locale === 'zh-CN' ? zh : en;
  const unknown = t('未知', 'unknown');
  const partial = t('部分已知', 'partial');
  const none = t('无', 'none');
  const noReview = t('无需审查', 'not required');
  // Also remove the known workspace prefix, including slash variants and paths
  // containing spaces. Generic absolute paths (e.g. a member worktree) are hidden too.
  const rootParts = board.workspaceRoot.split(/[\\/]/u).map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'));
  const pathTail = /[^\s"'`()\[\]{}<>|]+/u.source;
  const workspacePath = new RegExp(`${rootParts.join('[\\\\/]+')}(?:[\\\\/]+${pathTail})?`, process.platform === 'win32' ? 'giu' : 'gu');
  const absolutePath = new RegExp(`${/(^|[\s"'`([{=,:;|>])(?:[a-z]:[\\/]|\\{2}|\/{1,2})/u.source}${pathTail}`, 'giu');
  const safe = (value: string): string => conservativeRedact(redactCredentialShapes(redact(value)))
    .replace(workspacePath, REDACTED)
    .replace(absolutePath, `$1${REDACTED}`)
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ')
    .replace(/\p{Surrogate}/gu, '\uFFFD').trim();

  const taskCounts = { completed: 0, in_progress: 0, pending: 0, blocked: 0, interrupted: 0 };
  const reviewCounts = { passed: 0, caught_and_fixed: 0, in_review: 0, changes_requested: 0, pending: 0, not_required: 0 };
  const members = [...activity?.members ?? []].sort((a, b) => a.member_id < b.member_id ? -1 : a.member_id > b.member_id ? 1 : 0);
  const memberData = members.map(member => {
    const models = member.usage_by_model ?? [];
    const aliases = [member.model_alias, member.model_name, ...models
      .filter(model => !(model.model_alias === 'other' && model.protocol === 'other'))
      .map(model => model.model_alias)];
    const evidence = aliases.flatMap(alias => alias === undefined ? [] : [safe(alias)])
      .filter(alias => alias && !alias.includes(REDACTED) && !/^(?:unknown|未知)$/iu.test(alias));
    return {
      id: safe(member.member_id), label: safe(member.label), memberId: member.member_id, createdAt: member.created_at,
      model: [...new Set(evidence)].join(', '),
      usage: member.usage ?? (models.length ? sumTokens(models) : undefined),
      price: memberPrice(member, models),
      models: models.map(model => ({ name: safe(model.model_alias), protocol: safe(model.protocol), usage: model, price: modelPrice(model) })),
    };
  });
  const byMember = new Map(memberData.map(member => [member.memberId, member]));
  const liveByMember = new Map(options.liveMembers?.map(member => [member.member_id, member]));
  let accepted = 0;
  const tasks = snapshot.tasks.map(task => {
    taskCounts[task.status] += 1;
    const review = task.review_status ?? (task.review_model && task.max_review_rounds !== 0 ? 'pending' : 'not_required');
    reviewCounts[review] += 1;
    if (task.accepted === true) accepted += 1;
    // Only an exact recorded member ID can identify the executor's model. The
    // activity document is member-level evidence, not task-level attribution.
    const activityMember = task.owner === null ? undefined : byMember.get(task.owner);
    const model = activityMember?.model ?? '';
    const liveMember = task.owner === null ? undefined : liveByMember.get(task.owner);
    let effort: ReasoningEffort | undefined;
    if (liveMember !== undefined) {
      // An existing activity record may belong to a previous spawn of this ID.
      const generation = activityMember?.createdAt === undefined ? Number.NaN : Date.parse(activityMember.createdAt);
      if (activityMember === undefined
        || (Number.isFinite(generation) && Number.isFinite(liveMember.created_at) && generation === liveMember.created_at)) {
        effort = reasoningEffortOf(liveMember.reasoning_effort);
      }
    }
    const check = verification(task);
    const reasons: string[] = [];
    if (task.status !== 'completed') reasons.push(task.status);
    if (task.accepted !== true) reasons.push(t('未验收', 'unaccepted'));
    if (review === 'in_review' || review === 'changes_requested' || review === 'pending') reasons.push(review);
    if (check !== 'pass') reasons.push(check === 'fail' ? t('验证失败', 'verification failed') : t('未验证', 'unverified'));
    if (!model) reasons.push(t('模型未知', 'model unknown'));
    return {
      task, id: safe(task.id), subject: safe(task.subject), owner: task.owner === null ? '' : safe(task.owner), model, effort,
      check, review, reviewer: task.review_model === undefined ? '' : safe(task.review_model), reasons,
      artifacts: (task.artifact_paths ?? []).map(safe).join(', '),
    };
  });
  const usageRows = memberData.flatMap(member => member.usage === undefined ? [] : [member.usage]);
  const boardUsage = usageRows.length ? sumTokens(usageRows) : undefined;
  const boardPrice = sumPrices(memberData.map(member => member.price));

  function cost(price: Price): string {
    if (price.known === undefined) return unknown;
    const usd = `$${Number(price.known.toPrecision(12))}`;
    if (price.complete) return usd;
    // A partial subtotal of zero is not a zero cost.
    return price.known > 0 ? `${partial} (${usd})` : partial;
  }

  function metrics(usage: ActivityUsage | undefined, price: Price): string[] {
    if (usage === undefined) return [...Array<string>(5).fill(unknown), '—', cost(price)];
    const tokens = TOKEN_FIELDS.map(key => usage[key] ?? 0);
    const read = usage.cache_read_tokens ?? 0;
    const hit = read > 0 ? `${(100 * read / (usage.input_tokens + read)).toFixed(2)}%` : '—';
    return [...tokens.map(String), String(tokens.reduce((a, b) => a + b, 0)), hit, cost(price)];
  }

  function sections(fieldBudget: number): Section[] {
    const cell = (value: string, fallback = none) => value ? escapeCell(fitField(value, fieldBudget)) : fallback;
    const pr = format === 'pr';
    const counts = (keys: readonly string[], values: Record<string, number>) => keys.map(key => `${key}: ${values[key]}`).join(' · ');
    const overview = [
      `# ${pr ? t('PR 描述', 'PR Description') : t('交付交接报告', 'Delivery Handover Report')}`,
      '', `## ${pr ? t('摘要', 'Summary') : t('概览', 'Overview')}`, '',
      `- ${t('看板', 'Board')}: ${escapeCell(safe(board.boardId))}`,
      ...(snapshot.plan === null ? [] : [`- ${t('计划', 'Plan')}: ${snapshot.plan.status} (${t('修订', 'revision')} ${snapshot.plan.revision})`]),
      `- ${t('任务', 'Tasks')}: ${counts(TASK_STATES, taskCounts)} · ${t('总计', 'total')}: ${tasks.length}`,
      `- ${t('审查', 'Review')}: ${counts(REVIEW_STATES, reviewCounts)}`,
      `- ${t('验收', 'Acceptance')}: ${t('已验收', 'accepted')}: ${accepted} · ${t('未验收', 'unaccepted')}: ${tasks.length - accepted}`,
      '',
    ].join('\n');
    const division = `## ${pr ? t('变更与验证', 'Changes & Verification') : t('分工与验收', 'Division & Acceptance')}\n\n`
      + `${t('模型来自成员活动记录，并非单项任务的模型归属。', 'Models are recorded member activity, not per-task attribution.')}\n\n`
      + table(t('任务 ID', 'Task ID'), t('主题', 'Subject'), t('状态', 'Status'), t('执行者', 'Executor'), t('模型', 'Model'),
        t('命令验证', 'Command verification'), t('独立审查', 'Independent review'), t('产物路径', 'Artifact paths'));
    const divisionRows = tasks.map(({ task, id, subject, owner, model, effort, check, review, reviewer, artifacts }) => row(
      cell(id), cell(subject), task.status, cell(owner, unknown),
      effort === undefined ? cell(model, unknown) : `${cell(model, unknown)} (${t('档位', 'effort')}: ${effort})`,
      `${{ pass: t('通过', 'pass'), fail: t('失败', 'fail'), unknown, none }[check]} (${t('尝试', 'attempts')}: ${task.verify_attempts ?? 0}, ${t('失败', 'failures')}: ${task.verify_total_failures ?? task.verify_failures ?? 0})`,
      review === 'not_required' && !reviewer ? noReview : [cell(reviewer, unknown),
        `${t('轮次', 'rounds')}: ${task.review_rounds ?? 0}/${task.max_review_rounds ?? unknown}`,
        task.review_verdict ?? none, review === 'not_required' ? noReview : review].join(' · '), cell(artifacts),
    ));
    const usage = `## ${pr ? t('资源用量', 'Resource Usage') : t('Token / 成本 / 缓存命中率', 'Token / Cost / Cache Hit Rate')}\n\n`;
    const usageCols = [t('输入', 'Input'), t('输出', 'Output'), t('缓存读取', 'Cache read'), t('缓存写入', 'Cache write'),
      t('Token 总计', 'Total tokens'), t('命中率', 'Cache hit rate'), t('成本 (USD)', 'Cost (USD)')];
    const memberTable = usage + table(t('成员', 'Member'), ...usageCols)
      + row(t('看板总计', 'Board total'), ...metrics(boardUsage, boardPrice));
    const memberRows = memberData.map(member => row(
      member.label === member.id || !member.label ? cell(member.id) : `${cell(member.id)} (${cell(member.label)})`,
      ...metrics(member.usage, member.price),
    ));
    const modelRows = memberData.flatMap(member => member.models.map(model => row(
      cell(member.id), `${cell(model.name, unknown)} (${cell(model.protocol, unknown)})`, ...metrics(model.usage, model.price),
    )));
    const open = `## ${t('未完成、阻塞或未验证事项', 'Open Items')}\n\n`;
    const openRows = tasks.filter(task => task.reasons.length > 0).map(task => `- ${cell(task.id)}: ${task.reasons.join(' · ')}\n`);
    return [
      { header: overview, rows: [] }, { header: division, rows: divisionRows },
      { header: memberTable, rows: memberRows },
      { header: modelRows.length > 0 ? table(t('成员', 'Member'), t('按模型细分', 'Model breakdown'), ...usageCols) : '', rows: modelRows },
      { header: open, rows: openRows.length > 0 ? openRows : [`- ${none}\n`] },
    ];
  }

  // Author/reviewer output and raw command text are intentionally excluded;
  // the report prioritizes results and references over potentially long excerpts.
  let markdown = renderSections(sections(Infinity));
  const truncated = bytes(markdown) > MAX_BYTES;
  if (truncated) {
    markdown = fitSections(sections(COMPACT_FIELD_BYTES), `\n> ${t('摘要已截断（64 KiB 上限）。', 'Summary truncated (64 KiB limit).')}\n`);
  }
  return { board_id: board.boardId, format, locale, markdown, truncated, byte_length: bytes(markdown), generated_at: now().toISOString() };
}
