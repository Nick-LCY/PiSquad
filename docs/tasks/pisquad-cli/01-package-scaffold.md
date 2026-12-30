---
prd: prds/pisquad-cli.md
status: done
---
# 任务：01 · 包脚手架

> 阶段 1 · MVP

## 目标

把仓库根初始化为合法的 npm 包：建 `package.json` `tsconfig.json` `tsup.config.ts` `.npmignore`，并把 `dist/` 加入 `.gitignore`。本任务**不写任何业务代码**，只搭骨架，让后续 02–08 任务有地方落脚。

## 完成标准

- [x] `package.json` 含：
  - `name: "@nicklin/pisquad"`（交付时为 unscoped `pisquad`，因 npm 包名相似性规则被拒后改 scoped；`bin` 命令名仍是 `pisquad`）
  - `version`：由占位 `0.1.0` 随发布 bump，现行 `0.4.0`
  - `bin: { "pisquad": "dist/bin.js" }`
  - `files: ["dist", "assets", "README*.md", "LICENSE"]`（原列的 `"pisquad"` 是 bash bootstrap 入口，0.2.1 随脚本移除）
  - `engines: { "node": ">=18" }`
  - `dependencies`: `commander` `@inquirer/prompts` `picocolors`
  - `devDependencies`: `typescript` `tsup` `@types/node`（另含 `tsx` 供测试运行）
  - `scripts`: `build` `dev` `prepublishOnly`（另含 `pretest` / `test`）
- [x] `tsconfig.json` 含 `target: ES2022`、`module: ESNext`、`moduleResolution: bundler`、`strict: true`、`outDir: dist`（另含 `rootDir: src` / `noEmit: true` / `skipLibCheck`）
- [x] `tsup.config.ts` 输出单文件 `dist/bin.js`（bundle，shebang 注入），生成 sourcemap；`@inquirer/prompts` / `@inquirer/core` 设为 external 不进 bundle
- [x] `.npmignore` 显式排除 `src/` `node_modules/` `.pi/` `docs/` `tsconfig.json` `tsup.config.ts`（另含 `.codegraph/` `.entire/` `/codegraph.json`）
- [x] `.gitignore` 追加 `dist/`
- [x] `npm install` 在根目录跑通，锁文件提交
- [x] `npm run build` 跑通并产出 `dist/bin.js`（交付时为 hello-world 占位）

## 依赖

- 无