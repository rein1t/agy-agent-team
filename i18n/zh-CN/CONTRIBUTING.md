# 贡献指南

<p><a href="../../CONTRIBUTING.md">English</a> &nbsp;·&nbsp; <strong>简体中文</strong> &nbsp;·&nbsp; <a href="README.md">返回首页</a></p>

## 3 分钟外部贡献者快速入门

本指南适用于代码、文档和流程改动，仅随源码分发，不包含在预构建 ZIP 或 tar.gz 归档中。参与贡献无需修改线上服务设置，也无需连接真实服务。

### 前置条件

- Node.js >= 22.19.0
- Git
- Python 3.11+

### 快速开始

1. 在 GitHub 上 fork 本仓库，然后克隆你的 fork。在干净、未共享的 checkout 根目录新建短分支，不直接修改 `main`：

   ```sh
   git switch -c fix/short-topic
   npm ci
   ```

2. 完成聚焦于单一目标的改动，然后一次运行 TypeScript 检查、构建、全量测试和双语检查：

   ```sh
   npm run check
   ```

3. 如果修改了 `scripts/` 或打包流程，再运行 Python 流程测试（仅使用标准库）：

   ```sh
   python -B -m unittest discover -s scripts/tests -p "test_*.py"
   ```

### 项目结构

- `mcp-server/src/`、`mcp-server/ui/`、`mcp-server/tests/`：MCP 服务端、看板界面和测试。
- `scripts/`、`.github/workflows/`：构建、验证、打包和 CI 工作流。
- `README.md`、`i18n/zh-CN/`：根目录下的英文项目文档及对应的简体中文文档。

### 关键约定

