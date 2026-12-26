---
prd: prds/pisquad-cli.md
status: done
---
# 任务：08 · README 基础更新

> 阶段 1 · MVP

## 目标

更新仓库根 `README.md`，把安装/使用从「`curl | bash` 单文件 bash 安装器」改成「npm CLI 主推」。本任务只覆盖 13（文档全面同步）的「安装与命令」部分，docs 库的同步留到 13。

## 完成标准

- [x] Quick Start 段：
  - **主推**：`npm i -g @nicklin/pisquad` + `pisquad install .`（交付时写的是 unscoped 包名，随包名 scoped 化改写）
  - ~~**兼容**：`curl -fsSL ... | bash` 一行仍可工作~~ —— 0.2.1 移除 bash bootstrap 与 `curl | bash` 入口，README 中的 curl 引用已全部删除，现行唯一安装入口是 npm 全局包
- [x] Commands 段列出：
  - `pisquad`（默认 install）
  - `pisquad install [path]` + flags 表
  - `pisquad upgrade [path]`（交付时为「占位说明：阶段 2 落地」，现行已完整落地，不再是占位）
  - `pisquad version`
  - `pisquad help`
- [x] Project Structure 段列出新增的 `src/` `dist/` `package.json` `tsconfig.json` `tsup.config.ts` `.npmignore`（其中 `dist/` 标 gitignored；不再列根 `pisquad` bootstrap）
- [x] 旧的「Installation」段里关于 bash 选择菜单、`< /dev/tty` 行为的描述全部移除或改为新流程的注脚
- [x] 双语（中文 + 英文）保持现状风格，本任务不破坏既有结构（`README.md` / `README.zh.md` 同步更新）

## 依赖

- 07 · install 命令