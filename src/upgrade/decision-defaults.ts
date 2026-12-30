import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { select, editor, Separator } from "@inquirer/prompts";
import pc from "picocolors";
import { execCapture as defaultExecCapture, which as defaultWhich } from "../lib/env.js";
import { logger } from "../lib/logger.js";
import type {
  DecisionDeps,
  FileKind,
  PlanEntry,
  StrategyMode,
} from "./decision.js";

/**
 * Default `DecisionDeps` for production use.
 *
 * Wires the real @inquirer/prompts `select` (arrow-navigation) and `editor` prompts plus the
 * `diff` CLI (with a read-and-print fallback when `diff` is not installed)
 * into the dependency-injected decision layer. Tests bypass this module
 * entirely and construct fake `DecisionDeps` to drive every branch.
 *
 * `target` and `assetsRoot` are stashed on the returned object so the
 * `openEditor` adapter can resolve absolute paths for the file it streams
 * into the editor. They are intentionally NOT used by `promptStrategy` or
 * `promptFileDecision` — those only need to know the per-file entry.
 */
export function buildDefaultDecisionDeps(
  target: string,
  assetsRoot: string,
  overrides: BuildDefaultDecisionDepsOptions = {},
): DecisionDeps {
  const which = overrides.which ?? defaultWhich;
  const execCapture = overrides.execCapture ?? defaultExecCapture;
  const editorPrompt = overrides.editorPrompt ?? editor;
  const newContent = overrides.newContent;
  return {
    promptStrategy: defaultPromptStrategy,
    promptFileDecision: defaultPromptFileDecision,
    renderUnifiedDiff: (relPath, kind) =>
      defaultRenderUnifiedDiffForEntry(relPath, kind, {
        target,
        assetsRoot,
        which,
        execCapture,
        newContent,
      }),
    openEditor: (relPath: string) =>
      defaultOpenEditor(relPath, target, assetsRoot, editorPrompt, newContent),
    sha256Content: defaultSha256Content,
  };
}

/** Optional overrides for `buildDefaultDecisionDeps`. All fields default
 * to the real implementation from `lib/env.js`. Tests use these to inject
 * stubs (e.g. simulate a missing `diff` binary). */
export interface BuildDefaultDecisionDepsOptions {
  which?: (cmd: string) => string | null;
  execCapture?: typeof defaultExecCapture;
  /**
   * Override for the `@inquirer/prompts` `editor` prompt. Production
   * code leaves this unset; tests inject a stub that returns a
   * pre-canned string (or throws) so they can exercise the merge
   * buffer construction and the fallback path without spawning a
   * real editor.
   */
  editorPrompt?: typeof editor;
  /**
   * Resolve the *effective* package content for a target-relative path.
   *
   * The upgrade command injects this hook so the diff preview and the
   * `$EDITOR` merge buffer show exactly the content that would land on disk
   * — for agent templates that means the shipped template with the user's
   * locally configured model preserved. Returning `undefined` falls back to
   * reading the shipped asset file.
   */
  newContent?: (relPath: string) => string | undefined;
}

/**
 * Top-level strategy picker: batch-adopt (default), batch-keep, or per-file.
 *
 * Uses the @inquirer/prompts `select` widget so the user navigates with
 * arrow keys instead of typing a single letter. `select` highlights the
 * default choice by matching `default` against a choice's `value`, so the
 * `default` string must be one of the `value`s below — not a letter key
 * or an index.
 */
async function defaultPromptStrategy(): Promise<StrategyMode> {
  const result = await select({
    message: "Choose upgrade strategy for interactive files",
    default: "all-adopt",
    choices: [
      {
        name: "Adopt new version for every file (recommended)",
        value: "all-adopt",
        description: "Overwrite all interactive files (0.1.1 behaviour)",
      },
      {
        name: "Keep my current files (skip all updates)",
        value: "all-keep",
        description: "Keep local changes, skip new content this run",
      },
      {
        name: "Decide per file",
        value: "per-file",
        description: "Review the diff and choose per file",
      },
    ],
  });
  if (result === "all-adopt" || result === "all-keep" || result === "per-file") return result;
  // Defensive: should never happen given the choices above.
  return "all-adopt";
}

/**
 * Per-file decision prompt. The choices vary by `kind` because the user's
 * mental model is different for an existing-but-modified file vs. a brand
 * new file vs. one slated for deletion under --prune.
 *
 * When `remaining > 0` we append two batch entries separated from the
 * base choices by a `Separator`:
 *
 *   - "Adopt all remaining (N)" — collapse every subsequent file to adopt.
 *   - "Keep all remaining (N)" — collapse every subsequent file to keep.
 *
 * The sentinel values `__adopt-all` / `__keep-all` are recognised by
 * `resolveUpgradeActions` to fan the decision out and exit the per-file loop.
 *
 * `select` highlights the default choice by matching `default` against a
 * choice's `value`; descriptions carry the contextual hint. We no longer
 * suffix `(default)` onto the choice name — the renderer renders the
 * highlight directly.
 */
