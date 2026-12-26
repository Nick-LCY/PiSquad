---
prd: prds/pisquad-cli.md
status: done
---
# 任务：09 · diff 与 backup lib

> 阶段 2 · upgrade 全套

## 目标

实现 `src/lib/diff.ts` 与 `src/lib/backup.ts`：用 sha256 比较「包内新树」与「目标当前树」，生成「将被覆盖、被删除、保留不变」三类清单；备份工具把将被覆盖的文件打成 tar.gz。**本任务必须把 docs/ 子树纳入 diff**。

## 完成标准

- [x] `src/lib/diff.ts`：
  - `sha256File(p)` / `sha256Dir(p)`：递归遍历目录，对每个文件算 sha256，返回 `{ relPath: hash }` 映射（现行跳过 symlink，与 `copy.ts` 对齐）
  - `diffTree(target, pkgIncludes, opts)`：比较 `assets/.pi/` ↔ `<target>/.pi/`、`assets/docs/` ↔ `<target>/docs/`（**路径映射必须显式，不漏 docs**）；原文的 `opts.include` 改为第二位置参数 `pkgIncludes: PkgInclude[]`，`opts` 只剩 `ignore` / `assetsRoot`
  - 返回 `DiffPlan`：
    ```ts
    {
      modified: Array<{ relPath: string, fromHash: string, toHash: string }>,  // 改了 → 备份 + 覆盖
      added:   Array<{ relPath: string, toHash: string }>,                     // 新增 → 直接复制
      removed: Array<{ relPath: string, fromHash: string }>,                   // 包内移除 → 默认保留
      unchanged: Array<{ relPath: string }>,
    }
    ```
  - 子树对由调用方显式声明（`pkgIncludes`），确保 `docs/` 被声明；另提供默认忽略名单（`node_modules` / `.pisquad` / `.codegraph` / `.entire` 等），避免 pisquad 自身产物被当成用户改动
- [x] `src/lib/backup.ts`：
  - `createBackup(target, files, label)`：
    1. 文件名 `<iso>-<label>.tar.gz`（去掉 `:` 与 `.`，参见 `conventions/install-state.md`）
    2. 写到 `<target>/.pi/.pisquad/backups/`
    3. tar 内路径相对 `<target>`（如 `docs/README.md`）
    4. 写完打印「Backed up N files → <path>」
    5. 现行另加硬门：缺 `tar` 命令直接报错；每个待备份文件必须存在且为普通文件，否则报错
  - `listBackups(target)`：列出已有备份，按时间排序
  - `pruneBackup(target, before)`：保留 `before` 之后的（本期不自动调用，仅供后续 `pisquad restore` 使用）
- [x] **docs 子树验收**：手工在 `<target>/docs/README.md` 写一行；运行 diffTree → 该文件出现在 `modified` 列表（实现层由 `includes` 保证，验收记录见 [[release-history.md]] 0.1.0）

## 依赖

- 03 · CLI lib 基础