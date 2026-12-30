# pisquad CLI 化

## 背景

pi-squad 的可执行文件 `pisquad` 目前是仓库根一个 152 行的单文件 bash 安装器，存在诸多缺陷：

- **没有子命令分发**：所有逻辑都堆在一个脚本里，`install` 与未来功能无法解耦
- **没有参数解析**：只接受位置参数，没有 flag、没有 `--help`、没有版本号输出
- **没有版本管理**：每次运行都从 GitHub `main` 分支 `curl` 一个 tarball，assets 内容随 HEAD 漂移，无法复现、无法回滚
- **交互界面简陋**：用 bash `select` 实现的菜单，无颜色、无方向键，必须输数字再回车
- **`</dev/tty` 在非 tty 环境下直接 EOF 退出**：在 CI、管道、子进程里运行安装器会直接死掉
- **entire 安装 bug**：勾选 entire 时只跑了 `entire enable --agent pi`，从未把 `extensions/entire/` 目录拷进目标，导致整个扩展处于半装半没状态

需求：把它重写为一个完整的命令行工具，提供更好的交互式引导界面，并增加 `pisquad upgrade` 全量升级能力。

## 目标

- 提供 `pisquad` / `pisquad install` / `pisquad upgrade` / `pisquad version` / `pisquad help` 五个入口
- 安装与升级走 npm 全局包分发；~~同时保留一个极简 bash bootstrap 维持 `curl | bash` 入口~~（0.2.1 已移除，仅保留 npm 入口）
- 交互式 checkbox + 方向键，非交互场景（CI / 无 tty / `--yes`）自动退化、退出码正确
- 版本可复现：assets 内嵌进 npm 包，CLI 版本与 assets 版本**分别记录、彼此独立**（见 §5）
- `pisquad upgrade` 必须安全：检测本地修改 → 备份 → 再覆盖
- 修掉 entire 安装 bug：勾选 entire 时既 cp 目录也 enable

## 非目标

- **不做向后兼容 / 迁移工具**：旧 bash 安装的项目无 state.json，升级路径不存在；用户需重新 `pisquad install`
- **不做 ink / blessed 全屏 TUI**：对一次性安装流程属于过度设计，本期只做命令行提示
- **本期不做 `pisquad restore` 子命令**：备份文件先支持手工 `tar xzf` 解压恢复；restore 子命令留待后续
- **`assets/docs/` 与仓库根 `docs/` 保持独立**：`assets/docs/` 是通用模板骨架，`docs/` 是项目自身文档库；不引入同步机制
- **不在 npm 包里塞 README / Wiki / changelog 之外的额外文件**：包体只装构建产物 + assets + 必要的元信息

## 方案

### 1. 分发链路

**主路径**：`npm i -g @nicklin/pisquad` 后直接调用 `pisquad`（或 `npx @nicklin/pisquad@latest` 一次性使用）。

**兼容入口**：~~仓库根保留一个极简 bash 脚本 `pisquad`，检测到 node 后转发到 `pisquad`（已全局安装）或 `npx @nicklin/pisquad@latest`。这样 `curl ... | bash` 形式仍可用，且后续不再用 curl 拉 tarball。~~（0.2.1 已移除）

### 2. 仓库结构

**根目录即 npm 包根**——`src/`（TS 源码）、`dist/`（构建产物，gitignored）、`package.json`、`tsconfig.json`、`tsup.config.ts`、`.npmignore` 都在根；`assets/` 保持原位。意味着仓库本身既是种子源，又是 npm 包源。

### 3. assets 内嵌

`assets/` 在打包时直接复制进 npm tarball（写入 `package.json` 的 `files` 字段）。安装与升级都从**包内资源**拷贝，不再运行时 curl GitHub。CLI 版本与 assets 版本**彼此独立**：前者来自 `package.json#version`，后者来自包内 `assets/.pi/assets-version.txt`，两者分别记进 state.json（见 §5）。

