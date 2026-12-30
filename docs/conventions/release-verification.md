# 发布验证约定

> L4 发布物端到端验证门：发布前及新增 / 调整 core extension 时，按打包、解包、安装、加载验证分发物；清单使用单一来源，测试 fixture 不得镜像生产硬编码清单。

## 范围

- 每次 `npm publish`（含 hotfix）**之前**
- 每次新增 core extension（`assets/.pi/extensions/<new>/`）**合并之前**
- 每次调整任何 core extension 的 `pkgSubPath` / `targetSubPath` 路径映射

## 验证门（四步，必须全过）

### 1. 打包（`npm pack`）

```
npm pack
```

产出 `<pkg-name>-<version>.tgz`。**不允许**直接 publish——必须先看清单。

### 2. 解包（内容核对）

把 tarball 解到临时目录（**不要**用 `--dry-run` 跳过这一步——dry-run 列表与实际 tar 内容偶有出入）。`TGZ` 为 tarball 的实际绝对路径：

```
VERIFY_DIR=$(mktemp -d)
tar -xzf "$TGZ" -C "$VERIFY_DIR"
```

**断言**：

- tarball 有 `package/` 顶层，含 `dist/`、`assets/`、`README*.md`、`LICENSE`；不含 `src/`、`node_modules/`、`.pi/`、仓库 `docs/` 与已于 0.2.1 移除的 bash bootstrap（历史见 [[release-history.md]]）
- `assets/.pi/extensions/` 中每个 core 扩展的分发文件齐全。

### 3. install（端到端落盘）

解包后的 `dist/` 是裸 bundle：`@inquirer/prompts` / `@inquirer/core` 在 tsup 配置里是 external，直接 `node .../dist/bin.js` 可能在临时目录里找不到依赖。因此用候选 tgz 在一个隔离 prefix 装出 CLI 及其依赖，再用这个 CLI 做安装（依赖由 pnpm 管理）：

```
TARGET=$(mktemp -d)
PREFIX=$(mktemp -d)
pnpm --dir "$PREFIX" add "$TGZ"
"$PREFIX/node_modules/.bin/pisquad" install --yes "$TARGET"
```

**断言**：退出码为 0，包内单一 core 清单中的扩展均落盘；关键能力由加载后的行为和分发内容验证，避免只用源文件标识符证明安装成功。

### 4. 入口加载（断言分发扩展真能跑起来）

用真实 Pi host 加载上一步从候选 tgz 装出的扩展（装在 `$TARGET` 里）。检查无加载错误，并验证 0.4.0 当前契约：主会话注册四个编排工具，子会话注册两个同伴工具，`/subagents` 面板可用；agent 模板随包提供；upgrade 保留用户本地模型；工具权限由 prompt 约束，而非模板 `tools` / `tools_deny` 白名单。

这一步可以在隔离目录完成：真实 Pi 加载从候选 tgz 安装出来的扩展即可。只看源码或用 mock 导入模块不能替代这一步。

## 新增 core 扩展的契约

新增 `assets/.pi/extensions/<new>/` 时，必须**一次性**改齐以下位置：

| # | 位置 | 改动 |
|---|------|------|
| 1 | `src/lib/plugins/core.ts` `EXTENSION_DIRS` | 加 `<new>`（**唯一清单 / install 端**；已 `export`，被 #2、测试、L4 manifest 测试共同 import） |
| 2 | `src/commands/upgrade.ts` `includes` 数组 | **无需手动维护**——已 `import { EXTENSION_DIRS } from "../lib/plugins/core.js"` 并在构造 `includes` 时 `...Array.from(EXTENSION_DIRS).map((sub) => ({ pkgSubPath: `.pi/${sub}`, targetSubPath: `.pi/${sub}` }))` 派生 |
| 3 | `test/install/core-extension-manifest.test.ts` | 断言循环**自动覆盖**（以 `EXTENSION_DIRS` 为源循环） |
| 4 | `test/upgrade/manifest.test.ts` | 断言循环**自动覆盖**（同源 `EXTENSION_DIRS`），端到端验证 upgrade 路径同样落盘 |
| 5 | `test/<新扩展>/` | 新增单元测试，覆盖入口加载（步骤 4） |
| 6 | `docs/architecture/overview.md` Extensions 表 | 加一行扩展说明 |
| 7 | `docs/architecture/decisions/`（必要时） | 重大架构决策新增 ADR |
| 8 | `docs/release-history.md` | 按**版本**加一条 `## <version> <主题>` 小节（按版本归档，不依赖小标题名） |

**单源派生（0.3.1 返工后）**：core 扩展集合在 `core.ts` 的 `EXTENSION_DIRS` 是**唯一事实来源**——`upgrade.ts` 的 `includes`、install 侧 L4 测试、upgrade 侧 L4 测试都从同一份 `EXTENSION_DIRS` 派生，因此「install 与 upgrade 漏一边」这个 0.3.1 bug 的根因结构上消失。**新增 core 扩展只需改 #1**，#2–#4 自动跟进。仍需人盯的：#5（新增扩展要写自己的单测）、#6/7/8（文档同步）。

**已废弃（0.2.1）**：bash bootstrap 脚本与 `curl | bash` 入口；本约定的 install 路径全部基于 `pisquad install`。

## 反模式：测试 fixture 镜像生产硬编码清单（0.3.1 教训记录）

### 历史现场（0.3.1 bug 出现时）

