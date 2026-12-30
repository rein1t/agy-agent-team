# 更新日志

<p><a href="../../CHANGELOG.md">English</a> &nbsp;·&nbsp; <strong>简体中文</strong> &nbsp;·&nbsp; <a href="README.md">返回首页</a></p>

本文件记录 Agent Team 的重要变化，风格参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## 1.4.2

以下为 1.4.2 的变更。发布日期与正式状态以 [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) 为准。

### 新增

- **永久删除已归档看板（`team_ui_board_delete`）**：此工具仅供 App 使用，要求 `confirm_board_id` 与看板 ID 完全匹配，并通过 `menuTarget` 授权。`deleteArchivedBoard()` 验证 `.agent-team/<boardId>` 的真实目录链未被重定向，要求存在有效且私有的 `archive.json`，拒绝删除保留的非看板条目；若仍有运行中、空闲或受阻成员，或工作区、交接、执行、验证租约尚未释放，也会拒绝删除。删除时会逐出缓存的看板句柄并使绑定的视图会话失效，将看板移入独占的 `0o700` 隔离目录，按 `(dev, ino)` 核验目录身份后同步删除，不跟随链接。摘要缓存随之失效，`forgetBoard()` 会尽可能从 `recent-boards.json` 移除对应条目。显示已归档看板时，只有「已归档」行提供危险删除操作。模态 `<dialog>` 默认聚焦「取消」，支持按 Escape 取消，并防止重复提交。删除当前看板后会自动恢复视图；删除和归档均按 Windows 或 POSIX 路径形式匹配工作区。简体中文和英文各有 1,580 个本地化键。MCP 服务器提供 62 个工具，其中 46 个仅供 App 使用。

### 修复

- **跨工作区菜单归档与过期视图恢复**：`menuTarget` 将 `switchWorkspaceRoot` 传给 `availableBoards`，仍遵循已批准根目录和 `knownWorkspaceRoots` 的授权规则。归档失败时显示诊断错误码；收到 `TEAM_UI_VIEW_EXPIRED` 时触发 `recoverBoard()`，不重放原写入操作。
- **只读 `git grep` 防护**：拒绝 `--` 之前的 `-O`、含 `O` 的组合短选项，以及 `--open-files-in-pager`（含该长选项的缩写）。
- **验证租约加锁**：`verify-lease.ts` 改用 `proper-lockfile`，不再手动移除锁文件；通过 `onCompromised` 取消验证，串行恢复过期锁，并安全迁移旧版普通文件形式的 `.lock` 条目。
- **本地 CLI 流式回复上限**：`opencode-cli` 和 `dsh-cli` 将累计回复文本限制为 `MAX_LINE`，超限时按格式错误终止子进程的输出流，与 `agy-cli` 和 `gemini-cli` 一致。
- **看板轮询与清理**：仅当交互缩短轮询间隔（`delay < previousDelay`）时，`activatePolling()` 才中止进行中的快照请求，避免持续输入导致轮询迟迟无法完成。`teardownAll()` 中止 `boot()` 中所有 `document` 监听器共用的 `AbortController`。

### 改进

- **发布元数据**：将版本声明统一为 `1.4.2`。

## 1.4.1

以下为 1.4.1 的变更。发布日期与正式状态以 [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) 为准。

### 修复

- **`team-wake` Sidecar 启用检测与心跳回退**：识别 `~/.gemini/config/config.json` 中的 `enabled`、`disabled`、`unconfigured` 三种状态，兼容较新 Antigravity 写入的包含 `{ projectId, schemaVersion: 1 }` 但没有 `enabled: true` 的条目。显式设置 `enabled: false` 时，即使存在有效心跳也保持禁用。未配置时，`readWakeConsumerHealth()` 验证唤醒目录链，仅在消费者未停止且心跳处于有效时间窗口内时才使用心跳判断；因时钟偏差而超出窗口的未来心跳也会被拒绝。`doctor.ts` 将实际唤醒健康状态纳入就绪报告。回归测试验证 `enableSidecarConfig()` 保留 `projectId`、`schemaVersion: 1` 和同级条目。
- **Codex CLI 可执行文件查找**：`CliBinarySpec` 新增仅为 Codex 启用的 `preferPathBeforePlatformCandidates`。Codex 依次查找 `AGENT_TEAM_CODEX_BIN`（严格校验）、`COMMANDCODEX_CODEX_BIN`、`PATH`，最后查找 Windows 上的 Codex Desktop 缓存（`%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe`），避免旧版桌面缓存优先于 `PATH` 中的新版本。`agy-cli` 和 `dsh-cli` 保留原有查找顺序。