### 4. 技术栈

- TypeScript（目标 Node ≥ 18）
- `commander` 做命令分发
- `@inquirer/prompts` 做交互式 checkbox / select
- `picocolors` 做彩色输出
- `tsup` 做打包（单文件 `dist/bin.js` + sourcemap）

### 5. CLI 版本 vs assets 版本分离

`state.json` 同时记录：

- `cliVersion`：工具自身版本（来自 `package.json#version`）
- `version`：assets 内容版本（来自包内 `assets/.pi/assets-version.txt`）

两个版本**互不强制同步**：npm 每次发布都要 bump `package.json` 的版本号（npm 不允许重发同一版本号）；assets 侧是否 bump `assets-version.txt` 取决于 assets 内容是否变化——**仅 CLI 变更时不必更新 assets 版本**（同一次发布也可以两者同号，如 0.3.2）。assets 变更要落到目标项目必须走 `pisquad upgrade`，CLI 自身变更走 self-update（`npm i -g @nicklin/pisquad@latest`）。

### 6. upgrade 安全机制

`<target>/.pi/.pisquad/state.json` 记录所有已安装 channel 与版本；upgrade 时：

1. 计算当前目标树 vs 包内新树的 sha256 diff
2. 用户改过的文件 → 覆盖前先 tar.gz 备份到 `<target>/.pi/.pisquad/backups/<iso>-<label>.tar.gz`
3. 目标里有、包内已经没有的（removed）→ 默认**保留**（保守），`--prune` 才删（删前同样备份）；包内有、目标里没有的（added）→ **管理区**（`.pi/extensions/**`）直接写入目标，无需备份；**交互区**（`docs/**`、`.pi/agents/**`、`.pi/skills/**`）的 added 不直接写入，走决策层逐文件询问 `Adopt`（写入）/ `Skip`（不写入）
4. **docs/ 子树**纳入同一套 diff 流程（`assets/docs/` ↔ `<target>/docs/`），docs 是消费者高频修改区，保护最重要
5. **agent 模型保留**：upgrade 不新增模型参数，也不询问模型。目标项目里每个 agent 当前的 `model` 各自保留——比较、展示差异、采用新模板与自动升级（all-adopt）都不改写它；新版本新增的 agent 采用包内默认值

**管理区 / 交互区拆分（0.1.1 之后追加，见 ADR [[architecture/decisions/0003-interactive-upgrade.md]]）**：

- **交互区**（`docs/**`、`.pi/agents/**`、`.pi/skills/**`，用户语义内容、全部 .md）走决策层：modified 选 `Adopt` / `Keep` / `Edit`；added 选 `Adopt` / `Skip`；removed 仅 `--prune` 时进 prompt（`Delete` / `Keep`）
- **管理区**（`.pi/extensions/**`，TS 代码）保持自动覆盖 + 备份，不受 `interactive` 标志影响
- 范围划分用 `PkgInclude.interactive?: boolean` 标签显式声明（向后兼容，未标注视为 false），不用扩展名自动判

**交互时的决策顺序**：交互区有变更时先弹策略菜单，选「Decide per file」才进入逐文件询问；选「全部采用新」/「保留当前」则直接批量执行，不再逐文件问。

**state.json 是「是否已安装」的唯一判据，两个命令的拒绝方向相反**：`pisquad install` 只在目标**已有** state.json 时拒绝覆盖式安装（提示走 `pisquad upgrade`）；`pisquad upgrade` 要求 state.json **存在**，缺失时报「未安装，请先 `pisquad install`」并以非零码退出。旧 bash 安装的项目没有 state.json，upgrade 路径不存在，因此**结论：旧项目直接重新 `pisquad install`**（见非目标第 1 条），不写迁移工具。

### 7. 交互 vs 非交互

