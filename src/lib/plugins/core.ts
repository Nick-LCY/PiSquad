import { copyDir, type CopyOptions } from "../copy.js";
import { resolveAsset } from "../paths.js";
import { atomicWriteFile } from "../fs-safe.js";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { withAgentModel } from "../agent-model.js";
import type { Logger, PluginOptions } from "./types.js";

/** Options for the core channel: the plugin options plus the agent model. */
export interface CoreInstallOptions extends PluginOptions {
  /**
   * Model to write into the agent templates shipped by this package.
   *
   * When omitted the templates keep whatever `model:` value they carry in
   * `assets/.pi/agents/`.
   */
  model?: string;
}

/**
 * Single source of truth for the core-channel extension set. Both the
 * `install` path (`installCore` below) and the `upgrade` path
 * (`src/commands/upgrade.ts` `includes` array) must derive their managed
 * includes from this set so a new core extension lands in both code paths
 * in lockstep. See ADR [[architecture/decisions/0004-subagent-suspension-arbitration.md]]
 * and the L4 contract in `docs/conventions/release-verification.md`.
 *
 * Entries are paths relative to `assets/.pi/` (i.e. the install root for
 * extensions). The upgrade pipeline prepends `.pi/` when projecting this
 * set into `PkgInclude` form.
 *
 * `bash-guard` is a core extension: it injects a 300s default timeout on
 * every bash tool call (so deadlocked sub-agents fail fast instead of
 * hanging the parent chain), and teaches the LLM via three complementary
 * surfaces when that default fires. It has no `node_modules` and ships
 * directly from `assets/.pi/extensions/bash-guard/index.ts`.
 *
 * Optional extensions (codegraph, entire) are NOT in this set: they are
 * copied by their own channel plugins (`installCodegraph`, `installEntire`)
 * so that `--yes` (core only) never copies code whose `node_modules` we
 * cannot ship.
 */
export const EXTENSION_DIRS = new Set([
  "extensions/subagent",
  "extensions/wikilink-lint",
  "extensions/bash-guard",
]);

/**
 * Copy the agent templates that ship with this package into
 * `<target>/.pi/agents/`, rewriting the `model:` frontmatter field with the
 * model the user picked at install time.
 *
 * Scope rules:
 * - Only files that exist in `assets/.pi/agents/` are written. A user's own
 *   extra agents (files that live only under `<target>/.pi/agents/`) are left
 *   untouched — the installer never reaches into content it did not ship.
 * - The rewrite happens while copying (via `copyDir`'s `transform` hook), so
 *   the file on disk is written once with the final content — no
 *   read-modify-write of the user's tree, no second traversal.
 * - `--dry-run` writes nothing.
 */
function installAgentTemplates(
  source: string,
  destination: string,
  model: string | undefined,
  dryRun: boolean,
  logger: Logger,
): void {
  const options: CopyOptions = {
    transform: (relativePath, content) =>
      model && relativePath.endsWith(".md") ? withAgentModel(content, model) : content,
  };
  if (dryRun) options.dryRun = true;
  copyDir(source, destination, options);
  logger.info(
    dryRun
      ? `[dry-run] copy agents → .pi/agents (model: ${model ?? "template default"})`
      : `copied agents → .pi/agents (model: ${model ?? "template default"})`,
  );
}

/**
 * Copy the "core" payload (agents, skills, only the always-on extensions
 * subagent + wikilink-lint + bash-guard source trees).
 *
 * The optional codegraph / entire extensions are NOT copied here — they are
 * installed by their own channel plugins when the user passes `--with`. This
 * keeps the core payload stable per the PRD decision "core locked, codegraph /
 * entire optional", and avoids shipping codegraph source without its
 * `node_modules` (which would break `import typebox` at pi load time).
 */
export async function installCore(target: string, opts: CoreInstallOptions): Promise<void> {
  const logger = opts.logger;
  const baseAsset = resolveAsset(".pi");

  // Agent templates: copied through `copyDir`'s transform hook so the
  // selected model can be baked into the frontmatter on the way in.
  const agentsSource = join(baseAsset, "agents");
  const agentsDestination = join(target, ".pi", "agents");
  if (!existsSync(agentsSource)) {
    logger.warn(`Skipping missing asset directory: ${agentsSource}`);
  } else {
    installAgentTemplates(agentsSource, agentsDestination, opts.model, opts.dryRun === true, logger);
  }

  const simpleDirs = ["skills"];
  for (const sub of simpleDirs) {
    const source = join(baseAsset, sub);
    const destination = join(target, ".pi", sub);
    if (!existsSync(source)) {
      logger.warn(`Skipping missing asset directory: ${source}`);
      continue;
    }
    if (opts.dryRun) {
      copyDir(source, destination, { dryRun: true });
    } else {
      copyDir(source, destination);
    }
    logger.info(`copied ${sub} → .pi/${sub}`);
  }

  // Docs payload lives at assets/docs/ and is part of the core channel
  // (always installed). Consumers treat <target>/docs/ as the documentation
  // library template — see docs/conventions/.
  const docsSource = resolveAsset("docs");
  const docsDestination = join(target, "docs");
  const onSkip = (rel: string, reason: string): void => logger.warn(`Skipped ${rel} (${reason})`);
  if (!existsSync(docsSource)) {
    logger.warn(`Skipping missing asset directory: ${docsSource}`);
  } else if (opts.dryRun) {
    copyDir(docsSource, docsDestination, { dryRun: true });
    logger.info(`[dry-run] copy docs → docs`);
  } else {
    copyDir(docsSource, docsDestination, { onSkip });
    logger.info(`copied docs → docs`);
  }

  for (const sub of EXTENSION_DIRS) {
    const source = join(baseAsset, sub);
    const destination = join(target, ".pi", sub);
    if (!existsSync(source)) {
      if (opts.dryRun) {
        logger.info(`[dry-run] skip missing: assets/.pi/${sub}`);
      } else {
        logger.warn(`Skipping missing asset directory: ${source}`);
      }
      continue;
    }
    const options: {
      filter: (_abs: string, rel: string) => boolean;
      dryRun?: boolean;
      onSkip?: (rel: string, reason: string) => void;
    } = {
      filter: (_abs: string, rel: string) => rel !== "node_modules" && rel !== "package-lock.json",
      onSkip: (rel: string, reason: string) => logger.warn(`Skipped ${rel} (${reason})`),
    };
    if (opts.dryRun) options.dryRun = true;
    copyDir(source, destination, options);
    logger.info(`copied ${sub} → .pi/${sub}`);
  }

  // Pin the .pi/.gitignore so users do not accidentally check node_modules in.
  const gitignorePath = join(target, ".pi", ".gitignore");
  if (opts.dryRun) {
    logger.info(`[dry-run] write ${gitignorePath}`);
  } else if (!existsSync(gitignorePath)) {
    atomicWriteFile(gitignorePath, "node_modules\n");
  }
}