### 改进

- **Codex CLI 全局 MCP 隔离**：只读和可写轮次默认都传入 `-c mcp_servers={}`，避免 Codex 在启动时加载无关的全局 MCP 服务器。设置 `AGENT_TEAM_CODEX_ALLOW_GLOBAL_MCP=1` 仅可在可写轮次中显式启用；该设置在只读和复核轮次中无效，也不会传给子进程。
- **托管工作树根目录与 Vitest 隔离**：Windows 默认使用 `%LOCALAPPDATA%\agent-team-wt`（可回退到用户配置文件目录或主目录），避免 Codex 沙箱扫描 `%TEMP%` 的访问控制列表（ACL），也不在目标仓库内创建工作树。POSIX 继续使用 `os.tmpdir()`。可选的 `AGENT_TEAM_WORKTREE_ROOT` 拒绝相对路径、NUL 字节、作为根目录的符号链接或目录联接，以及仓库根目录或其子目录。保留 `agent-team-<member>-*/{worktree,hooks}` 布局，与 `worktree-merge.ts` 的清理和垃圾回收兼容。`active-workspace.ts` 防止托管检出目录覆盖主工作区记录，同时不向轻量 Hook 包引入 Git 工具。若未配置根目录，Vitest 使用临时 `AGENT_TEAM_WORKTREE_ROOT`，并在测试结束时将其删除。
- **发布元数据**：将版本声明统一为 `1.4.1`。

## 1.4.0

以下为 1.4.0 的变更。发布日期与正式状态以 [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) 为准。

### 新增

- **本地 CLI 供应商**：为外部成员新增六个适配器：`codex-cli`、`agy-cli`、`gemini-cli`、`claude-cli`、`opencode-cli` 和 `dsh-cli`。它们共用 `mcp-server/src/external/cli/` 下的可执行文件查找、进程管理、JSONL 流处理、提示词构建、协议元数据和适配器注册表。看板实时显示收到的会话事件，外部成员可在同一 MCP 进程内跨轮次续接 CLI 会话。只读与复核轮次采用各适配器的限制，检测到违规事件或事件流不完整时判定失败；这些检查不能替代宿主隔离，也不执行 Agent Team 的写入范围限制。各适配器声明支持的模型和推理档位选项：Gemini 和 DeepSeek Harness 忽略档位覆盖，DeepSeek Harness 仅接受 `default`，由 CLI 自身配置决定模型。Windows 进程处理支持含空格的路径，并从宿主的 System32 目录查找 `cmd.exe` 和 `taskkill.exe`，不依赖 `PATH` 或 `COMSPEC`。
- **本地 CLI 配置与用量**：`models.json` 中的 CLI 供应商仅接受回环 URL，不接受 `apiKey` 或 `apiKeyEnv`；该 URL 用于标识本地适配器，不是 HTTP 请求目标。子进程仅接收白名单中的宿主环境变量，各供应商可有额外的白名单项。Claude Code 适配器转发中继配置，对所转发的 API Key 和认证令牌值脱敏，并将缓存写入 token 数计入 `cacheWrite`。
- **本地 CLI 模型发现**：`agy-cli` 运行 `agy models`，`gemini-cli` 运行 `gemini models -o json`，`opencode-cli` 运行 `opencode models --pure --verbose`。`codex-cli` 安全读取 `models_cache.json`，上限为 2 MiB；若 `CODEX_HOME` 是完全限定路径，则从该目录读取，否则使用 `~/.codex`。缓存中没有可用条目时，仅返回 `default`。CLI 模型目录统一过滤已知密钥和疑似凭据，结果最多包含 256 个模型。静态回退列表仅包含 `default`，但 `claude-cli` 保留 `default`、`sonnet`、`opus` 和 `haiku` 四个别名。
- **市场发布清单**：新增 `agy-market.json`，声明 `schemaVersion: 1`、Windows、macOS 和 Linux 平台，以及分类和标签，指定 `agent-team.tar.gz` 为预构建发布附件。`scripts/package_release.py` 将该清单纳入两个归档的文件白名单。归档测试检查包内清单，并验证清单缺失时不会生成任何产物。