| 模式 | 触发条件 | 行为 |
|---|---|---|
| 交互 | 有 tty + 用户未指定 flag | `@inquirer/prompts` checkbox 选 codegraph / entire，core 锁死全装；选完后追加一次模型输入（回车取包内默认值） |
| 非交互 | `--yes` / `--with a,b` / `--without a,b` / `--all` / 环境变量 `PISQUAD_WITH` `PISQUAD_WITHOUT` / 无 tty | 跳过 prompt，按既定规则决策；模型取包内默认值，除非用 `--model` 显式指定 |
| 无 tty 默认 | 自动检测 | **只装 core**，退出码 0，**不再 EOF 卡死** |
| upgrade 交互（0.1.1 之后） | 有 tty，且**未传 `--no-interactive`**、未传 `--yes`（**含未传任何 flag**与**显式 `--interactive`**两种） | 弹出**策略选择菜单**（三档：`Adopt new version for every file` / `Keep my current files` / `Decide per file`）；选「Decide per file」后进入**逐文件菜单**（modified = Adopt / Keep / Edit；added = Adopt / Skip；removed 仅 `--prune` 时 Delete / Keep），并提供「Adopt all remaining (N) / Keep all remaining (N)」批量项；modified 默认高亮 Keep（保守保护本地修改）；交互区无变更时不弹菜单 |
| upgrade 非交互（0.1.1 之后） | `--no-interactive` 显式 / `--yes` / 无 tty / `CI=true` / `PISQUAD_NO_TTY` | 交互区退化为「全部采用新 + 备份」；管理区照旧自动覆盖；`exit 0` 不卡死；显式 `--interactive` 但无 tty（或带 `--yes`）时 warn 提示已退化，不静默失败 |

install 的优先级决策表在 `src/lib/ui.ts` 的 `decideChannels()`：`--all` > `--with` / `--without` > `--yes` > 环境变量 `PISQUAD_WITH` / `PISQUAD_WITHOUT` > 有 tty 时的交互菜单 > 只装 core。模型选择的优先级独立于 channel 决策：`--model` > 交互输入 > 包内默认值。

### 8. 子命令表面

```
pisquad            # 等价于 pisquad install（默认）
pisquad install [path]
pisquad upgrade [path]
pisquad version    # 打印 cliVersion + version
pisquad help
```

install 侧开关：`--yes` / `--with <channels>` / `--without <channels>` / `--all` / `--dry-run` / `--model <model>`。

upgrade 侧开关：`--prune`（删除「目标里有、包内已无」的文件，删前备份）/ `--dry-run`（只预览，不写盘）/ `--no-self`（跳过 CLI 自更新）/ `--with` / `--without` / `--yes` / `--interactive` / `--no-interactive`。upgrade 不提供模型相关开关，也不询问模型。

### 9. agent 模型归属

agent 模板的 `model` 字段是子 agent 的模型来源（见 [[prds/subagent-lifecycle.md]]）。归属规则：

- **包内默认值**：`assets/.pi/agents/` 五个模板的 `model` 统一为 `group/SubagentModel`
- **安装时一次指定**：`pisquad install` 的交互流程在选完可选组件后追加一次模型输入，输入值写入目标项目**全部**内置 agent 模板的 `model` 字段
- **优先级**：`--model <model>` > 交互输入 > 包内默认值
- **不做校验**：不校验格式，也不校验模型是否可用；落盘时只保证 YAML 结构安全。所选模型能否使用取决于用户自己的 Pi provider 配置
- **非交互 / 回车**：无 tty、`--yes` 或显式指定了 channel 参数时不询问模型，直接取包内默认值；交互时直接回车也是包内默认值
- **upgrade 不问模型**：upgrade 不新增参数也不询问模型；升级时**每个 agent 各自保留本地 `model`**，比较、展示差异、采用新模板与自动升级（all-adopt）都保留；新版本新增的 agent 采用包内默认值

### 10. 分阶段交付

任务文件落在 `tasks/pisquad-cli/` 下，共 15 个，分四阶段：

