---
prd: prds/pisquad-cli.md
status: done
---
# 任务：06 · plugins 安装模块（含 entire bug 修复）

> 阶段 1 · MVP

## 目标

把 `assets/.pi/` 下的 channel-specific 安装逻辑拆到 `src/lib/plugins/`，使 install 命令（07）按 channel 列表串起来。**本任务的关键是修 entire bug**。

## 完成标准

- [x] `src/lib/plugins/core.ts`：
  - 导出 `installCore(target, opts)`：拷贝 `assets/.pi/agents/` `assets/.pi/skills/` 到 `<target>/.pi/...`
  - 扩展按单源清单 `EXTENSION_DIRS` 拷贝（现行 `subagent` / `wikilink-lint` / `bash-guard`），install 与 upgrade 两侧都从它派生
  - **原文「core 连 codegraph 目录一起拷」已被取代**：codegraph / entire 由各自 channel 拷贝，core 不捎带 codegraph 的 `node_modules`
  - 现行 core 另拷贝 `assets/docs/` → `<target>/docs`，并写 `<target>/.pi/.gitignore`（`node_modules`）
- [x] `src/lib/plugins/codegraph.ts`：
  - 导出 `installCodegraph(target, opts)`：拷贝扩展源码后在 `<target>/.pi/extensions/codegraph/` 内跑 `npm install`（原文写「在 `<target>` 跑」），另拷 `codegraph.json` 到 `<target>` 根并 best-effort 跑 `codegraph init`
  - state 的 `channels.codegraph = true` 由 install 命令统一 `writeState` 落盘，不在 plugin 内部写
- [x] `src/lib/plugins/entire.ts`：
  - 导出 `installEntire(target, opts)`：
    1. **拷贝 `assets/.pi/extensions/entire/` 到 `<target>/.pi/extensions/entire/`**（修 bug）
    2. 在 `<target>` 跑 `entire enable --agent pi`（幂等；现行失败只 warn 并提示手动重跑，不中断安装）
    3. 记录到 state 的 `channels.entire = true`（同 codegraph，由 install 命令统一落盘）
  - 校验：勾选 entire 后 `<target>/.pi/extensions/entire/index.ts` 实际存在（**bug 修复验收**；拷贝先于 enable，验收结果见 [[release-history.md]] 0.1.0）
- [x] `src/lib/plugins/index.ts`：
  - 导出 `installChannels(target, channels, opts)`：按 `[core, codegraph?, entire?]` 顺序串起来；任一失败抛错并退出非零
- [x] 每个 plugin 函数接收 `opts: { dryRun?: boolean; logger: Logger }`，便于上层组合（类型在 `src/lib/plugins/types.ts`）

## 依赖

- 03 · CLI lib 基础