type FileDecisionAnswer = "adopt" | "keep" | "edit" | "__adopt-all" | "__keep-all";

async function defaultPromptFileDecision(
  entry: PlanEntry,
  remaining: number,
  kind: FileKind,
): Promise<FileDecisionAnswer> {
  const header = describeEntry(entry);
  const defaultValue: FileDecisionAnswer = kind === "modified" ? "keep" : "adopt";
  const baseChoices: Array<{ name: string; value: FileDecisionAnswer; description?: string }> =
    kind === "modified"
      ? [
          {
            name: "Adopt new version",
            value: "adopt",
            description: "Overwrite local with the new version",
          },
          {
            name: "Keep my version",
            value: "keep",
            description: "Keep your local version (safe)",
          },
          {
            name: "Edit / merge manually in $EDITOR",
            value: "edit",
            description: "Merge the new version into local via $EDITOR",
          },
        ]
      : kind === "added"
        ? [
            {
              name: "Adopt new file",
              value: "adopt",
              description: "Write the new file",
            },
            {
              name: "Skip (don't add this file)",
              value: "keep",
              description: "Do not add this file",
            },
          ]
        : [
            {
              name: "Delete (--prune)",
              value: "adopt",
              description: "Delete this file (only effective with --prune)",
            },
            {
              name: "Keep my file",
              value: "keep",
              description: "Keep your local copy",
            },
          ];

  const batchChoices: Array<{ name: string; value: FileDecisionAnswer; description: string }> =
    remaining > 0
      ? [
          {
            name: `Adopt all remaining (${remaining})`,
            value: "__adopt-all",
            description: `Adopt the new version for all ${remaining} remaining files`,
          },
          {
            name: `Keep all remaining (${remaining})`,
            value: "__keep-all",
            description: `Keep local for all ${remaining} remaining files`,
          },
        ]
      : [];

  const answer = await select<FileDecisionAnswer>({
    message: header,
    default: defaultValue,
    choices:
      batchChoices.length > 0
        ? [...baseChoices, new Separator(), ...batchChoices]
        : baseChoices,
  });
  if (answer === "__adopt-all" || answer === "__keep-all") return answer;
  if (answer === "adopt" || answer === "keep" || answer === "edit") return answer;
  // Defensive: fall back to keep if the prompt somehow returns an unknown value.
  return "keep";
}

function describeEntry(entry: PlanEntry): string {
  const verb = entry.kind === "modified" ? "modified" : entry.kind === "added" ? "added" : "removed";
  return `${entry.relPath} (${verb})`;
}

/**
 * Render a unified diff (or contents) for one file.
 *
 * The "new" side is either the shipped asset file at `toAbs` or — when
 * `toContent` is given — an in-memory content that differs from the shipped
 * bytes (an agent template with the user's locally configured model
 * preserved). `diff -u` only works on files, so in-memory content is
 * materialised in a throw-away temp directory (outside the install target)
 * that is removed again in a `finally` block. The diff header shows the
 * asset path, never the temp path.
 *
 * Uses the system `diff` CLI when available; otherwise prints the new
 * version's full content under a clear header so the user can still review
 * what would land.
 *
 * Returns the rendered string (also printed to the upgrade log) so callers
 * that want to keep the diff around — e.g. for a `--diff-out` flag — can
 * consume it without re-running `diff`.
 *
 * This is the low-level helper that powers `defaultRenderUnifiedDiffForEntry`
 * (the kind-aware adapter wired into `DecisionDeps`). It is exported so
 * tests can exercise the `diff`/`readFileSync` fallback paths without
 * having to mock the whole `DecisionDeps` surface.
 */