### 改进

- **项目许可证**：由 `MITNC-1.0` 恢复为标准 MIT 许可证，同步更新 `LICENSE`、`package.json`、`package-lock.json`、双语 README 和 `THIRD_PARTY_NOTICES.md`。
- **通用 CLI 接入与 Codex 兼容性**：运行时、设置页和文档中的通用流程改为按协议处理，不再仅针对 Codex。运行时以 `cliSessionId` 取代 `codexThreadId`，切换到非 CLI 协议或在不同 CLI 协议间切换时清除会话 ID。浏览器使用 `protocol-metadata.ts`，不引入进程适配器或 `node:*` 模块。探测到 Codex CLI `0.180.0` 或更高版本后，使用 `--effort`、只读轮次的 `--web-search disabled` 和新会话的 `--sandbox`。旧版或无法识别的版本回退到 `-c`；续接会话也用 `-c` 设置沙箱模式。
- **Gemini CLI 工作区信任**：对于 Agent Team 已批准的工作区及工作树，适配器在子进程环境中设置 `GEMINI_CLI_TRUST_WORKSPACE=true`。只读轮次仍使用 `--approval-mode plan`。
- **设置与文档**：模型设置提供 10 种协议选项，包含六种本地 CLI 预设，并统一显示各 CLI 供应商的 `cli_unavailable` 诊断。预设下拉菜单使用 `<optgroup>` 将预设分为「本地」和「云端」，分组标题随界面语言实时更新。选项名称移除 `· <category>` 后缀，保留用于区分的括号说明；六种本地 CLI 的显示名称后缀统一为英文 `(Local)`、简体中文 `(本地)`。验证通过的英文和简体中文文案共有 1,566 个本地化键。更新双语 README 和 `skills/agent-team/references/hooks-and-cli.md`，同时让 `SKILL.md` 保持在 10,000 字节以内。
- **发布元数据**：将版本声明统一为 `1.4.0`。

## 1.3.0

以下为 1.3.0 的变更。发布日期与正式状态以 [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) 为准。

### 新增

- **确定性看板交付摘要（`team_board_summary` 和 `team_ui_board_summary`）**：支持以简体中文或英文生成 `handover` 或 `pr` 格式的 Markdown，不消耗 LLM token，也不推测模型或费用。只读获取看板数据，不写入或初始化看板。先脱敏，再按 UTF-8 字节数截断文本且不拆分代理对；隐藏工作区路径及其他绝对路径，转义表格单元格，输出上限为 64 KiB。按 `member_id` 匹配实时 `reasoning_effort`；当存在活动记录时，其 `created_at` 代次也须一致。看板顶栏的导出菜单支持复制到剪贴板，无法复制时显示只读 `<textarea>` 供手动复制。MCP 服务器提供 61 个工具，其中 45 个仅供 App 使用。
- **看板多条件筛选与 `blocked_by` 依赖链高亮**：纯前端关键词搜索覆盖 `id`、`subject`、`owner`、`write_scopes` 和 `artifact_paths`，可用清除按钮或 `Esc` 清空。与仅淡化非焦点任务的聚光灯（`.is-dimmed`）不同，负责人下拉框还会隐藏不匹配的任务并同步聚焦状态。关注及复核筛选涵盖 `blocked`、`in_review`、`changes_requested` 和 `interrupted`。看板显示匹配数量和无匹配结果的提示，并在切换会话或看板时重置搜索、负责人与关注筛选。悬停、聚焦或选中任务时，遍历上下游依赖并避免因环重复访问，仅通过 `data-dep-*` 属性高亮，不重建 DOM 或重新计算 FLIP 布局。等待徽标提示尚未满足的依赖，另可显示被筛选条件隐藏的依赖任务。
- **统计弹窗的成员明细**：按已知费用、费用、总 token 数和成员 ID 排序展示各成员的 token 用量、费用和提示缓存命中率。折叠时显示前 6 条，展开后显示其余条目；可用键盘聚焦并跳转到成员详情。快照未变时不重写 DOM。