- **阶段 1（MVP）**：01–08，能 `npm i -g @nicklin/pisquad` 并 install 成功
- **阶段 2（upgrade 全套）**：09–12，diff/backup/self-update
- **阶段 3（文档与发布）**：13–14，docs 全面同步 + e2e 验证 + npm publish 演练
- **阶段 4（交互式 upgrade 增强）**：15，交互区 / 管理区拆分 + 策略选择与逐文件决策 + `$EDITOR` 合并，见 [[tasks/pisquad-cli/15-interactive-upgrade.md]]

## 验收标准

- [x] `npm i -g @nicklin/pisquad` 后 `pisquad --version` / `pisquad --help` 正常输出
- [x] `pisquad install` 交互式能用方向键勾选 codegraph / entire，core 全装
- [x] `pisquad install --yes --with codegraph,entire <dir>` 在无 tty 子进程中退出码 0、**不卡死**
- [x] entire 勾选后，目标 `.pi/extensions/entire/index.ts` 实际存在（bug 已修复）
- [x] `pisquad upgrade` 在已安装项目：检测到本地修改 → 生成 tar.gz 备份 → 覆盖 → 打印提示；state.json 前进
- [x] **`docs/` 的修改也被 diff + 备份保护**（修改 `<dir>/docs/README.md` 后 upgrade 触发备份）
- [x] `npm pack --dry-run` 确认包内含 `dist/` `assets/` `README*.md` `LICENSE`，**不含** `src/` `node_modules/` `.pi/` `docs/`（历史验收口径；根 `pisquad` 脚本已于 0.2.1 移除，包内也不含）。现行发布流程改为 `npm pack` 后**解包核对**（见 [[conventions/release-verification.md]] 步骤 2）——该解包口径是后续约定的验证门，本条历史验收未留存解包记录
- [x] ~~`curl | bash` bootstrap 在 node 就绪时正确转发到全局 `pisquad` 或 `npx @nicklin/pisquad@latest`~~（0.2.1 已移除）
- [x] 旧项目（无 state.json）执行 `pisquad upgrade` 报清晰错误并退出非零码（提示先 `pisquad install`），**不写迁移工具**；目标已有 state.json 时 `pisquad install` 拒绝覆盖式安装并提示走 `pisquad upgrade`
- [x] `pisquad upgrade` 在有 tty 且**未传 flag** 时弹出**策略选择菜单**，选「Decide per file」后可逐文件 Adopt / Keep / Edit；显式 `--interactive` 走同一条路径
- [x] `pisquad upgrade --interactive` 在无 tty（或带 `--yes`）时 warn 提示已退化；`--no-interactive` / 无 tty / `CI=true` 时不弹任何 prompt，直接「全部采用新 + 备份」，`exit 0` 不卡死
- [x] 交互区（`docs/**`、`.pi/agents/**`、`.pi/skills/**`）在「Decide per file」策略下逐文件决策生效；管理区（`.pi/extensions/**`）仍自动覆盖 + 备份，不受交互开关影响
- [x] `--prune` 只删除「目标里有、包内已无」的文件（删前备份）；不加 `--prune` 时这些文件一律保留
- [x] `pisquad install` 交互流程在选完可选组件后追加一次模型输入，回车取包内默认值 `group/SubagentModel`，输入值写入全部内置 agent 模板
- [x] `pisquad install --model <model>` 在无 tty / `--yes` 场景同样生效；不校验模型格式，也不校验可用性
- [x] `pisquad upgrade` 不询问模型也不新增参数；升级后每个 agent 各自保留本地 `model`，新版本新增的 agent 采用包内默认值

相关文档：[[architecture/overview.md]]，架构决策 [[architecture/decisions/0001-pisquad-cli.md]]、[[architecture/decisions/0003-interactive-upgrade.md]]，约定 [[conventions/install-state.md]]，任务列表 `tasks/pisquad-cli/`（阶段 4 见 [[tasks/pisquad-cli/15-interactive-upgrade.md]]），看板 [[current-state.md]]。