`test/upgrade/decision.test.ts` 当时有一段 fixture：

```
const MANAGED_INCLUDES: PkgInclude[] = [
  { pkgSubPath: ".pi/extensions/subagent", ... },
  { pkgSubPath: ".pi/extensions/wikilink-lint", ... },
  // <bash-guard 应在这里——fixture 过旧>
];
```

这是**反模式**，因为：

1. **fixture 与生产代码是两份独立的事实来源**——fixture 写死一次后，生产改 `upgrade.ts` 加 `bash-guard`，fixture 不会自动跟新
2. 单测照过：fixture 缺 `bash-guard` 不影响 decision 层测试用例的输入/输出契约，red/green 信号丢失
3. 单元测试通过 ≠ 发布物正确：端到端落盘这一层没有任何 fixture 镜像的兜底

0.3.1 bug 正是因此逃逸单测层——fixture 镜像生产清单的「写一次就过」形式让决策层测试在 `bash-guard` 缺失时仍 green，端到端层没有任何测试。

### 当前实现（0.3.1 返工后）

fixture 改为**从生产 import 派生**：

```ts
import { EXTENSION_DIRS } from "../../src/lib/plugins/core.js";

const MANAGED_INCLUDES: PkgInclude[] = Array.from(EXTENSION_DIRS).map((sub) => ({
  pkgSubPath: `.pi/${sub}`,
  targetSubPath: `.pi/${sub}`,
}));
```

`EXTENSION_DIRS` 已 `export`，fixture 与生产同源——生产侧漏加 / 错加 `bash-guard` 时，fixture 自动同步翻转，单测与端到端都看得到 red。**两套清单漂移的结构性风险**随之消失：不再有「一份生产清单、一份镜像清单」的概念，只有一份源 + 派生者。

### 原则（适用于后续任何测试 fixture）

测试 fixture 不得硬编码镜像生产清单。允许的四种形式：
| 形式 | 适用场景 | 例子（本仓实现） |
|------|---------|------------------|
| **从生产代码 export** | 生产侧本来就要 export 的清单 | `core.ts` 的 `EXTENSION_DIRS` 已 `export`；`test/upgrade/decision.test.ts` 的 `MANAGED_INCLUDES` = `Array.from(EXTENSION_DIRS).map(...)`，从生产 import；`test/install/core-extension-manifest.test.ts` 与 `test/upgrade/manifest.test.ts` 也以 `EXTENSION_DIRS` 为源循环断言 |
| **断言两端清单一致** | install 清单与 upgrade 清单各自封闭、需强制同步 | 返工后已不需要——install 与 upgrade 共用 `EXTENSION_DIRS`，不存在「两端」。仅当未来出现真独立的清单时才走此形式 |
| **端到端 e2e 断言** | 不能依赖中间 fixture | `test/install/core-extension-manifest.test.ts`（spawn `node dist/bin.js install --yes <tmp>` 后断言 `<tmp>/.pi/extensions/<name>/index.ts` 落盘）+ `test/upgrade/manifest.test.ts`（in-process `upgradeCommand` + fake `DecisionDeps`，断言 `<target>/.pi/extensions/<name>/index.ts` 落盘） |
| **分发物加载后的行为验收** | 能力对 LLM 与用户可见（工具注册、面板、模板、升级保留模型） | 在解包后的分发目录安装并加载实际扩展，检查主侧四工具、子侧两工具、面板、模板与升级保留模型。0.3.2 曾用固定符号正则（`aggregateUsageToUsage` 等）代替这一步，那组断言不适用于 0.4.0 |

任一新增 core 扩展**不得**走「在测试 fixture 里硬编码一份镜像清单」这种形式——新增 core 扩展的 L4 覆盖由 #1（`EXTENSION_DIRS`）+ #3/#4（基于它的断言循环）自动跟进，不需要人手动同步。

### 版本背景与语义断言

0.3.2 曾以 `aggregateUsageToUsage`、`appendUsageLines`、`renderTranscript` 与 `cost.total` 锚定用量和 transcript 能力。它们是当时的发布契约；固定符号及 `cost.total` 断言不适用于 0.4.0，不能继续作为当前验收标准。0.3.2 的历史背景保留在 [[release-history.md]]。

当前应围绕分发物加载后的实际能力验收：主侧四工具、子侧两工具、面板可用、模板随包、升级保留本地模型，以及权限由 prompt 约束。不要把源文本正则检查当成实际加载验证。

## 跨文档引用

- 决策依据：ADR [[architecture/decisions/0001-pisquad-cli.md]] 第 7 条（CLI 版本 vs assets 版本独立，hotfix 最小颗粒）+ ADR [[architecture/decisions/0003-interactive-upgrade.md]]（管理区 `.pi/extensions/**` 始终覆盖，扩展是发布物一部分）
- 验证实现与 0.3.2 历史：`test/install/core-extension-manifest.test.ts`、`test/upgrade/manifest.test.ts` 覆盖清单落盘；`test/subagent/` 覆盖扩展契约。旧的 `cost.total` 等固定符号断言仅是 0.3.2 背景，不代表 0.4.0 发布验收已完成。
- 触发本约定的历史事件：[[release-history.md]] 中按版本归档的条目（0.3.1 `bash-guard` 同步清单修复；返工后改走「单源派生」路线；0.3.2 曾以固定符号正则锚定 usage 与 transcript 能力）