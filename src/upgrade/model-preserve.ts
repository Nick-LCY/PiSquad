import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { preserveAgentModel } from "../lib/agent-model.js";

/**
 * Target-relative directory that holds the agent templates shipped by
 * `pisquad` (`.pi/agents/*.md`).
 */
export const AGENT_TEMPLATE_DIR = ".pi/agents";

/**
 * Map of target-relative path → the *effective* package content for that
 * path (i.e. what the package would write if the upgrade ran).
 *
 * The shipped agent templates carry a default `model:` in their YAML
 * frontmatter. A user may have pointed their agents at a different model —
 * either by editing the file by hand or by installing with an explicit
 * model. A plain byte-level diff would treat that as "the user modified the
 * file" and the upgrade would silently reset the user's choice.
 *
 * The effective package content for an agent template is therefore the
 * shipped template with the user's local model preserved. Everything that
 * consumes package content (diff hashing, the per-file diff preview, the
 * `$EDITOR` merge buffer, and the final write) uses this same map, so the
 * user always sees and gets exactly what lands on disk.
 */
export type PreservedContentMap = Map<string, string>;

export interface ComputePreservedContentOptions {
  /** The install target root (the user's project). */
  target: string;
  /** The package's `assets/` root — the shipped templates live here. */
  assetsRoot: string;
}

/**
 * True when `path` is a regular file. Uses `lstat` (not `stat`) on purpose:
 * symlinks are never followed, matching the conservative behaviour of
 * `lib/diff.ts` and `lib/copy.ts` (both skip symlinks).
 */
function isRegularFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Build the map of agent templates whose effective package content differs
 * from the shipped bytes because the user configured a different model.
 *
 * Rules:
 *
 *   - Only files under `.pi/agents/` that exist in BOTH the package and the
 *     target are considered. A missing local file means "install the
 *     default" — there is no local model to preserve.
 *   - Symlinks and non-regular files are skipped on both sides.
 *   - The local file's model is preserved inside the *shipped* template, so
 *     every other upstream change still lands normally.
 */
export function computePreservedContent(
  options: ComputePreservedContentOptions,
): PreservedContentMap {
  const preserved: PreservedContentMap = new Map();
  const pkgDir = join(options.assetsRoot, AGENT_TEMPLATE_DIR);

  let entries;
  try {
    entries = readdirSync(pkgDir, { withFileTypes: true });
  } catch {
    // No shipped agent templates (or an unreadable assets tree) — nothing
    // to preserve.
    return preserved;
  }

  for (const entry of entries) {
    // `Dirent.isFile()` is lstat-based: symlinks report isSymbolicLink()
    // and are therefore skipped instead of being followed.
    if (!entry.isFile()) continue;
    if (!entry.name.endsWith(".md")) continue;

    const relPath = `${AGENT_TEMPLATE_DIR}/${entry.name}`;
    const pkgPath = join(pkgDir, entry.name);
    const localPath = join(options.target, relPath);
    if (!isRegularFile(localPath)) continue;

    let pkgContent: string;
    let localContent: string;
    try {
      pkgContent = readFileSync(pkgPath, "utf-8");
      localContent = readFileSync(localPath, "utf-8");
    } catch {
      continue;
    }

    const effective = preserveAgentModel(pkgContent, localContent);
    // Only record an entry when preserving actually changed something.
    // Identical content means there is nothing to override.
    if (effective !== pkgContent) preserved.set(relPath, effective);
  }

  return preserved;
}
