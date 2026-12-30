import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface CopyOptions {
  filter?: (source: string, relativePath: string) => boolean;
  dryRun?: boolean;
  /**
   * Called once per entry that is intentionally skipped. Callers can use
   * this to surface warnings (e.g. symlinks in the asset tree, which we
   * deliberately do not follow during a recursive copy).
   */
  onSkip?: (relativePath: string, reason: string) => void;
  /**
   * Optional content transform for regular files.
   *
   * When provided, a file is read as UTF-8 text, handed to `transform` and
   * the result is written instead of the original bytes. This lets a copy
   * rewrite content on the way in (e.g. bake the selected model into an
   * agent template's frontmatter) without a second traversal of the tree.
   *
   * The transform path is text-only: use it for text trees (the agent
   * templates), not for binary payloads.
   */
  transform?: (relativePath: string, content: string) => string;
}

/** Recursively copy a directory, optionally filtering entries or running as a preview. */
export function copyDir(src: string, dest: string, options: CopyOptions = {}): void {
  const copy = (sourceDir: string, destinationDir: string, relativeDir: string): void => {
    for (const entry of readdirSync(sourceDir)) {
      const source = join(sourceDir, entry);
      const entryRelativePath = relativeDir ? join(relativeDir, entry) : entry;
      if (options.filter && !options.filter(source, entryRelativePath)) continue;

      const stat = lstatSync(source);
      // Symlinks are skipped (not followed, not copied). Following them could
      // escape the source tree or copy a target that the caller never meant
      // to ship; the asset tree has no symlinks today, but stage-2 diff/
      // backup work will traverse user trees where symlinks are real.
      if (stat.isSymbolicLink()) {
        options.onSkip?.(entryRelativePath, "symlink");
        continue;
      }

      const destination = join(destinationDir, entry);
      if (stat.isDirectory()) {
        if (!options.dryRun) mkdirSync(destination, { recursive: true });
        copy(source, destination, entryRelativePath);
      } else {
        if (options.dryRun) {
          console.log(`copy ${entryRelativePath}`);
        } else if (options.transform) {
          mkdirSync(dirname(destination), { recursive: true });
          const content = readFileSync(source, "utf8");
          writeFileSync(destination, options.transform(entryRelativePath, content), "utf8");
        } else {
          mkdirSync(dirname(destination), { recursive: true });
          copyFileSync(source, destination);
        }
      }
    }
  };

  copy(src, dest, "");
}