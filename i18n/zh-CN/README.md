<div align="center">

<p><a href="../../README.md">English</a> · <strong>简体中文</strong></p>

<img src="../../assets/logo.png" alt="Agent Team 标志" width="132" />

<h1>Agent Team</h1>

<p><strong>把计划审批、任务依赖、并行开发、独立复核与实时协作看板带进 Google Antigravity。</strong><br />
<sub>原生成员零配置即可使用，也能按需编排多家供应商的外部模型。</sub></p>

<p>
  <a href="https://github.com/rein1t/agy-agent-team/releases"><img src="https://img.shields.io/badge/version-v1.3.0-f59e0b?style=flat-square" alt="版本 v1.3.0" /></a>
  <a href="https://antigravity.google/"><img src="https://img.shields.io/badge/Antigravity-Plugin%20%2B%20MCP%20App-4285f4?style=flat-square" alt="Antigravity Plugin + MCP App" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node.js-%3E%3D22.19.0-339933?style=flat-square&amp;logo=nodedotjs&amp;logoColor=white" alt="Node.js >= 22.19.0" /></a>
  <a href="../../LICENSE"><img src="https://img.shields.io/badge/license-MITNC--1.0-red?style=flat-square" alt="MITNC-1.0 许可证" /></a>
</p>

<p><a href="#安装">安装</a> &nbsp;·&nbsp; <a href="#一次协作示例">协作示例</a> &nbsp;·&nbsp; <a href="#常用能力">常用能力</a> &nbsp;·&nbsp; <a href="#看板与设置">看板与设置</a> &nbsp;·&nbsp; <a href="#外部模型与隐私">外部模型</a> &nbsp;·&nbsp; <a href="#排障速查">排障</a> &nbsp;·&nbsp; <a href="CHANGELOG.md">更新日志</a></p>

</div>

版本 `1.3.0`。Lead 提交计划，获批后任务进入共享的持久化看板，依赖、任务修订和写入范围都在板上可查。验证及必要的独立复核通过后，下游任务才会启动。原生成员无需额外的 API Key；外部模型须按项目明确授权。