### 改进

- **外部成员就地增额与 `reasoning_effort` 切换**：保留 `can_continue` 仅用于轮次续跑的兼容语义；运行时投影、跨进程运行时控制和浏览器快照读取新增安全的提示窗口用量与限额计数、预算续跑资格证据（派生 `can_continue_budget`）以及 `reasoning_effort`。成员详情提供显式的 token 或费用增额表单，要求传入 `expected_created_at`，并拒绝 `unmeasurable` 费用窗口。`team_ui_member_switch_model` / `switchModel` 支持可选的 `reasoning_effort`（`off`、`low`、`medium`、`high`、`xhigh` 或 `max`）。同模型档位可就地切换，但仍受流式输出和溢出锁的约束；切换到不同模型时，若未指定档位，则恢复目标模型的默认档位。
- **双语文案、CSS 体积预算与 CI 运行时**：验证通过的简体中文和英文文案共有 1,556 个本地化键。`liquid-glass.css` 保持在 40 KiB 预算内，保留无障碍回退样式。GitHub Actions 工作流（`ci.yml` 和 `release.yml`）升级到原生运行于 Node.js 24 的 action 版本：`checkout@v7`、`setup-node@v7`、`setup-python@v7`、`upload-artifact@v7` 和 `download-artifact@v8`。
- **发布元数据**：将版本声明统一为 `1.3.0`。

## 1.2.0

以下为 1.2.0 的变更。发布日期与正式状态以 [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) 为准。

### 改进

- **任务看板**：MCP App 是唯一的可视化看板。旧版 Sidecar 网页看板已移除，`team-wake` 仍在后台提供自动唤醒。
- **只读工具**：原生 `read_file`、`list_dir` 和 `grep_search` 不再触发活动 Hook。
- **看板刷新与会话跳转**：快照未变时可返回精简响应，App 在空闲时降低轮询频率。请求失败后延迟重试，并重新获取完整快照。原生会话跳转使用 MCP App 的宿主能力；无法打开时，App 会复制会话 URI，或显示 URI 供手动复制。
- **工作区搜索**：`grep_search` 和 `find_files` 默认跳过 `dist`、`build`、`.next`、`target`、`.venv` 和 `coverage`。显式传入 `path` 仍可搜索这些目录。

## 1.1.2

以下为 1.1.2 的变更。发布日期与正式状态以 [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) 为准。

### 改进

- **看板刷新**：生成快照时并行读取任务、活动和原生会话数据；刷新时复用未变动的任务行、活动条目和团队拓扑节点。
- **任务日志与成员会话记录**：重复读取时复用已验证的数据，增量解析新增条目，必要时回退到完整读取。
- **启动与打包**：MCP、看板命令行与 Team Wake Sidecar 按需加载较重的组件；订阅相同事件的 Sidecar 客户端共享轮询，构建产物采用精简的模型目录和优化后的内置头像图片。

### 修复

- **Chibi Doll 头像**：去除发丝缝隙和头像轮廓处残留的白底。
- **快照脱敏**：看板快照中的模型字段先脱敏，再截短用于显示。
- **看板清理竞态**：清理与任务写入共用 journal 锁，遇到锁被占用的看板则跳过。清理在锁内重放 journal，再提交归档标记，避免在活动检查期间新建或重开任务的看板被误归档。
- **归档异常处理**：无法确认锁身份时保留该锁。归档标记提交后，目录复验或锁释放失败不会改变归档回执。
- **MCP App 文本回退**：当宿主保留 `_meta` 但不提供 `structuredContent` 时，App 可从 JSON 文本响应中读取看板数据、分页结果、运行策略和清理结果。

## 1.1.1

以下为 1.1.1 的变更。发布日期与正式状态以 [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) 为准。

### 新增