- **隐私：** 使用模拟测试数据和占位凭据，不要使用真实密钥、模型、看板或用户数据做测试。不要提交密钥、`.local/` 或 `.worktrees/`。分享日志和截图前先脱敏。
- **双语同步：** 保持英文和简体中文文档及界面文案同步；运行 `npm run check:i18n` 检查界面词典。
- **CSS 体积预算：** `mcp-server/ui/liquid-glass.css` 只使用 LF 换行，且不得超过 40 KiB（40,960 字节）。
- **提交与发布：** 使用 [Conventional Commits](https://www.conventionalcommits.org/)（例如 `fix: clarify board status`）。除非有明确要求，发布版本号由维护者更新。

### 提交 PR

从你的分支向 `main` 发起 PR，关联相关议题，说明改了什么及原因，并提供操作系统、Node.js 版本和检查结果（或未运行的原因）。验证后由维护者复核并合入。发现疑似漏洞时，请按[安全政策](../../SECURITY.md)私下报告，不要提交公开议题或 PR。

<details><summary><strong>维护者与多 Agent 并行工作树隔离规范（点击展开）</strong></summary>

本指南面向在本仓库提交代码、文档或流程改动的协作者。`main` 是稳定主线：不在 `main` 直接施工，改动走短分支，经过只读验证与独立复核，再由获授权者合入。参与贡献不需要修改线上服务配置，也不得使用真实凭据、模型、看板或用户数据进行测试。

本文描述仓库约定和命令入口，不表示 CI、打包或发布流程已经在任何环境验证通过；实际状态以工作流、脚本和最新 CI／任务记录为准。`CONTRIBUTING.md`（英文）与 `i18n/zh-CN/CONTRIBUTING.md`（中文）均随源码分发，不放入预构建 ZIP 或 tar.gz。

## 区分插件工作树与人工开发工作树

| 类型 | 创建与归属 | 用途与清理边界 |
| --- | --- | --- |
| 人工开发／并行工单工作树 | 主统筹为并行工单指定创建者和负责人；个人开发由开发者创建并自任负责人 | 按下文放在根 `/.worktrees/<名称>`，独立分支、独立依赖、单写域；合入后**不会自动清理** |
| Agent Team 插件运行时工作树 | 由插件运行时按任务和外部成员流程创建并记录 | 用于 `workspace_mode: "worktree"` 的任务执行；其清理只按插件自身的创建证据和安全条件进行，不能据此清理人工工作树、分支或临时目录 |

`/.worktrees/` 只用于人工开发 checkout，`/.local/` 只用于本机私有的本地材料。两者只忽略仓库**根目录**下的同名目录，其他 `.gitignore` 规则保持不变；若目录在子目录中同名出现，不会被忽略。它们是本机工作区，不提交到版本库，不放密钥、真实凭据或需要长期共享的交付物。完成下一节的隔离验证前，不要创建或正式启用这两个目录。

## 主线保护与短分支

- `main` 保持稳定，不直接施工、不直接提交，不重写已共享历史，不设常驻 `develop`。
- 每条工作线先建短分支再修改，按目的命名：`feat/<topic>`、`fix/<topic>`、`refactor/<topic>`、`docs/<topic>`、`chore/<topic>` 等；发布分支按需创建。`<topic>` 用小写短横线，简短且只表达一个目的，不把无关改动混入同一分支。
- 同一分支的每个写域同一时间只设一名写者；需要独立 checkout 时使用独立分支 + worktree，禁止在共享工作树中切换分支。
- 不擅自强推或删除共享分支。PR 阶段只做只读验证与独立复核，获授权后才合入。本贡献流程不修改分支保护、必需检查、权限、标签或仓库变量等线上设置；不要把本文或 YAML 当作这些服务侧设置已经生效。

## 启用目录前的隔离验证

只有以下检查全部实际通过并留下记录后，才正式启用 `/.worktrees/` 与 `/.local/`；未通过前只使用 `.tmp/<主题>-<唯一值>/` 做临时验证，不创建真实工作树：

1. **Git 忽略。** 运行 `python -B -m unittest discover -s scripts/tests -p test_isolation.py -v`，它在 `.tmp` 下的独立临时仓库中验证 `.local/`、`.worktrees/` 根路径被忽略且嵌套同名目录不被忽略；也可用 `git check-ignore -v --no-index -- .worktrees/example .local/example` 核对根规则，并确认 `nested/.worktrees/example`、`nested/.local/example` 不命中。
2. **测试收集隔离。** 在 `.tmp` 的隔离副本中放入嵌套哨兵测试（例如 `.worktrees/sentinel/mcp-server/tests/sentinel.test.ts` 和 `.local/sentinel/mcp-server/tests/sentinel.test.ts`），用 `npm ci` 安装依赖后运行 `npx vitest list --filesOnly`（或 `npm test`）。根 `mcp-server/tests` 的测试必须正常收集，嵌套哨兵一个也不能出现。
3. **打包排除。** 在完成构建的隔离副本中放入同类哨兵与临时残留，运行打包脚本并核对 ZIP 与 tar.gz 清单及解包内容：不得包含 `.worktrees/`、`.local/`、`.tmp/`、依赖、缓存或哨兵。

将实际命令、输出和残留路径记入工单；任一项失败就只在 `.tmp` 中修复，不启用目录。

## 单线改动：仅限非共享的干净工作树

只有当当前主工作树没有与其他会话或其他工单共享、暂存区和工作区干净（`git status --short --branch -uall` 除分支行外无输出），也没有其他 checkout 依赖它当前分支时，才可以直接切换并创建短分支。先核对基线，再执行可运行的示例：

```powershell
git status --short --branch -uall
git fetch origin
git rev-parse --verify origin/main
git switch -c docs/contributing origin/main
npm ci
```

如果工作树是共享的、存在未提交改动，或需要并行 checkout，就不要在其中执行 `git switch`；改用下一节的独立 worktree。

## 独立 checkout（并行工单或共享工作树）

并行工单的创建者、负责人、分支、目录和基线由主统筹在派工时确定并记录；个人独立开发由创建者负责。不得借用、切换或覆盖他人的工作树。验证通过后，若根目录 `.worktrees/` 尚不存在，由获授权的创建者先建立：`New-Item -ItemType Directory -Force -Path .worktrees | Out-Null`。以下示例从核实的 `origin/main` 新建短分支和独立 checkout：

```powershell
git status --short --branch -uall
git fetch origin
git rev-parse --verify origin/main
git worktree add -b docs/contributing .worktrees/contributing origin/main

cd .worktrees/contributing
npm ci
```

- 用实际核实的 `origin/main` 顶端提交（或工单明确指定的已批准基线）创建分支，并把 40 位基线提交写入工单／交接记录。加入已有分支的独立 checkout 时，可使用 `git worktree add .worktrees/example <既有短分支>`，不要在共享工作树里切换分支。
- 每个 checkout 在自身目录执行 `npm ci`，使用自己的 `node_modules`。不要共享、复制或软链接其他 checkout 的依赖，不安装全局包，不用生产凭据或真实服务。
- 环境基线：Node.js 22.19.0 或更高的受支持 22.x，Python 3.11+。流程脚本和流程测试只用 Python 标准库。

## 写域、验证与残留记录

动工前先只读查看工单与最新版本，确认写域、依赖和验收命令；同一写域只由当前写者修改，不覆盖他人改动。`write_scopes` 冲突提示不是文件锁，越界或需要扩大写域时先与主统筹确认。只改工单列明的路径，不顺手重构或修改业务、版本和线上配置。

在本次 checkout 根目录按顺序执行验证：

```powershell
npm run typecheck
npm run build
npm test
python -B -m unittest discover -s scripts/tests -p "test_*.py"
```

- `npm test` 保持 `vitest run`，由根目录的 `vitest.config.mjs` 显式正选根 `mcp-server/tests` 下的测试。完整套件和过滤器沿用既有用法，例如：

  ```powershell
  npm test
  npm test -- e2e-golden-lifecycle
  npm test -- task-board.test.ts
  ```

  `--` 后的参数是传给 `vitest run` 的位置过滤器，可按测试文件名或路径子串缩小范围；完整套件仍用不带过滤器的 `npm test`。根配置不会收集 `/.worktrees/` 或 `/.local/` 中嵌套 checkout 的测试。不要通过跳过测试、放宽断言或减少收集范围来换取通过；最终候选有实质变化时，重跑受影响检查。
- 流程测试命令只使用 Python 标准库，不额外执行 pip 安装。
- 验证临时文件放在已有忽略规则覆盖的 `.tmp/<主题>-<唯一值>/`，每次新建唯一路径，不覆盖旧目录；不要用 `.local/`、`.worktrees/` 当验证临时目录，不在项目同级或仓库外堆副本。`.tmp/` 不是版本库内容，也不进入插件 ZIP 或 tar.gz。
- 验证前后都运行 `git status --short --branch -uall`，确认只出现本工单改动，不带入依赖、构建产物或验证残留。
- 在工单／PR／交接中记录以下内容，尤其是未验证项和残留路径：

  ```text
  工单/分支：
  创建者与负责人（唯一写者）：
  基线与 40 位提交：
  worktree 或独立 checkout 路径：
  写域：
  验证命令与实际结果：
  未验证项及原因：
  临时目录与验证残留（路径、归属）：
  复核与合入授权状态：
  ```

## CI、打包与发布演练接口

以下接口以仓库内工作流与脚本的实际内容为准；本文不宣称它们已运行或验证通过。

### CI（只读）

`.github/workflows/ci.yml` 在 `pull_request`、推送到 `main` 和 `workflow_dispatch` 时运行。`windows-latest` 是主要目标，`ubuntu-latest` 是结果同样可见、不软失败的兼容验证，两者都不得跳过或吞掉失败。两个平台依次执行版本检查、`npm ci`、`npm run typecheck`、`npm run build`、`npm run check:i18n`、`npm test`、上面的流程测试，并依次执行打包与四件资产核对：

```powershell
python -B scripts/package_release.py --output artifacts/release
python -B scripts/verify_release.py --assets artifacts/release
```

两个步骤分别名为“打包、分别解压并独立握手验证 MCP”和“核对四件资产的摘要与双包载荷”，覆盖两个归档各自的解包校验、两次独立 MCP 握手与摘要绑定；不要另加软失败或可绕过的替代步骤。随后每个平台以 `ci-release-${{ matrix.os }}-${{ github.run_id }}-${{ github.run_attempt }}` 留档该目录的四件资产。普通贡献不需要、也不得擅自修改线上必需检查或保护规则。

### 本地版本检查与打包

打包脚本使用 Python 标准库；打包前先完成 `npm run build`。

命令签名（方括号只表示可选参数，不要照抄方括号）：

```text
python -B scripts/package_release.py --check-version [--tag vX.Y.Z]
python -B scripts/package_release.py [--tag vX.Y.Z] [--output DIR]
python -B scripts/verify_release.py --assets DIR [--tag vX.Y.Z] [--github-output FILE]
```

可直接运行的示例（后两条要求已构建，且默认输出目录没有同名输出；`--output` 必须是独立、专用的产物目录，不要用项目 `.tmp` 暂存根或其他暂存目录本身。只有独立、专用的新建或空目录才保证成功后恰好只有本次四件资产）：

```powershell
python -B scripts/package_release.py --check-version
python -B scripts/package_release.py
python -B scripts/verify_release.py --assets artifacts/release
```

- `--check-version` 只检查版本一致性；传入 `--tag vX.Y.Z` 时同时校验标签版本。`--tag` 与 `--output` 需换成实际标签和目录值。
- 四件输出固定为 `agent-team-vX.Y.Z.zip`、`agent-team-vX.Y.Z.zip.sha256`、`agent-team.tar.gz` 和 `agent-team.tar.gz.sha256`；两个校验行格式均为 `<hex>  <basename>` 加 LF，每个文件只对应自己的归档。ZIP 是手动安装首选，`agent-team.tar.gz` 是同一载荷的 USTAR gzip 归档，不是 GitHub 自动生成的源码包。
- 两个归档使用同一白名单和同一份构建输入：解包后的文件集合与逐文件字节一致；包内 `package.json` 是对源文件的最小运行时投影，只保留其中存在的 `name`、`version`、`type`、`license`、`engines`、`private`、`description`，不携带 `scripts`、`dependencies`、`devDependencies`、`optionalDependencies` 等声明；打包不改写源码清单，其余文件字节与源一致。可选 `sharp` 与构建、测试依赖只在源码 checkout 中由 `npm ci` 安装，不在预构建归档中；缺少 `sharp` 时仅可选 PNG 像素化不可用。
- 两个归档分别解包到 `.tmp/package-*/plugin` 校验清单、条目类型与内容，并各自调用独立 MCP 握手（共两次）；全部通过后统一写入四件。发布前拒绝覆盖任一已存在的同名输出；写入失败或冲突时只回滚本次已创建的文件，不触碰已有文件。`--output` 默认是 `artifacts/release`，必须选用独立、专用的产物目录，不要用项目 `.tmp` 暂存根或任何暂存目录本身（打包与握手分别在 `.tmp` 下创建 `package-*`、`mcp-*` 暂存目录）。复用含其他文件的目录时，脚本只拒绝覆盖同名输出，不会清除原有文件，且 `verify_release.py --assets` 会因目录不是恰好四件而拒绝；CI 与发布应各自使用独立、专用的新目录。
- 握手入口为 `node scripts/verify-mcp.mjs <插件根绝对路径>`，由 Python 打包脚本调用；它自行创建隔离环境，校验包内版本和配置，不依赖开发 checkout 的依赖、真实凭据或线上服务。
- `python -B scripts/verify_release.py --assets <产物目录>` 另行只读核对：目录恰好四件普通文件、两份 `.sha256` 的精确校验行、gzip 与 ZIP 校验、两个归档解包后的路径集合与逐文件字节一致。缺省标签取当前检出 `package.json` 的 `v<version>`；传入 `--github-output FILE` 时追加 `zip_sha256` 与 `tar_sha256`。CI 的 `verify` job 与 Release 的 `validate` job 都在打包后立即执行它。
- 插件 ZIP 与 tar.gz 按同一白名单只收必需的分发文件，不含 `CONTRIBUTING.md`、`i18n/zh-CN/CONTRIBUTING.md`、测试、`.git/`、嵌套 checkout、依赖、缓存或验证残留。两种语言的贡献指南仅随源码分发；各版本发行说明随 GitHub Releases 与 `CHANGELOG.md` 维护。

### 发布与手动演练（信任前置条件）

普通贡献不要推送发布标签或触发发布。发布标签必须严格为 `vX.Y.Z`（三段十进制数字，除单个 `0` 外无前导零），且只接受新建标签推送；删除或移动标签会直接拒绝（fail closed）。

一次发布或手动演练必须同时满足：

- 标签解引用后的提交（peeled commit）等于**已单独授权**的仓库变量 `APPROVED_RELEASE_SHA`：40 位小写十六进制完整提交 SHA，也等于当前 `origin/main` 顶端提交与事件目标提交；没有批准或任一值不同就拒绝。该变量不会由仓库或贡献脚本自动配置。
- 手动演练只能从 `main` 触发，并且必须在 `workflow_dispatch` 的必填字符串输入 `tag` 中指定一个既有标签；它走与标签推送相同的只读预检、完整构建验证、四件资产（ZIP、tar.gz 及各自 SHA-256）的核对与留档（`release-<run_id>-<run_attempt>`），但**只读、没有写 job，绝不创建草稿**。获授权后，将占位符替换为已授权既有标签的示例：

  ```text
  gh workflow run release.yml --ref main -f tag=vX.Y.Z
  ```

- 只有标签推送通过全部验证后，才由独立的受控写 job 创建 Release 草稿：它不 checkout、不运行仓库脚本、不解包归档，只下载本次运行的 `release-<run_id>-<run_attempt>` 工件，复核恰好四件、外层容器格式、两份 SHA-256 与精确校验行、绑定的两个摘要及实时远端 refs，随后以 `gh release create --draft --verify-tag` 附加四件创建草稿；正文为简短验证说明，双语发行说明由统筹另行填写，不使用 `--generate-notes` 或 `--notes-file`。写前再次核对标签、主线与批准的绑定，不覆盖已有 release，不自动创建正式发布。标签触发的 GitHub Actions 会从该标签指向的 ref 读取工作流定义。

这些控制以服务侧信任前提为基础：只有受信任的维护者才能创建标签，标签空间必须受信且不可变，并且只能指向经审批的 `main` 提交；主线合并需要审批与保护。单独授权或启用前，需确认可信 `main` 与标签空间，并保持该绑定直到 run 完成；仓库内 YAML 不能替代这些服务侧保护。远端 ref 的核验与创建工作也不是原子操作。本贡献流程不修改线上保护、权限、变量、环境、密钥或标签状态，也不写服务配置；实际授权与信任前提以仓库维护者最新确认为准。

GitHub 仓库变量在运行排队时读取，后续修改不会追溯改变已排队或已在途的运行；撤销批准必须同时明确取消在途运行，不能只修改变量并假定已撤销。受控写 job 写前复核本次运行取到的批准值与实时的远端标签、主线绑定，不增加凭据或服务配置。

## 合入与清理边界

1. 提交前核对精确 diff、未跟踪文件与暂存内容；PR 阶段只做只读验证与独立复核，复核未通过或旧版本／旧提交上的通过结论不算放行。
2. 获授权者按仓库流程将已通过最终候选验证与复核的分支合入 `main`，不自动合入。
3. 合入后本流程不自动删除工作树、分支、临时目录、依赖或日志。只有所有者或主统筹在确认工作树干净、改动已合入且不再需要后，明确授权才能清理，例如：

   ```powershell
   git -C .worktrees/contributing status --short --branch -uall
   git worktree remove .worktrees/contributing
   git branch -d docs/contributing
   ```

4. 未获授权，禁止删除任何文件、目录、工作树、分支、临时验证残留、缓存或他人的改动；不得用 `git reset --hard`、`git clean -fdx`、`git worktree remove --force`、`git branch -D` 等命令代替确认。插件运行时对其自身工作树的清理规则，不适用于人工工作树和验证残留。

</details>