> **最快上手**：从 [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) 的 `v1.3.0` 条目下载 `agent-team-v1.3.0.zip`（手动安装首选，不要选 Source code）→ 解压到直接包含 `plugin.json` 和 `dist/` 的目录 → 在该目录运行 `agy plugin validate . --strict` 与 `agy plugin install .` → 重启 MCP 并新开对话。详细步骤见[安装](#安装)，随后可直接复制[示例提示词](#一次协作示例)发起首次协作。

<p align="center">
  <img src="../../assets/screenshots/zh-CN/board.png" alt="深色协作看板：任务分列与团队拓扑，展示 Team Lead、Claude 娘、DeepSeek 娘、GPT 娘和 Qwen 娘" width="100%" />
  <br />
  <sub><strong>团队协作全景</strong> · 基于 <code>panel-wake-fixes</code> 修复任务重构的脱敏离线演示，未运行真实模型，不含私人凭据。 · <a href="https://github.com/rein1t/agy-agent-team/blob/main/assets/screenshots/zh-CN/board.png">在 GitHub 查看原图</a></sub>
</p>

## 安装

前置环境：已安装 Google Antigravity 与可用的 `agy` 命令，以及 **Node.js ≥ 22.19.0**。若从源码构建另需 npm；源码安装与 `worktree` 模式需要 Git；流程测试需要 Python 3.11+。

### 预构建 ZIP（手动安装首选）

1. 从 [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases) 的 `v1.3.0` **Assets** 下载 `agent-team-v1.3.0.zip`；**不要选 GitHub 自动生成的 `Source code (zip)` / `Source code (tar.gz)`**（二者只是未构建的源码快照，不含 `dist/`）。1.3.0 的四件附件固定为 `agent-team-v1.3.0.zip`、`agent-team-v1.3.0.zip.sha256`、`agent-team.tar.gz`、`agent-team.tar.gz.sha256`。
2. 建议先校验：用 `Get-FileHash .\agent-team-v1.3.0.zip -Algorithm SHA256`（或 `sha256sum -c agent-team-v1.3.0.zip.sha256`）比对同目录的 `agent-team-v1.3.0.zip.sha256`；tar.gz 使用 `agent-team.tar.gz.sha256`。每个校验文件只对应自己的归档。
3. 解压到独立目录，确认该目录**直接包含** `plugin.json`、`mcp_config.json` 与 `dist/`。若解压多出一层目录，进入里层再执行命令。
4. 在该目录运行：

   ```powershell
   agy plugin validate . --strict
   agy plugin install .
   agy plugin list --json
   ```

5. 在 Antigravity 中打开 **Customizations → Installed → Agent Team → MCP** 重启服务，然后**新开对话**。看板可从左侧栏 **Plugins → Agent Team** 或右侧 **Aux Pane** 打开；也可让 Lead 调用 `team_ui_open` 指定 `workspace_root` 和 `board_id`。首次手动打开仅恢复已发现的看板，请先在对话中发起一次协作。
6. **更新插件**：下载新版 ZIP、解压重装，再重启 MCP 并新开对话。Windows 下若提示文件被占用，先退出 Antigravity，再运行 `agy plugin install .`。

<details>
<summary><b>预构建包结构与 tar.gz 说明</b></summary>

`agent-team.tar.gz` 与 `agent-team-v1.3.0.zip` 是**同一载荷**的两种归档：解包后的文件集合与逐文件字节一致，供要求 `.tar.gz` 附件的市场渠道使用（手动安装首选 ZIP）；`tar -xzf agent-team.tar.gz` 解压后按同样步骤安装。它不是 GitHub 自动生成的 `Source code (tar.gz)` 源码快照。生成时两包分别独立解包校验，并各自执行一次独立 MCP 握手；全部通过后才写入四件，任一校验或握手失败均不产出，且不覆盖已有同名输出。

> [!NOTE]
> 预构建 ZIP 与 tar.gz 都包含完整 `dist/`，**不要**在解压目录执行 `npm ci`、`npm run build` 或 `npm test`：包内没有 `mcp-server/src`、测试、`node_modules` 或构建依赖，不是源码 checkout；也不要只单独替换 `dist/ui/task-board.html`。
>
> 包内 `package.json` 仅保留 `name`、`version`、`type`、`license`、`engines`、`private`、`description`，不含 `scripts` 与依赖声明；打包不改写源码清单。可选 `sharp` 也不在预构建包中：插件、任务板、内置头像与静态头像包不依赖它，缺少时仅头像上传的可选 PNG 像素化（`pixelate`）和源码 `scripts/pixelize-avatars.mjs` 不可用。`typescript`、`esbuild`、`vitest` 等构建与测试依赖只在源码 `npm ci` 安装。

</details>

### 源码安装

```powershell
git clone https://github.com/rein1t/agy-agent-team.git agent-team
cd agent-team
npm ci
npm run build
```

`npm run build` 会检查服务端与浏览器端 TypeScript，并生成 MCP 服务、Hooks、头像资源与 `dist/ui/task-board.html`。构建完成后，按上文执行 `agy plugin validate . --strict`、`agy plugin install .`、`agy plugin list --json` 并重启 MCP。拉取更新后需重新构建、验证、安装并重启 MCP；改代码或跑测试请看[开发与自验](#开发与自验)。构建与测试依赖及可选 `sharp` 只在源码 checkout 通过 `npm ci` 安装，不在预构建归档中。

## 一次协作示例

假设你要给仓库里的 API 客户端加上“请求失败后按退避重试”，顺带补回归测试和文档。在 Antigravity 对话中粘贴下面这条提示词：

```text
/agent-team 给当前仓库的 API 客户端加“请求失败自动重试”。先提交计划：拆成实现重试与退避、补回归测试、更新使用说明三项任务，写明依赖、写入范围、验证命令和独立复核。实现与测试用原生成员，文档等测试通过后再开始。结束后给我证据和遗留风险。
```

审批与执行节奏取决于实际生效的审批模式：默认 `follow-host` 遵循宿主授权，`strict` 要求你在看板中对当前计划修订明确作出决定，`auto` 在提案时自动通过。以下是该示例的**正常流转路径**（实际表现以生效模式与运行结果为准）：

| 阶段 | 看板上能看到什么 | 这一步你得到什么 |
| --- | --- | --- |
| **审批前** | 计划入口或「待你处理」提示草稿待处理；点开可审阅同一修订下全部任务的描述、依赖关系、写入范围、验证配置（命令与超时）及审阅设置 | 尚未创建可领取任务，也未启动任何成员。`strict` 下请在看板审阅后决定，聊天确认不能代替；批准计划本身不会自动启动成员 |
| **批准后** | 计划变为已批准，三项任务以「待办」落地；Lead 绑定原生成员后，拓扑区出现 Lead 与成员节点 | 成员按 `blocked_by` 顺序领取任务，每次更新携带 `expected_revision`；原生成员继承宿主模型，零外部配置；写入范围冲突仅作告警 |
| **验收时** | 任务详情展示交付说明、验证记录、逐轮审阅判词与本次 Diff | `verify_cmd` 运行通过；**配置 `review_model` 且审阅轮数非零时**才要求独立复核；当前修订满足 `accepted: true` 后才放行下游文档任务 |

<p align="center">
  <img src="../../assets/screenshots/zh-CN/review.png" alt="「多项目防抢占与异步竞态修复」的两轮复核：首轮退回返工，第二轮通过并附 Vitest 验证命令" width="100%" />
  <br />
  <sub><strong>用插件复核自己的改动：两轮独立复核</strong> · 这是本插件 <code>panel-wake-fixes</code> 修复任务的脱敏离线复现，展示同样的复核闭环：首轮发现跨项目看板竞态并要求修改，第二轮确认修复、附上 Vitest 验证命令。上面的 API 重试提示词可作为你自己项目的入门模板。 · <a href="https://github.com/rein1t/agy-agent-team/blob/main/assets/screenshots/zh-CN/review.png">在 GitHub 查看原图</a></sub>
</p>

协作过程中的几条关键边界：

- **独立复核与会话绑定**：Lead 调起原生成员（`team-worker` / `team-reviewer`）并绑定真实会话 UUID 后才发消息。复核者须独立且只读，最终回答首行须为 `APPROVED:` 加依据，或 `CHANGES_REQUESTED (P1):` 加修改意见；拒答、截断、异常或冲突均不通过，`reopen` 后旧结论自动失效。
- **审阅入口不可用时**：遇到 `TEAM_REVIEW_EXECUTOR_UNAVAILABLE`，任务保持进行中。成员只补存一次未登记的进展和产物路径，随即停下向 Lead 报告——不要重复 `complete`、换入口重试、冒充 Lead 或关闭审阅。Lead 核对后改走已授权且可执行审阅的路径，或明确报告阻塞。
- **交付与产物路径**：长报告写在项目内 `.agent-team/artifacts/<board_id>/`，`output` 只写结论，引用登记到 `artifact_paths`（最多 8 条、每条 ≤240 字符，须为工作区相对路径，禁止绝对路径、`..`、控制字符和工作区外链接）。成员间消息不等于任务更新、文件传输或分支合并。

## 常用能力

| 能力 | 核心机制 |
| --- | --- |
| **计划与依赖** | 支持 `blocked_by` 任务 DAG、`write_scopes`、`verify_cmd`、`review_model`；单计划上限 256 项 / 400 KiB。 |
| **任务版本与派工** | 按 `list → get → claim → complete` 流转，每次写入须带最新 `expected_revision`；Lead 可带交接改派；`reopen` 后旧审阅失效。 |
| **原生与外部成员** | 原生 `team-worker` / `team-reviewer` 继承当前宿主模型；外部成员按项目、别名与端点授权，可细控工具权限、只读、预算与 `worktree`。 |
| **实时看板** | 集成成员拓扑、状态分列、待处理提醒、实时动态与费用/缓存统计；支持查看交付、逐轮审阅、验证记录、成员对话与 Diff。 |
| **隔离工作树** | `workspace_mode: "worktree"` 在独立工作树施工且不自动合并；冲突预检后由人工选择 Squash 或 Merge，清理严格依据创建证据与安全条件。 |
| **预算与诊断** | 默认编码 60 轮 / 只读 30 轮；通过 `team_external_status` 查看用量与 `budget.exhausted`；内置一键体检、看板归档/清理与残留 Worktree 清理。 |

## 看板与设置

**打开方式**：左侧栏 **Plugins → Agent Team** 的独立全页和右侧 **Aux Pane** 的 **Agent Team** 面板均由 MCP App 提供。Lead 也可调用 `team_ui_open`，传入项目绝对路径 `workspace_root` 与 `board_id`。启用后，`team-wake` Sidecar 仅以无头模式（`has_web_ui: false`）负责自动唤醒，不提供 Web UI，也不会在插件菜单中添加重复的 **Agent Team** 入口。

手动打开只恢复已发现的看板，不会自动新建或记住默认看板。可通过顶栏切换项目/看板、点击「显示归档」或「重试」；尚未建板时，先在对话里指定项目与 `board_id`。独立全页不绑定当前对话，无法发快捷消息或请求转达，但未发送的草稿会保留并支持复制回对话。外部成员的实时操作仍受运行时权限约束。

- **主视图与筛选**：顶栏汇集统计信息与「待你处理」（权限/高风险、写域冲突、计划草稿、阻塞/中断）；主区域可在「合屏 / 仅拓扑 / 仅任务」间切换，任务按状态筛选，底部动态按「全部 / Team Lead / 其他」过滤。右侧详情在宽屏 ≥760px 时与左侧看板并行操作，窄屏时覆盖展开。
- **看板焦点与告警静音**：其他项目的活动不会抢占有成员正在运行或你手动切换到的看板。关闭告警横幅后，静音设置保存在本地，重新加载仍然有效；同一看板上的告警解除后，自动清理对应的静音记录。
- **详情与 Diff**：默认速览，点「最大化」阅读完整交付、逐轮审阅、验证记录或队友对话；按一次 Esc 还原，再按一次关闭。文件列表可直接跳转 Diff；可折叠的文件目录按父目录分组，至少有 8 个文件时提供路径筛选。补丁可折叠，也可切换换行。如果 MCP App 宿主不支持在编辑器中直接打开文件，则改为复制绝对路径并弹出提示。汇总补丁上限 16 KiB，单文件按需读取上限 64 KiB；旧记录缺少逐轮正文时仅展示已有证据。
- **费用与缓存统计**：费用为估算值或供应商回报（USD，非最终账单）；存在缓存读写时展示读取量与命中率（`读取 / max(未缓存输入 + 读取, 1)`，按全板总量计算）。未计价或未报告费用不等于免费。

<p align="center">
  <img src="../../assets/screenshots/zh-CN/sidebar.png" alt="panel-wake-fixes 浅色窄屏看板上四位成员的任务进度" width="360" />
  <br />
  <sub><strong>四位成员的进度</strong> · <code>panel-wake-fixes</code> 脱敏离线演示的浅色窄屏预览，不是实际 IDE 截图。 · <a href="https://github.com/rein1t/agy-agent-team/blob/main/assets/screenshots/zh-CN/sidebar.png">在 GitHub 查看原图</a></sub>
</p>

| 设置页签 | 主要配置项 |
| --- | --- |
| **外观与头像** | 材质可选液态玻璃（默认）或极简实色；主题默认「跟随宿主（实验性）」，也可锁定浅色或深色；内置头像包 `chibi-doll`（默认）、「原厂商 Logo（社区测试包）」1.0.0 或全局 ZIP 导入（切换不改已有成员绑定）；「显示手动 Worktree 合入控件」默认关闭；「界面语言」可选「跟随系统（自动）」、简体中文或 English。 |
| **模型与联网** | 「模型供应商」与「搜索与抓取」，支持保存至全局或当前项目；受保护的 Web 自定义凭证绑定只能在用户控制且工作区不可改写的全局 `~/.gemini/config/agent-team/web-tools.json` 中管理。 |
| **编排与策略** | 审批模式与作用域、为 `team-wake` Sidecar「一键写入配置启用」（再点一次确认）、运行策略。 |
| **诊断与维护** | 一键体检（比较运行中插件自身的 `plugin.json`、`package.json` 与独立 MCP 运行时版本，以及 Sidecar / 运行时控制通道、代理与配置）、归档当前看板、清理已完成看板、清理残留 Worktree。 |

- **界面语言**：偏好保存于全局 `~/.gemini/config/agent-team/ui-preferences.json`，供 MCP App 使用。显式保存的语言优先；在「自动」模式下，依次检查 URL 的 `?lang=` → `hostContext.locale` → 浏览器语言偏好 → 回退到 `zh-CN`。

<details>
<summary><b>审批优先级、受保护凭证与运行策略细节</b></summary>

- **受保护的搜索与抓取凭证**：设置界面不能新增、改绑、清除或删除这类全局绑定，也不能改动全局复用授权；保存项目不会复制全局手填凭证。「待全局确认」表示该绑定未获全局授权，并非缺少 Key。启用或保留受保护凭证前，先核实已有全局配置的来源与授权；未获准的旧项目项不会自动迁移或复制凭据，可在原条目上修正为受支持的绑定或删除。
- **审批优先级**：配置无误时，只有用户或可信宿主显式设置到 MCP 服务进程中的有效 `AGENT_TEAM_APPROVAL_MODE`，才能让已设为 `strict` 的全局策略以较宽松的模式生效。该覆盖来自实际进程环境，不从项目策略文件、项目 `.env` 或请求参数读取；服务不能仅凭变量值验证注入来源，不要把项目可控制的启动环境当成可信来源。已设置但为空或非法的值是配置错误：按 `strict` 处理并在界面或日志报告，不静默回退。
- **环境变量未设置时**：全局 `strict` 是下限；否则按项目、全局、默认 `follow-host` 的顺序取值。项目设置不能用 `follow-host` 或 `auto` 降低全局 `strict`，发生冲突时按全局 `strict` 执行。配置文件缺失或未设置审批模式不是错误；任一作用域的文件读取失败、解析失败或模式非法时，即使环境变量有效，也按 `strict` 处理并报告配置错误，不回退。使用设置页查看实际生效模式与约束原因；三种模式的行为见[一次协作示例](#一次协作示例)。
- **1.0.1 审批兼容性**：请在看板的「编排与策略」设置中修改审批模式；旧模型工具 `team_approval_set_mode` 已移除，`confirmed_by_user` 不再具有授权效力。`strict` 下计划决定和符合条件的人工复核均走看板，而不是模型工具。这是流程控制，不是已验证的宿主安全隔离。
- **运行策略**：自动续跑参考护栏为最多 2 次 / 累计 120 轮。全局表单不展示项目覆盖，项目表单在全局值之上展示覆盖；勾选自动续跑仅更新草稿，点「保存策略」才会提交；编辑期间暂缓自动跟随看板。

</details>

- **手动合入控件**：该开关仅控制界面显示，本身不触发合入。开启后，外部成员及其任务详情中会出现「冲突预检」与「合入主工作区」，可选择 Squash 或 Merge 并确认执行。

## 外部模型与隐私

只使用原生成员可跳过本节。需要外部模型参与实现、调研或独立复核时：

- **配置方式**：在 **设置 → 模型与联网 → 模型供应商** 中添加，或参照 [models.example.json](../../examples/models.example.json) 编辑 `~/.gemini/config/agent-team/models.json`（示例文件不会自动加载）。支持协议：`openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai`、`codex-cli`。远程供应商优先使用 `apiKeyEnv`；环境变量在 MCP 启动时读取，修改后须重启 MCP。**切勿将密钥写入对话、任务、产物或代码仓库。**
- **项目级覆盖限制**：`.agent-team/models.json` 可新增别名或调整参数，但不能覆盖已有全局别名的 `baseUrl` / `apiKeyEnv` / `apiKey`；新别名只能引用已与目标 origin（协议、主机、端口）配对的环境变量。错误配置会被直接拒绝，不会静默回退。新增模型默认勾选全部工具，保存前请按需收紧；已有模型保留原配置。
- **派发授权与最小权限**：派发前先用 `team_external_list_models` 核对别名与 origin，并取得用户对**具体项目、模型别名与端点**的明确许可。外部供应商会收到提示词、任务、消息和工具返回结果。请按最小权限配置 `allowed_tools`，只读/审阅成员设为 `read_only: true`，仅在可信项目中显式开放 `run_command`。工作区工具只约束路径，**不是操作系统沙箱**；Hooks 仅做辅助审计，不能替代宿主权限控制。
- **Codex CLI（本地登录）**：安装并登录 Codex CLI，选择 **Codex CLI** 预设，或将 `codex-cli` 配置为无需密钥的本地回环 Base URL（如 `http://127.0.0.1/codex-cli`）。若找不到程序，将 `AGENT_TEAM_CODEX_BIN` 设为可执行文件路径并重启 MCP。Codex 成员没有内置的 `team_task_*` 或 `team_send_message` 工具。Codex 自己执行工具，不经过 `RuntimeTools.beforeToolCall`，所以 Agent Team 的任务写入范围和危险命令检查不适用。只读和审阅成员仍可在 Codex 的只读沙箱内运行 shell 命令；若检测到文件修改、MCP 工具调用或网页搜索，本轮将失败。**强烈建议可写 Codex 成员使用 `workspace_mode: "worktree"`。** 每次 `codex exec` 计为一个运行轮次，MCP 进程重启后不会保留 `codexThreadId`。
- **预算控制**：可配置 `max_turns`、`max_total_tokens`、`max_cost_usd`（费用上限需配置模型单价）。用 `team_external_status` 查看 `prompt_usage`（本次）、`usage`（累计）与 `budget.exhausted`。加轮使用 `continue_turns`；追加 `continue_tokens` / `continue_cost_usd` 须经明确授权。加轮无法解除 Token、费用、验证或审阅阻塞。
- **本机数据位置**：任务板状态存于项目 `.agent-team/`，全局配置存于 `~/.gemini/config/agent-team/`。不要手改或删除日志与状态文件；触发 `TEAM_STATE_CORRUPT` 时立即停止写入，并保留 `journal.jsonl` 与诊断信息。

## 进阶契约

日常协作看上面的示例与设置即可；需要核对底层边界与完整协议时展开下方内容。

<details>
<summary><b>展开完整操作契约</b></summary>

- **计划、任务与交接。** 新计划只提交到没有任务历史的看板；同一项目固定使用绝对路径 `workspace_root` 与稳定 `board_id`，继续工作沿用原板。任务含唯一 `key`、`subject`、`description`，可选无环 `blocked_by`、`write_scopes`、`verify_cmd`、`review_model`、`max_review_rounds`；最多 256 项 / 400 KiB。
- 提案失败先用只读的 `team_plan_get` 看草稿和实际 `revision`；有草稿时不要再提案。草稿或被拒计划会阻止任务变更、外部派发与原生绑定；被拒后可改稿。批准会原子创建 `pending` 任务后结束，不启动成员。
- 只领已就绪的 `pending` 任务；`claim` / `edit` / `complete` 都带最新 `expected_revision`（CLI `--board progress` 映射到 MCP `edit`）。过期版本或持久化未确认先重读，不盲重试。`release` 放回任务池，Lead-only `reassign` 带 `handoff` 交接，`set_dependencies` 改 DAG，已删除 ID 不复用；上游 `reopen` 后，下游恢复或完成前须重新满足依赖。
- `write_scopes` 是告警边界，不是文件锁。只在范围内改；需越界、发现重叠或接口缺失时先联系负责人或 Lead。`output` 最多 16,384 字符；长内容放 `.agent-team/artifacts/<board_id>/` 并登记到 `artifact_paths`（去重，最多 8 条、每条 1–240 字符、工作区相对路径；禁绝对路径、`..`、控制字符与工作区外链接）。CLI 的 `progress` / `complete` 可重复 `--artifact <路径>`。
- Lead 绑定原生成员的真实会话 UUID（`team_native_bind`）后才发消息；不编造 UUID 或挖会话文件；模型不可用或未确认时问用户，不静默替换；同模型的施工与复核也要分开成员。无 MCP 的成员可在现有沙箱内使用 `--board` 命令行（见 [Hooks 与 CLI](../../skills/agent-team/references/hooks-and-cli.md)）。输出被明确标记为截断时，重读目标与状态后小段续写并核对，不要用提高预算“解决”截断。
- **审批、验证与历史补审。** `strict` 只接受看板 UI 对当前 `revision` 的决定，模型调用 `team_plan_decide` 不能代为批准或驳回。批准前，看板必须展示同一修订的全部任务及其完整描述、依赖关系、写入范围、验证配置（命令与超时）和审阅配置；任务数量一致本身不能证明内容完整。缺失、加载失败或修订变化时先刷新重读。上次决定结果未确认时，先核对看板状态；如仍是草案，须完整重载后再决定，不盲目重试。`follow-host` 下 Lead 的 `team_plan_decide` 使用最新 `expected_revision` 并遵循宿主授权；`auto` 提案即通过。不要绕过要求的审阅或擅自改审批模式。Hooks 的询问只是辅助控制，不会替代 UI 决定、改写 `journal.jsonl` 或改变宿主权限；活动事件会写 `activity.json`。
- **UI 决定来源。** 审计中的 `ui` 只表示请求经由看板 UI，无法区分 MCP App 和旧版 Sidecar，也不证明自然人的身份、意图、在场或实际点击。
- **SEC-002A（风险接受关闭）。** `team_ui_approval_save`、`team_ui_plan_decide` 和 `team_ui_task_review` 预期只供看板 UI 使用，不供普通模型工具调用。本版接受剩余风险，跳过真实 Antigravity 宿主隔离实测；该隔离未获确认，本地自动化不能替代实机证据。
- **SEC-002B 产品边界。** 本轮不防御同一账户下拥有任意 Shell 或磁盘写权限的进程篡改插件，也不提供强身份认证或自然人操作保证。
- 验证失败先重读最新修订并修复；`reopen` 后旧结论失效，必须重新验证与审阅。`review_model` 有效且审阅轮数非零才要求独立复核；审阅者全新、只读，拿到目标、产物、范围内 Diff 与验证结果，不改被审阅文件。
- `TEAM_REVIEW_EXECUTOR_UNAVAILABLE`：任务保持进行中；成员只补存一次未登记进展与产物路径（`edit` 或 `--board progress`），保存失败也停；随后向 Lead 报任务 ID、最新版本、路径与错误。不要重复 `complete`、换入口重试、冒充 Lead 或关闭审阅；Lead 核实证据后使用已授权且能执行审阅的路径，或报告阻塞。
- 待审提交尚未验收（`accepted: false`）。审阅者仍在运行或审阅状态不明时，不得放行或录入人工判词。按 `review_hint` 查看提交；仅当服务端将当前修订标为 `manual_required` 才能在看板核对产物、验证记录并记录人工判词。`strict` 下模型不能用 `team_task_update(action=review)` 代录；其他模式下该入口的判词是模型来源，不是人工确认。
- **工作树、合入与清理。** `workspace_mode: "worktree"` 需 Git，在独立工作树执行，不自动合并。先看实际 Diff、提交必要改动并验收，再冲突预检，Squash 或 Merge 并确认；任务级确认只对那次预检有效，改派、改稿、切换策略或任一侧 HEAD 变化后重预检。Squash 后按本次净变更判断范围；预检失败、工作区不干净或冲突先解决。
- 自动清理仅考虑：有插件创建证据、已释放、无活跃或暂停成员引用、状态干净、HEAD 已是主工作区 HEAD 祖先。证据不足就保留。`squash` 内容相同也可能不满足祖先条件；用 `git worktree list` 核实，别强制删除。
- 任务 Diff 对已有 HEAD 同时展示已暂存与未暂存修改。手动合入控件默认关闭，由 Lead 负责收尾；开关本身不执行合入，也不改后端策略。
- **预算、唤醒、状态与日志。** 可用 `team_external_wait`（`any` / `all`，默认 120 秒、最长 170 秒；可能立即返回）。只有服务端报告 `team-wake` 消费者健康、本板 Lead 已绑定、提醒与缺口（含 `unconfirmed_wakes`）已处理且只剩等待时，才结束回合等自动唤醒；否则用等待工具，不 sleep、不忙轮询、不用宿主定时器兜底（用户明确要求的定时任务除外）。
- `compaction_failed` 不是轮数耗尽：检查上下文与上游后，Lead 可显式传 `retry_compaction: true` 与 `continue_turns` 重试；不会恢复同名旧成员，也不解除验证或审阅阻塞。外部错误：`TEAM_EXTERNAL_MEMBER_EXISTS` 换新名字（已终止成员名保留）；`NOT_FOUND` / `KILLED` 重新派发；`failed` 看 `last_error`，不要静默换模型；`budget_limit_reached` / `blocked` / `interrupted` 看原因再决定续跑、改派或重试。
- 状态在 `.agent-team/<board_id>/`：`journal.jsonl`（任务板日志）、`activity.json`（活动，无证据时看板退回任务状态）、`transcripts/`（外部队友对话）、`archive.json`（归档标记）；交接在 `.agent-team/artifacts/<board_id>/`。全局配置在 `~/.gemini/config/agent-team/`，项目配置在 `<项目>/.agent-team/`。不要手改或删除这些文件；`TEAM_STATE_CORRUPT` 停止写入并保留 journal 与诊断。
- 看板令牌过期或头像回退时重新打开看板；无效或旧头像包回退到 `chibi-doll`。看板实时动态、逐轮审阅与验证记录是查看入口。

</details>

## 排障速查

| 现象 | 优先排查步骤 |
| --- | --- |
| 更新后工具或页面没变 | 重启 MCP 并新开对话。只有 4 个任务工具常驻：`team_task_create`、`team_task_get`、`team_task_list`、`team_task_update`，其余按需加载。 |
| 右侧 Aux Pane 不显示 | 此入口由 MCP App 提供，不由 `team-wake` Sidecar 提供。确认使用 1.3.0 包，重启 MCP 并新开对话。 |
| 成员暂停或中断 | 用 `team_external_status` 检查 `prompt_usage`、`usage`、`budget.exhausted`；追加轮数不能解除 Token、费用、验证或审阅阻塞；经授权才追加 `continue_tokens` / `continue_cost_usd`。 |
| 自动摘要失败 | `compaction_failed` 不等于轮数耗尽；按上文传 `retry_compaction: true` + `continue_turns` 重试。 |
| 自动唤醒不可用 | 若持久化看板的 `team_external_wait` 返回 `wake_inactive_reason: lead_not_bound`，请让 Lead 用 `team_native_bind` 绑定当前会话。同一 Lead 会话可从一个看板重绑到另一个。仅在消费者健康、Lead 已绑定到本板、提醒和缺口已处理且只剩等待时才结束回合等唤醒；否则使用 `team_external_wait`，不要轮询。 |
| 版本过期或持久化未确认 | 重读任务或计划，核实实际状态后再继续操作。 |
| 计划或审批失败 | 先读 `team_plan_get` 获取草稿和 `revision`。`draft` 状态下不重复提案；`strict` 下打开看板，确认完整草案与当前修订后再在界面决定。`rejected` 已经决定，须改稿重提。 |
| `TEAM_STATE_CORRUPT` | 立即停止写入，保留 `.agent-team/<board_id>/journal.jsonl` 与诊断信息；不要删板或手改日志。 |
| 假凭据测试通过但真实模型不可用 | 检查设置页中的模型与端点、MCP 进程的环境变量；离线测试不验证真实供应商、权限弹窗或宿主唤醒。 |

## 开发与自验

仅适用于源码仓库，**不要对预构建 ZIP 或 tar.gz 执行**。需要 Node.js ≥ 22.19.0、npm、Git；流程测试需要 Python 3.11+。

```powershell
npm ci
npm run typecheck
npm run build
npm test
npm test -- e2e-golden-lifecycle
node scripts/verify-i18n.mjs
python -B -m unittest discover -s scripts/tests -p "test_*.py"
```

`npm test` 只收集根 `mcp-server/tests`；`--` 后为 Vitest 过滤器（上例覆盖离线派工、审阅、快照与 Git 合并），跑完整套件时去掉过滤器。`npm run build` 会先执行类型检查，再产出 `dist/`。`node scripts/verify-i18n.mjs` 检查界面翻译的键、占位符与术语表是否一致。

<details>
<summary><b>浏览器冒烟脚本（需先构建）</b></summary>

均在临时工作区运行；后四项依赖 Microsoft Edge，可通过 `EDGE_PATH` 指定路径。

```powershell
node scripts/smoke-team-lifecycle.mjs      # 本地模型、写域、唤醒队列与脱敏
node scripts/smoke-settings-panel.mjs      # 模型与联网、头像 ZIP 和草稿保护
node scripts/smoke-shared-transition.mjs   # 临界宽度、菜单、侧栏、设置转场、合入偏好、无障碍降级
node scripts/smoke-avatar-panel.mjs        # 头像、活动状态、拓扑、分隔条与看板
node scripts/smoke-reading.mjs             # 速览、全屏、Diff、排版和窄屏几何边界
```

以上脚本不能替代宿主加载、真实模型调用和长时间唤醒实测。

</details>

贡献指南、分支与工作树规范、CI、打包与发布流程见源码仓库中的 `CONTRIBUTING.md`（英文）与 `i18n/zh-CN/CONTRIBUTING.md`（中文，不随预构建 ZIP 或 tar.gz 分发）。版本历史与各版发行说明见 [更新日志](CHANGELOG.md) 与 [GitHub Releases](https://github.com/rein1t/agy-agent-team/releases)；正式发布需单独授权。

## 文档与许可

下面的链接在源码仓库与两个预构建归档中均有效。贡献指南 `CONTRIBUTING.md`（英文）与 `i18n/zh-CN/CONTRIBUTING.md`（中文）仅随源码分发，不放入预构建 ZIP 或 tar.gz。

- [协作协议（SKILL.md）](../../skills/agent-team/SKILL.md) · [Hooks、CLI 与排障](../../skills/agent-team/references/hooks-and-cli.md) · [看板、Aux Pane 与像素头像](../../skills/agent-team/references/ui-and-avatars.md)
- [头像包规范](AVATAR-PACK-SPEC.md) · [外部模型示例配置](../../examples/models.example.json) · [team-worker](../../agents/team-worker.md) / [team-reviewer](../../agents/team-reviewer.md) · [MIT + NO CLAUDE License](../../LICENSE)（`MITNC-1.0`、`LicenseRef-MITNC-1.0`；源码可用） · [第三方许可与版权声明](../../THIRD_PARTY_NOTICES.md)

本项目原创代码与文档采用源码可用（source-available）的 [MIT + NO CLAUDE License](../../LICENSE)（`MITNC-1.0`，SPDX 标识符 `LicenseRef-MITNC-1.0`）。打包进 `dist/` 的第三方开源依赖的完整许可与版权声明见 [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md)。第三方素材保留各自许可；商标与品牌标识归各自权利人所有，不授予任何商标权。内置「原厂商 Logo（社区测试包）」的 LobeHub Icons 来源、MIT 与商标声明见 [NOTICE（上游）](https://github.com/rein1t/agy-agent-team/blob/main/mcp-server/src/assets/avatar-packs/community-vendor-logos/NOTICE.txt)。NOTICE 本地路径：源码 `mcp-server/src/assets/avatar-packs/community-vendor-logos/NOTICE.txt`，预构建包 `dist/assets/avatar-packs/community-vendor-logos/NOTICE.txt`。该皮肤包与所列公司无关联，未获背书或赞助。

## 致谢与声明

### 核心引擎与素材

- [earendil-works/pi](https://github.com/earendil-works/pi) (`pi-ai` / `pi-agent-core`)
- [Model Context Protocol TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk) & [@modelcontextprotocol/ext-apps](https://github.com/modelcontextprotocol/ext-apps)
- [node-proper-lockfile](https://github.com/moxystudio/node-proper-lockfile) & [Zod](https://github.com/colinhacks/zod)
- [LobeHub Icons](https://github.com/lobehub/lobe-icons)

打包进 `dist/` 的第三方开源包完整清单与原始许可声明见 [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md)。

### 架构灵感与参考

- [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh-agent-team`)
- [NanmiCoder/dsh-agent-teams](https://github.com/NanmiCoder/dsh-agent-teams)
- [limuyang2/agent-team](https://github.com/limuyang2/agent-team)
- [WhiteBr1ck/agy-powertools](https://github.com/WhiteBr1ck/agy-powertools)

> 本项目为独立社区插件，与 Google 及 Antigravity 官方无隶属、赞助或背书关系。

<div align="center"><sub>为 Google Antigravity 而做 · <a href="../../LICENSE">MIT + NO CLAUDE License</a>（<code>MITNC-1.0</code>、<code>LicenseRef-MITNC-1.0</code>；源码可用）</sub></div>