- **GitHub 风格 Markdown**：共享 UI 渲染器（`mcp-server/ui/markdown.ts`）仅使用 `marked` 18.4.2 对源码进行词法分析，并直接构建 DOM。支持列对齐表格、删除线（`<del>`）、不使用 `<input>` 的任务列表复选框，以及嵌套的行内格式。原始 HTML、实体、链接和图片均按字面保留；渲染器不使用 `innerHTML`，不创建 `<a>`、`<img>` 或可执行标签。`THIRD_PARTY_NOTICES.md` 已列出 `marked` 及其 MIT 许可证。
- **复制产物路径**：可在「设置 → 外观」中选择复制格式。偏好保存在 `localStorage`，默认复制项目相对路径；完整绝对路径采用工作区对应的 Windows 或 POSIX 分隔符。按住 `Shift` 点击产物路径，可仅在本次复制时切换格式。

### 改进

- **Liquid Glass 2.0 样式覆盖**：扩展到 `.toast`、`.status-card`、`.meta-chip`、`.task-chip`、`.board-focus` 和内联确认及预览容器，并为减少动态效果、降低透明度、提高对比度和强制颜色模式提供无障碍回退。玻璃样式不影响 `solid-minimal`。
- **精简双语文案**：移除简体中文和英文界面及后端消息中重复的免责声明，保留可操作的安全与数据丢失提示。`scripts/verify-i18n.mjs` 校验 1,543 个语言键。
- **插件图标**：`assets/logo.png` 采用透明背景的 Liquid Glass 圆角方形徽标，配有更大的立体金色皇冠与青蓝色队友节点。
- **发行元数据**：版本声明统一为 `1.1.1`。

### 修复

- **自动复核轮次用尽后的人工复核**：修复超过 `max_review_rounds` 后重新提交返工结果导致的死锁。`RuntimeReview.triggerAutomatedReviewIfConfigured` 和 `RuntimeRecovery.recoverReviewTasks` 均将超限的提交（`currentRounds > maxRounds`）置为 `blocked`。看板严格校验这一挂起操作（`task-board.ts` 中的 `appendHistory: false`），保留作者输出、`review_history` 和尝试次数，不会重复唤醒 Lead。未到人工复核硬上限时，任务标记为 `manual_required`，因此第 9 轮挂起后仍可在第 10 轮人工批准；第 10 轮用尽后，Lead 须通过 `reopen` 开启新一轮复核周期。

## 1.1.0

以下为 1.1.0 的变更。发布日期与正式状态以 [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) 为准。

### 新增

- **简体中文与英文界面**：新增零依赖的 `mcp-server/ui/i18n/` 模块，包含 1,546 个双语文案键；`scripts/verify-i18n.mjs` 提供六项校验门禁；后端新增结构化 `*_i18n` 字段，保留现有响应。全局 `~/.gemini/config/agent-team/ui-preferences.json` 持久化语言偏好，在 MCP App 与 Sidecar 间同步。自动模式按 URL `?lang=` → `hostContext.locale` → 浏览器语言偏好 → `zh-CN` 解析。
- **第三方声明与致谢**：源码仓库及 ZIP、TAR.GZ 两种预构建包均包含 `THIRD_PARTY_NOTICES.md`。通过五个入口的 esbuild metafile 实扫，确认 45 个非开发运行时依赖打包进 `dist/`，其中 `retry` 有两个版本；声明还涵盖浏览器包内的 `@modelcontextprotocol/ext-apps` 和内置 LobeHub Icons 素材。两份 README 末尾均新增致谢，并注明这是独立社区插件，与 Google 或 Google Antigravity 无隶属关系，也未获其赞助或背书。
- **六张本地化截图**：基于 `panel-wake-fixes` 演示的脱敏离线重构，替换两份 README 的截图，每种语言三张，分别存放在 `assets/screenshots/en/` 与 `assets/screenshots/zh-CN/`。

### 改进

- **双语文档结构**：默认英文版 `README.md`、`CHANGELOG.md`、`AVATAR-PACK-SPEC.md` 和 `CONTRIBUTING.md` 统一放在根目录，简体中文版统一放在 `i18n/zh-CN/`。`plugin.json` 的 `suggestedPrompts` 与英文入口统一。两份 README 均精简导航与导语，将打包细节及底层审批与凭证策略移入折叠区，并更新交互指引与自检命令。
- **项目许可证**：原创代码与文档从 MIT 改用源码可用的 MIT + NO CLAUDE License（`MITNC-1.0`、`LicenseRef-MITNC-1.0`）。根目录 `package.json` 声明 `"license": "SEE LICENSE IN LICENSE"`。打包的第三方依赖与内置 LobeHub Icons 素材保留各自原有的开源许可证（见 `THIRD_PARTY_NOTICES.md` 与素材的 `NOTICE.txt`）。
- **发行元数据与打包**：版本声明统一为 `1.1.0`。打包白名单与两套 Python 测试均覆盖六张本地化截图和 `THIRD_PARTY_NOTICES.md`，并用排除哨兵检查确保旧截图不会进入归档。