async function defaultRenderUnifiedDiff(
  relPath: string,
  fromAbs: string,
  toAbs: string,
  deps: { which: (cmd: string) => string | null; execCapture: typeof defaultExecCapture } = {
    which: defaultWhich,
    execCapture: defaultExecCapture,
  },
  toContent?: string,
): Promise<string> {
  logger.info(`--- unified diff for ${relPath} ---`);
  if (deps.which("diff") !== null) {
    const temp = toContent === undefined ? null : writeTempContent(toContent, fromAbs);
    const toPath = temp?.path ?? toAbs;
    try {
      const result = await deps.execCapture("diff", ["-u", fromAbs, toPath]);
      // Show the asset path in the header instead of the temp file path.
      const stdout = result.stdout.trim().split(toPath).join(toAbs).trim();
      if (stdout.length === 0) {
        logger.info("(files are identical)");
        return "";
      }
      for (const line of stdout.split(/\r?\n/)) printDiffLine(line);
      if (result.exitCode > 1) {
        // diff exits 1 when files differ — expected. > 1 means actual error.
        logger.warn(`diff exited ${result.exitCode}: ${result.stderr.trim()}`);
      }
      return stdout;
    } finally {
      temp?.cleanup();
    }
  }
  // Fallback: print the new version in full so the user can still review.
  logger.info("(diff CLI not found; showing new version in full)");
  logger.info("New version from assets:");
  const newContent = toContent ?? readFileSync(toAbs, "utf-8");
  for (const line of newContent.split(/\r?\n/)) printDiffLine(line);
  return newContent;
}

/**
 * Materialise `content` in a throw-away temp directory so `diff -u` can be
 * used on it. The caller MUST call `cleanup()` — the directory lives in the
 * OS temp dir, never inside the install target, so a dry-run cannot touch
 * the user's project.
 */
