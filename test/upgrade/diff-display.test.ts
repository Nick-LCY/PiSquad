import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  defaultRenderUnifiedDiff,
  defaultRenderUnifiedDiffForEntry,
} from "../../src/upgrade/decision-defaults.js";

/**
 * `renderUnifiedDiff` must keep working when the system `diff` CLI is
 * absent (CI sandboxes, alpine base images, etc.). We force the fallback by
 * injecting a `which` stub that returns null, and verify the function
 * still returns the new version's content for downstream consumption.
 */
describe("defaultRenderUnifiedDiff", () => {
  it("falls back to readFileSync when diff CLI is missing", async () => {
    const fromAbs = join(mkdtempSync(join(tmpdir(), "pisquad-diff-from-")), "a.md");
    const toAbs = join(mkdtempSync(join(tmpdir(), "pisquad-diff-to-")), "b.md");
    const newContent = "new line one\nnew line two\n";
    writeFileSync(fromAbs, "old line one\nold line two\n", "utf-8");
    writeFileSync(toAbs, newContent, "utf-8");

    const result = await defaultRenderUnifiedDiff("docs/example.md", fromAbs, toAbs, {
      which: () => null,
      execCapture: async () => {
        throw new Error("execCapture must not be called when diff is missing");
      },
    });
    assert.equal(result, newContent, "fallback returns the new file's content");
  });

  it("uses diff CLI when available and returns its stdout", async () => {
    const fromAbs = join(mkdtempSync(join(tmpdir(), "pisquad-diff-from2-")), "a.md");
    const toAbs = join(mkdtempSync(join(tmpdir(), "pisquad-diff-to2-")), "b.md");
    writeFileSync(fromAbs, "old\n", "utf-8");
    writeFileSync(toAbs, "new\n", "utf-8");

    const fakeDiffOutput = "--- a\n+++ b\n-old\n+new";
    const result = await defaultRenderUnifiedDiff("docs/example.md", fromAbs, toAbs, {
      which: () => "/usr/bin/diff",
      execCapture: async () => ({ stdout: fakeDiffOutput, stderr: "", exitCode: 1 }),
    });
    assert.equal(result, fakeDiffOutput);
  });

  it("returns empty string when diff says files are identical", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pisquad-diff-same-"));
    const a = join(tmp, "a.md");
    const b = join(tmp, "b.md");
    const content = "same content\n";
    writeFileSync(a, content, "utf-8");
    writeFileSync(b, content, "utf-8");
    const result = await defaultRenderUnifiedDiff("same.md", a, b, {
      which: () => "/usr/bin/diff",
      execCapture: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    });
    assert.equal(result, "", "identical files → empty stdout");
  });
});

/**
 * `defaultRenderUnifiedDiffForEntry` is the kind-aware adapter wired into
 * `buildDefaultDecisionDeps`. It receives only `relPath` + `kind` (the
 * signatures the decision layer can safely pass without breaking the pure-
 * coordination contract) and resolves absolute paths itself. These tests
 * exercise every branch and the missing-file warning path.
 */
describe("defaultRenderUnifiedDiffForEntry", () => {
  // Helper: write a file under `root/relPath`, creating parent dirs as needed.
  function writeUnder(root: string, relPath: string, content: string): void {
    const abs = join(root, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf-8");
  }

  it("modified: uses diff CLI between <target>/<relPath> and <assetsRoot>/<relPath>", async () => {
    const target = mkdtempSync(join(tmpdir(), "pisquad-diffentry-tgt-"));
    const assetsRoot = mkdtempSync(join(tmpdir(), "pisquad-diffentry-ast-"));
    const relPath = "docs/example.md";
    writeUnder(target, relPath, "old\n");
    writeUnder(assetsRoot, relPath, "new\n");

    const fakeStdout = "--- a\n+++ b\n-old\n+new";
    const calls: string[][] = [];
    const result = await defaultRenderUnifiedDiffForEntry(relPath, "modified", {
      target,
      assetsRoot,
      which: () => "/usr/bin/diff",
      execCapture: async (_cmd: string, args: string[] = []) => {
        calls.push(args);
        return { stdout: fakeStdout, stderr: "", exitCode: 1 };
      },
    });
    assert.equal(result, fakeStdout);
    assert.deepEqual(calls[0], ["-u", join(target, relPath), join(assetsRoot, relPath)]);
  });

  it("added: returns new file content even without the diff CLI", async () => {
    const target = mkdtempSync(join(tmpdir(), "pisquad-diffentry-tgt2-"));
    const assetsRoot = mkdtempSync(join(tmpdir(), "pisquad-diffentry-ast2-"));
    const relPath = "docs/brand-new.md";
    const newContent = "completely fresh file content\n";
    writeUnder(assetsRoot, relPath, newContent);

    const result = await defaultRenderUnifiedDiffForEntry(relPath, "added", {
      target,
      assetsRoot,
      which: () => null,
      // execCapture must NOT be invoked when kind !== "modified".
      execCapture: async () => {
        throw new Error("execCapture must not be called for added entries");
      },
    });
    assert.equal(result, newContent, "added entries return the new file content");
  });

  it("added: missing assets file → logs warn, returns empty string", async () => {
    const target = mkdtempSync(join(tmpdir(), "pisquad-diffentry-tgt3-"));
    const assetsRoot = mkdtempSync(join(tmpdir(), "pisquad-diffentry-ast3-"));
    // Don't write the assets file.
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const result = await defaultRenderUnifiedDiffForEntry(
        "docs/missing.md",
        "added",
        {
          target,
          assetsRoot,
          which: () => null,
          execCapture: async () => {
            throw new Error("must not run");
          },
        },
      );
      assert.equal(result, "", "missing file → empty preview");
      assert.equal(
        warnings.some((w) => w.includes("skipping preview")),
        true,
        "warn logged so the user knows the diff was skipped",
      );
    } finally {
      console.warn = originalWarn;
    }
  });

  it("removed: shows current content when file still exists on disk", async () => {
    const target = mkdtempSync(join(tmpdir(), "pisquad-diffentry-tgt4-"));
    const assetsRoot = mkdtempSync(join(tmpdir(), "pisquad-diffentry-ast4-"));
    const relPath = "docs/legacy.md";
    const oldContent = "stale user content\n";
    writeUnder(target, relPath, oldContent);

    const result = await defaultRenderUnifiedDiffForEntry(relPath, "removed", {
      target,
      assetsRoot,
      which: () => null,
      execCapture: async () => {
        throw new Error("must not run for removed entries");
      },
    });
    assert.equal(result, oldContent, "removed entries return the current content");
  });

  it("removed: missing target file → logs informational note, returns empty string", async () => {
    const target = mkdtempSync(join(tmpdir(), "pisquad-diffentry-tgt5-"));
    const assetsRoot = mkdtempSync(join(tmpdir(), "pisquad-diffentry-ast5-"));
    const infos: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      infos.push(args.map(String).join(" "));
    };
    try {
      const result = await defaultRenderUnifiedDiffForEntry(
        "docs/ghost.md",
        "removed",
        {
          target,
          assetsRoot,
          which: () => null,
          execCapture: async () => {
            throw new Error("must not run for removed entries");
          },
        },
      );
      assert.equal(result, "", "missing file → empty preview");
      assert.equal(
        infos.some((line) => line.includes("no longer exists on disk")),
        true,
        "user sees a clear note when the file is already gone",
      );
    } finally {
      console.log = originalLog;
    }
  });
});