### 修复

- **多项目并行防抢占**：仅当目标工作区存在 `.agent-team` 时，Hook 才更新 `active-workspace.json`。前端保护有运行中成员、显式打开或手动切换的看板，防止另一项目在途的 `selectBoard` 或 `recoverBoard` 响应覆写当前看板列表。
- **Lead 重绑与 `team-wake` 诊断**：同一 Lead 会话可在锁内重绑至另一看板并原子更新绑定索引，旧绑定也在锁内清理。禁止跨角色互转，Hook 在活动锁内复验绑定。持久看板启用 `team-wake` 但未绑定 Lead 时，`spawn`、`message`、`wait` 统一返回 `sidecar_wake_active: false` 与 `wake_inactive_reason: "lead_not_bound"`。
- **告警关闭状态稳定且可持久化**：节点签名去除动态时间戳。`dismissedAttentionKeys` 持久化至 `localStorage`，按 FIFO 保留最多 200 条，并清理同一看板上已解除的告警。已不可操作且无未完成任务的历史 `blocked` 外部节点，仅在满足同等严格的证据要求时才静音。
- **成员详情顶栏**：移除正文中重复的 96px 头像，将成员元信息与轮次统计移入 `#member-head`。`#member-mini` 保留原画与像素画切换，并在三种状态及语言切换时保持同步。
- **重复的 Sidecar Web UI 入口**：`sidecars/team-wake/sidecar.json` 改为无头模式（`has_web_ui: false`），保留无头唤醒功能及 `web-ui.mjs`。
- **看板下拉菜单与英文窄屏布局**：归档、清理或切换显示时，`renderBoardMenu()` 原地刷新菜单，保留打开状态、滚动位置和焦点。英文窄屏下，底部按钮可正确换行。
- **Diff 导航**：`.diff-file-nav` 按父目录将文件归入可折叠的 `<details>` 清单，达到八个文件时提供路径筛选。未跟踪（`??`）文件缺少数据时不显示伪造的 `+0 −0`；Diff 按需加载时更新计数。展开的抽屉不再重复显示标题。
- **Diff 文件打开与剪贴板回退**：界面检查宿主是否支持 `app.openLink`；不支持时复制绝对路径并显示本地化 Toast，保留 `[redacted]` 守卫。全站统一使用 `copyText` 剪贴板回退实现。

**验证边界：** 已在当前 Antigravity 桌面宿主实测确认 3 个 `app-only` 写工具（`team_ui_approval_save`、`team_ui_plan_decide`、`team_ui_task_review`）均被宿主层拦截（`is not enabled`）。

## 1.0.2

以下为 1.0.2 的变更。发布日期与正式状态以 [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) 为准。

### 修复

- **只读成员的 Git 参数守卫（P1-1）**：按参数出现在 Git 子命令前还是后分别判断，恢复 `git status -u`、`git diff -C` 和 `git grep -c` 等只读查询。子命令前的目录与配置覆盖等全局选项，以及子命令后的 `--output`、`--ext-diff` 等受限选项和分支写操作，仍会被拒绝。

## 1.0.1

以下为 1.0.1 的变更。发布日期与正式状态以 [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) 为准。

### 修复