function writeTempContent(
  content: string,
  likePath: string,
): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "pisquad-preview-"));
  const path = join(dir, basename(likePath));
  try {
    writeFileSync(path, content, "utf-8");
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  return {
    path,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/**
 * Print a single line from a unified diff with git-style coloring.
 *
 * `diff -u` lines start with `+++ `/`--- ` (file headers), `@@` (hunk
 * header), `+` (added), `-` (removed), or a single space / nothing
 * (context). We dispatch by prefix — the file-header checks must run
 * first so `+++ b` does not also match the `+` rule. Output goes
 * straight to stdout via `console.log` so we do not double-wrap lines
 * in `logger.info`'s cyan (which would mutate git's color scheme).
 *
 * Non-diff lines (e.g. the readFileSync fallback body) have no
 * recognised prefix and pass through uncoloured.
 */
function printDiffLine(line: string): void {
  if (line.startsWith("+++ ") || line.startsWith("--- ")) {
    console.log(pc.dim(line));
  } else if (line.startsWith("@@")) {
    console.log(pc.cyan(line));
  } else if (line.startsWith("+")) {
    console.log(pc.green(line));
  } else if (line.startsWith("-")) {
    console.log(pc.red(line));
  } else {
    console.log(line);
  }
}

export { defaultRenderUnifiedDiff };

/**
 * Kind-aware adapter for the per-file diff preview that the decision
 * layer fires BEFORE `promptFileDecision`. Resolves the file kind to the
 * appropriate view using the closures captured by
 * `buildDefaultDecisionDeps`:
 *
 *   - `modified` → unified diff (`diff -u <fromAbs> <toAbs>`) with the
 *      existing fallback when the system `diff` CLI is missing.
 *   - `added`    → just print the new file's contents (there's nothing
 *      to diff against).
 *   - `removed`  → print the file that would be deleted (or a notice
 *      when it's already gone from disk).
 *
 * Errors reading individual files are logged as warnings and the preview
 * returns an empty string — the decision layer swallows the empty
 * response and proceeds to the prompt. This matches requirement #5 of
 * the diff-preview wiring (render failure must not block the prompt).
 */
async function defaultRenderUnifiedDiffForEntry(
  relPath: string,
  kind: FileKind,
  ctx: {
    target: string;
    assetsRoot: string;
    which: (cmd: string) => string | null;
    execCapture: typeof defaultExecCapture;
    /**
     * Effective package content resolver. When it returns a string for the
     * entry, that content replaces the shipped asset file as the "new" side
     * of the preview (agent templates with the user's model preserved).
     */
    newContent?: (relPath: string) => string | undefined;
  },
): Promise<string> {
  if (kind === "modified") {
    const fromAbs = join(ctx.target, relPath);
    const toAbs = join(ctx.assetsRoot, relPath);
    // The effective content (when the caller supplies one) replaces the
    // shipped asset file as the "new" side of the preview.
    const effective = ctx.newContent?.(relPath);
    return defaultRenderUnifiedDiff(
      relPath,
      fromAbs,
      toAbs,
      {
        which: ctx.which,
        execCapture: ctx.execCapture,
      },
      effective,
    );
  }
  if (kind === "added") {
    const toAbs = join(ctx.assetsRoot, relPath);
    logger.info(`--- new file ${relPath} ---`);
    let content: string;
    try {
      content = readFileSync(toAbs, "utf-8");
    } catch (error) {
      logger.warn(
        `could not read new version of ${relPath}: ${
          error instanceof Error ? error.message : String(error)
        } — skipping preview`,
      );
      return "";
    }
    // Every line is an addition — render in green to match git's colour.
    for (const line of content.split(/\r?\n/)) console.log(pc.green(line));
    return content;
  }
  // kind === "removed"
  const oldAbs = join(ctx.target, relPath);
  logger.info(`--- ${relPath} (no longer exists in new version) ---`);
  try {
    const content = readFileSync(oldAbs, "utf-8");
    logger.info("Current content (would be removed when --prune is in effect):");
    // Whole-file removal preview — red mirrors git's `diff --old-only` view.
    for (const line of content.split(/\r?\n/)) console.log(pc.red(line));
    return content;
  } catch {
    logger.info("(this file no longer exists on disk either)");
    return "";
  }
}

export { defaultRenderUnifiedDiffForEntry };

/**
 * Open the user's editor on a git-merge-style conflict marker buffer
 * containing both the current and incoming versions of `relPath`, and
 * return whatever the user saved. Falls back to logging a warning and
 * returning an empty string (which `resolveUpgradeActions` treats as
 * "keep my version") if the editor is missing or exits non-zero.
 *
 * The buffer is pre-populated with markers so the user can resolve the
 * merge in $EDITOR by hand and save directly — there is no second
 * "press Enter to confirm" step.
 */
export async function defaultOpenEditor(
  relPath: string,
  target: string,
  assetsRoot: string,
  editorPrompt: typeof editor = editor,
  newContent?: (relPath: string) => string | undefined,
): Promise<string> {
  const currentPath = join(target, relPath);
  const newPath = join(assetsRoot, relPath);
  let current = "";
  try {
    current = readFileSync(currentPath, "utf-8");
  } catch (error) {
    logger.warn(
      `could not read current version of ${relPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let incoming = "";
  // The "incoming" side is the effective package content — for agent
  // templates that is the shipped template with the user's locally
  // configured model preserved, i.e. exactly what an "adopt" would write.
  const effective = newContent?.(relPath);
  if (effective !== undefined) {
    incoming = effective;
  } else {
    try {
      incoming = readFileSync(newPath, "utf-8");
    } catch (error) {
      logger.warn(
        `could not read new version of ${relPath}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  logger.info(`--- editing ${relPath} ---`);

  // Ensure each side of the conflict ends with a newline so the `=======`
  // and `>>>>>>>` markers always land on their own line, even when the
  // underlying file has no trailing newline.
  const ensureTrailingNewline = (s: string): string => (s.endsWith("\n") ? s : `${s}\n`);
  const postfix = editorPostfix(relPath);
  const mergeBuffer =
    `<<<<<<< current (your version)\n` +
    `${ensureTrailingNewline(current)}` +
    `=======\n` +
    `${ensureTrailingNewline(incoming)}` +
    `>>>>>>> incoming (new version)\n`;

  try {
    const edited = await editorPrompt({
      message: `Edit ${relPath} (resolve the markers and save; an empty file means "keep my version")`,
      default: mergeBuffer,
      postfix,
      waitForUserInput: false,
      // Reject any buffer that still contains conflict markers — the user
      // must remove all `<<<<<<<` / `>>>>>>>` before saving or the merge
      // would be considered unmerged downstream. `@inquirer/editor`'s
      // `editorTheme.validationFailureMode` defaults to `'keep'`, so the
      // user keeps their in-progress text and the prompt returns to
      // `idle` for another edit pass.
      validate: (text: string) => {
        if (text.includes("<<<<<<<") || text.includes(">>>>>>>")) {
          return "Conflict markers are still present — resolve them and save again.";
        }
        return true;
      },
    });
    return edited;
  } catch (error) {
    logger.warn(
      `editor failed for ${relPath}: ${error instanceof Error ? error.message : String(error)} — keeping current version`,
    );
    return "";
  }
}

/**
 * Compute the `postfix` value passed to `@inquirer/editor` for syntax
 * highlighting inside the spawned editor. Falls back to the file's own
 * basename when the path has no extension but starts with a dot (e.g.
 * `.gitignore`, `.eslintrc`) so those files still get meaningful
 * highlighting; otherwise defaults to `.txt`.
 */
function editorPostfix(relPath: string): string {
  const ext = extname(relPath);
  if (ext) return ext;
  const base = basename(relPath);
  if (base.startsWith(".") && base.length > 1) return base;
  return ".txt";
}

/** Default SHA-256 hex of an in-memory string. */
function defaultSha256Content(content: string): string {
  return createHash("sha256").update(content, "utf-8").digest("hex");
}