/**
 * The "effective content" hook: when the caller supplies content that
 * differs from the shipped asset file (an agent template with the user's
 * locally configured model preserved), the preview must diff against THAT
 * content — and the temp file used for it must be cleaned up and never show
 * up in the diff header.
 */
describe("defaultRenderUnifiedDiffForEntry with an effective-content override", () => {
  function writeUnder(root: string, relPath: string, content: string): void {
    const abs = join(root, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf-8");
  }

  it("diffs against the effective content and hides + cleans up the temp file", async () => {
    const target = mkdtempSync(join(tmpdir(), "pisquad-diffoverride-tgt-"));
    const assetsRoot = mkdtempSync(join(tmpdir(), "pisquad-diffoverride-ast-"));
    const relPath = ".pi/agents/worker.md";
    writeUnder(target, relPath, "old body\n");
    writeUnder(assetsRoot, relPath, "new body\n");

    const effective = "new body with the user's model\n";
    const calls: string[][] = [];
    // Captured while `diff` would be running: the temp file must exist and
    // carry the effective content.
    let tempPath = "";
    let tempContent = "";
    const result = await defaultRenderUnifiedDiffForEntry(relPath, "modified", {
      target,
      assetsRoot,
      which: () => "/usr/bin/diff",
      execCapture: async (_cmd, args) => {
        // The production call is `diff -u <from> <to>` → args[0] is the
        // flag, args[1] the current file, args[2] the incoming side.
        const diffArgs = args ?? [];
        calls.push(diffArgs);
        const fromPath = diffArgs[1] ?? "";
        const toPath = diffArgs[2] ?? "";
        tempPath = toPath;
        tempContent = existsSync(toPath) ? readFileSync(toPath, "utf-8") : "";
        // Mimic `diff -u`: the header mentions both paths.
        return {
          stdout: `--- ${fromPath}\n+++ ${toPath}\n-old body\n+new body with the user's model`,
          stderr: "",
          exitCode: 1,
        };
      },
      newContent: () => effective,
    });

    // The call really is `diff -u <current file> <incoming side>`.
    assert.deepEqual(calls[0]?.slice(0, 1), ["-u"], "diff must be called with -u");
    assert.equal(
      calls[0]?.[1],
      join(target, relPath),
      "the current file is the left side of the diff",
    );

    // The "new" side is the effective content, materialised in a temp file
    // outside the install target.
    assert.notEqual(
      tempPath,
      join(assetsRoot, relPath),
      "the shipped asset file must not be diffed",
    );
    assert.equal(
      tempPath.startsWith(target),
      false,
      "the temp file must not be created inside the install target",
    );
    assert.equal(
      tempContent,
      effective,
      "the temp file must exist while diff runs and carry the effective content",
    );

    // The temp path never shows up in the rendered diff — the header shows
    // the asset path instead.
    assert.equal(result.includes(tempPath), false, "the temp path must not leak into the preview");
    assert.equal(
      result.includes(join(assetsRoot, relPath)),
      true,
      "the preview header must show the asset path",
    );

    // The temp directory is removed again.
    assert.equal(existsSync(dirname(tempPath)), false, "the temp file must be cleaned up");
  });

  it("falls back to the effective content when the diff CLI is missing", async () => {
    const target = mkdtempSync(join(tmpdir(), "pisquad-diffoverride-tgt2-"));
    const assetsRoot = mkdtempSync(join(tmpdir(), "pisquad-diffoverride-ast2-"));
    const relPath = ".pi/agents/worker.md";
    writeUnder(target, relPath, "old body\n");
    writeUnder(assetsRoot, relPath, "new body\n");

    const effective = "new body with the user's model\n";
    const result = await defaultRenderUnifiedDiffForEntry(relPath, "modified", {
      target,
      assetsRoot,
      which: () => null,
      execCapture: async () => {
        throw new Error("execCapture must not be called when diff is missing");
      },
      newContent: () => effective,
    });
    assert.equal(result, effective, "the fallback shows the effective content");
  });
});