- **搜索与抓取**：项目和草案不能为受保护绑定自行授权读取宿主环境变量；受保护的自定义绑定只能在用户控制且工作区不可改写的全局 `~/.gemini/config/agent-team/web-tools.json` 中管理，固定官方组合仍可按原规则使用。设置界面不能新增、改绑、清除或删除这类全局绑定，也不能改动全局复用授权；保存项目不会复制全局手填凭证。每次请求前都会重新核对授权，抓取还会在目标解析后、回退前再核对；自动选择时会跳过被拒的提供方，受拒路由不会发送请求或改用直连。「待全局确认」表示该绑定未获全局授权，并非缺少 Key；启用或保留受保护凭证前，先核实已有全局配置的来源与授权。旧项目项不会自动迁移或复制凭据，可在原条目上修正为受支持的绑定或删除。
- **一键体检**：将运行版本与插件自身的 `plugin.json`、`package.json` 中可读取的版本逐一比较，不使用业务项目的同名清单补位。任一读到的清单版本不匹配，或已连接的 MCP 运行时报告不同版本时，会给出警告。若无此类不匹配且至少读到一份自身清单的版本，摘要会报告清单一致；这不代表两份清单都已验证。
- **严格审批与复核**：`strict` 下只能在看板批准或驳回当前计划修订，批准前必须完整展示同一修订的任务。人工复核仅对服务端确认为 `manual_required` 的当前任务修订开放；`strict` 下只能在看板录入人工判词，审阅者仍在运行或状态不明时不可代录。
- **审批策略**：未显式设置可信的 MCP 进程环境覆盖时，全局 `strict` 是项目审批的下限；读取失败、解析失败或无效的审批配置按 `strict` 处理并报告错误。

### 兼容性

- 移除模型工具 `team_approval_set_mode`，请改用看板设置。旧参数 `confirmed_by_user` 不再授予审批权限；`strict` 下模型不能通过 `team_plan_decide` 或 `team_task_update(action=review)` 写入计划决定或复核判词。

**验证边界：** 保存审批模式、决定计划与记录人工复核判词的三个 UI 写入口预期只供看板使用，不供普通模型工具调用。SEC-002A 按风险接受关闭，本版跳过真实 Antigravity 宿主隔离实测，未确认实际隔离。SEC-002B 不防御同一账户下拥有任意 Shell 或磁盘写权限的进程篡改插件，也不保证自然人身份或实际操作。

正式发布后，请在 [GitHub 的 v1.0.1 发行页面](https://github.com/rein1t/agy-agent-team/releases/tag/v1.0.1) 查看升级和校验步骤、发布日期及最终附件。

## 1.0.0

以下为 1.0.0 的变更。发布日期、正式状态与最终附件以 [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) 的 `v1.0.0` 条目为准。

### 新增

- 重写[中文首页](README.md)并新增完整的[英文版](../../README.md)，两页顶部可互相切换；加入三张 Skyglass 离线示例截图（深色合屏、两轮复核、浅色窄屏，均使用模拟数据）。新增中英文更新日志，顶部互链并可返回同语言首页。
- 新增本地版本检查、打包与独立 MCP 校验：按同一白名单载荷生成 ZIP 与通用 `agent-team.tar.gz`，分别独立解包、校验内容并各自执行一次独立 MCP 握手；四件附件固定为 `agent-team-v1.0.0.zip`、`agent-team-v1.0.0.zip.sha256`、`agent-team.tar.gz`、`agent-team.tar.gz.sha256`。手动安装首选 ZIP；`agent-team.tar.gz` 供要求 `.tar.gz` 附件的市场渠道使用，不是 GitHub 自动生成的源码压缩包。
- 新增源码仓库贡献指南 `CONTRIBUTING.md` 和只读 CI：在 Windows 与 Ubuntu 上检查版本、安装、类型、构建、测试、打包和 MCP。
- 新增 Release 草稿工作流定义：发布需单独授权；只有通过验证的新标签事件才会创建草稿并绑定四件资产及其各自的 SHA-256，手动演练只读，不会自动正式发布。

### 改进

- 预构建 ZIP 与 tar.gz 内的 `package.json` 投影为最小运行时元数据，只保留 `name`、`version`、`type`、`license`、`engines`、`private`、`description`，不含 `scripts` 或 `dependencies`、`devDependencies`、`optionalDependencies` 等声明；打包不改写源码清单，其余文件逐字节保持原样。
- 安装说明与贡献指南改为四件资产与双握手契约：手动安装首选 ZIP，两包同一载荷、各自独立校验并执行独立 MCP 握手，两个校验文件各自对应；说明可选 `sharp` 不随预构建包分发（缺少时仅可选 PNG 像素化不可用，内置头像与常规运行不依赖它），TypeScript、esbuild、Vitest 等构建测试依赖只在源码安装。
- 测试只收集根目录 `mcp-server/tests`，并忽略根目录下的本地隔离目录；液态玻璃样式统一使用 LF 换行，避免 Windows 检出差异。
- 当前版本声明同步至 `1.0.0`。

### 修复

- 将 Aux Pane 入口声明移至 `sidecars/team-wake/sidecar.json` 的 `ui_config.views`，修正官方 CLI 1.5.32 会忽略旧顶层 `entrypoint` 字段的问题。
- 修复 390px 窄视口下活动栏底部实时动态按钮右端被裁切的问题。
- 唤醒 Sidecar 的配置读取、写入与手动复制示例均只使用当前插件清单身份对应的 `sidecars` 键：正式安装为 `agent-team/team-wake`，实验安装 `rein1t--agent-team` 为 `rein1t--agent-team/team-wake`；不向另一个名字回退，不要混用两套键。
- 修正头像 ZIP 导入对 raw Deflate 流后完整尾随字节的拒绝，使不同解压实现保持一致；仅在当前测试范围内验证，不代表所有环境均已验证。
- 兼容实验安装名：本插件以 `rein1t--agent-team` 安装时，Hook 按自身 `plugin.json` 清单精确绑定作用域名 `rein1t--agent-team_task-board`，`agent-team` 安装继续使用短名 `agent-team_task-board`；两者均兼容 lazy `call_mcp_tool` 与 eager `mcp_…` 调用，覆盖计划批准/拒绝、任务完成与成员外部消息识别。这只是安装名兼容，不代表已上架或收录于任何市场。已知限制：
  - 命名与校验：AGY Market 是社区目录，并非 Google 官方市场，其命名规则用双连字符连接命名空间与插件名；Google 官方严格 kebab-case 要求不允许双连字符。官方 CLI 1.5.32 对短名 `agent-team` 校验零警告；实验名默认安装成功，但 `--strict` 就双连字符和工具名前缀长度给出两条告警并非零退出。
  - 工具名与前缀：本版将四个仅供应用调用的头像包导入工具由 `team_ui_avatar_pack_import_*` 改为 `team_ui_avatar_import_*`，实验名下最长完整名 62/64，已不超单名上限；但由安装名与服务键组成的 34 字符前缀 `mcp_rein1t--agent-team_task-board_` 仍触发通用长度预算告警，真实桌面能否加载该作用域也未验证。
  - 使用与升级：优先使用规范短名 `agent-team`，不要自行修改插件名来规避这些限制；从旧版升级请整包同步更新并重载界面，勿混用新旧文件。

## [0.7.5](https://github.com/rein1t/agy-agent-team/releases/tag/v0.7.5) - 2026-12-17

发布：Agent Team v0.7.5｜全页看板与跨项目恢复

### 新增

- 在 Antigravity 左侧「插件」菜单提供独立的全页看板：无需先发送聊天消息即可查看已有任务看板，右侧 Aux Pane 继续保留。
- 新增项目 MIT 许可证与第三方图标声明，并统一显示名称和图标。

### 改进

- 手动打开看板时只恢复已有看板，不自动创建默认看板。
- Worker 与 Reviewer 默认沿用宿主模型设置，并优先遵循用户明确指定的模型；更新自动唤醒与降级等待指引，避免重复设置兜底计时器。

### 修复

- 宿主工作区查询失败时可以重试，不会误选上次使用的项目。
- 在同一视图中快速切换同名的跨项目看板时，保留各自未发送的直发和转达草稿；全页没有聊天能力时仍可编辑和复制草稿。

## [0.7.4](https://github.com/rein1t/agy-agent-team/tree/v0.7.4) - 2026-12-16

起始标签 `v0.7.4`（Agent Team v0.7.4）对应初始提交 `1c03672`。

- 提供原生子代理与可选外部模型成员共享的持久化任务板：Lead 提交计划、分配任务并核对结果，成员按依赖与写入范围并行工作；只用原生成员时无需配置第三方模型。
- 已包含审批、任务版本、验收与独立审阅、隔离工作树与手动合入、外部模型授权与预算、排障和本地验证等说明。
- 按职责拆分外部成员运行时，原有公开入口和配置保持不变，无需调整现有配置。
