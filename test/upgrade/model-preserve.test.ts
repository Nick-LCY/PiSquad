import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computePreservedContent, AGENT_TEMPLATE_DIR } from "../../src/upgrade/model-preserve.js";
import { diffTree } from "../../src/lib/diff.js";

/**
 * Unit tests for the "preserve the user's agent model" overlay.
 *
 * The overlay is the single source of truth for "what the package would
 * write" for agent templates: the shipped template with the user's local
 * `model:` value kept. Every consumer (diff hashing, diff preview, editor
 * buffer, final write) reads from it, so the user always sees and gets the
 * same content.
 */

const TEMPLATE = [
  "---",
  "name: worker",
  "description: General-purpose subagent",
  "model: pkg/default-model",
  "---",
  "",
  "You are a worker agent.",
  "",
].join("\n");

function makeTree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "pisquad-model-preserve-"));
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf-8");
  }
  return root;
}

/** Extract the `model:` frontmatter value of an agent template. */
function readModelField(content: string): string | undefined {
  const match = /^model:[ \t]*(.*)$/m.exec(content);
  return match ? match[1].trim() : undefined;
}

describe("computePreservedContent", () => {
  it("keeps the local model inside the shipped template", () => {
    const assetsRoot = makeTree({ [`${AGENT_TEMPLATE_DIR}/worker.md`]: TEMPLATE });
    const target = makeTree({
      [`${AGENT_TEMPLATE_DIR}/worker.md`]: TEMPLATE.replace(
        "model: pkg/default-model",
        "model: user/my-model",
      ),
    });
    try {
      const preserved = computePreservedContent({ target, assetsRoot });
      const effective = preserved.get(`${AGENT_TEMPLATE_DIR}/worker.md`);
      assert.ok(effective !== undefined, "the agent template must be part of the overlay");
      assert.equal(
        readModelField(effective),
        "user/my-model",
        "the effective content must carry the user's model",
      );
      assert.match(effective, /You are a worker agent\./, "the template body must survive");
    } finally {
      rmSync(assetsRoot, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("is empty when the local file is identical to the shipped template", () => {
    const assetsRoot = makeTree({ [`${AGENT_TEMPLATE_DIR}/worker.md`]: TEMPLATE });
    const target = makeTree({ [`${AGENT_TEMPLATE_DIR}/worker.md`]: TEMPLATE });
    try {
      const preserved = computePreservedContent({ target, assetsRoot });
      assert.equal(preserved.size, 0, "an identical file needs no overlay entry");
    } finally {
      rmSync(assetsRoot, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("is empty when the target has no agent file yet (new install uses the default)", () => {
    const assetsRoot = makeTree({ [`${AGENT_TEMPLATE_DIR}/worker.md`]: TEMPLATE });
    const target = makeTree({});
    try {
      const preserved = computePreservedContent({ target, assetsRoot });
      assert.equal(preserved.size, 0, "a missing local file has no model to preserve");
    } finally {
      rmSync(assetsRoot, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("ignores files that are not agent templates", () => {
    const assetsRoot = makeTree({
      [`${AGENT_TEMPLATE_DIR}/worker.md`]: TEMPLATE,
      [`${AGENT_TEMPLATE_DIR}/notes.txt`]: "model: pkg/default-model\n",
    });
    const target = makeTree({
      [`${AGENT_TEMPLATE_DIR}/worker.md`]: TEMPLATE.replace(
        "model: pkg/default-model",
        "model: user/my-model",
      ),
      [`${AGENT_TEMPLATE_DIR}/notes.txt`]: "model: user/my-model\n",
    });
    try {
      const preserved = computePreservedContent({ target, assetsRoot });
      assert.deepEqual(
        Array.from(preserved.keys()),
        [`${AGENT_TEMPLATE_DIR}/worker.md`],
        "only markdown agent templates are considered",
      );
    } finally {
      rmSync(assetsRoot, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("does not follow symlinks", () => {
    const assetsRoot = makeTree({ [`${AGENT_TEMPLATE_DIR}/worker.md`]: TEMPLATE });
    const target = mkdtempSync(join(tmpdir(), "pisquad-model-preserve-link-"));
    try {
      const outside = join(target, "outside.md");
      writeFileSync(
        outside,
        TEMPLATE.replace("model: pkg/default-model", "model: user/my-model"),
        "utf-8",
      );
      mkdirSync(join(target, AGENT_TEMPLATE_DIR), { recursive: true });
      symlinkSync(outside, join(target, AGENT_TEMPLATE_DIR, "worker.md"));
      const preserved = computePreservedContent({ target, assetsRoot });
      assert.equal(
        preserved.size,
        0,
        "a symlinked agent file must not be treated as a regular local file",
      );
    } finally {
      rmSync(assetsRoot, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });
});

describe("diffTree with a preserved-content overlay", () => {
  const includes = [
    { pkgSubPath: ".pi/agents", targetSubPath: ".pi/agents", interactive: true },
  ];

  it("reports a pure model difference as unchanged", async () => {
    const assetsRoot = makeTree({ [`${AGENT_TEMPLATE_DIR}/worker.md`]: TEMPLATE });
    const target = makeTree({
      [`${AGENT_TEMPLATE_DIR}/worker.md`]: TEMPLATE.replace(
        "model: pkg/default-model",
        "model: user/my-model",
      ),
    });
    try {
      const preserved = computePreservedContent({ target, assetsRoot });
      const plan = await diffTree(target, includes, {
        assetsRoot,
        resolveContent: (rel) => preserved.get(rel),
      });
      assert.deepEqual(plan.modified, [], "a model-only difference is not a modification");
      assert.deepEqual(plan.added, [], "nothing is added");
      assert.deepEqual(plan.removed, [], "nothing is removed");
      assert.deepEqual(
        plan.unchanged.map((u) => u.relPath),
        [`.pi/agents/worker.md`],
        "the agent template counts as unchanged",
      );
    } finally {
      rmSync(assetsRoot, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("still reports a body change as modified, hashed against the preserved content", async () => {
    const assetsRoot = makeTree({ [`${AGENT_TEMPLATE_DIR}/worker.md`]: TEMPLATE });
    const target = makeTree({
      [`${AGENT_TEMPLATE_DIR}/worker.md`]: TEMPLATE.replace(
        "model: pkg/default-model",
        "model: user/my-model",
      ).replace("You are a worker agent.", "You are an OLD worker agent."),
    });
    try {
      const preserved = computePreservedContent({ target, assetsRoot });
      const plan = await diffTree(target, includes, {
        assetsRoot,
        resolveContent: (rel) => preserved.get(rel),
      });
      assert.equal(plan.modified.length, 1, "a body change is a modification");
      assert.equal(plan.modified[0]!.relPath, ".pi/agents/worker.md");
      assert.equal(plan.unchanged.length, 0);

      // The "to" hash must be the hash of the *effective* content (shipped
      // template + local model) — that is what an adopt would write.
      const effective = preserved.get(".pi/agents/worker.md")!;
      const { createHash } = await import("node:crypto");
      const expected = createHash("sha256").update(effective, "utf-8").digest("hex");
      assert.equal(plan.modified[0]!.toHash, expected);
    } finally {
      rmSync(assetsRoot, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("without an overlay a model difference is a plain modification", async () => {
    const assetsRoot = makeTree({ [`${AGENT_TEMPLATE_DIR}/worker.md`]: TEMPLATE });
    const target = makeTree({
      [`${AGENT_TEMPLATE_DIR}/worker.md`]: TEMPLATE.replace(
        "model: pkg/default-model",
        "model: user/my-model",
      ),
    });
    try {
      const plan = await diffTree(target, includes, { assetsRoot });
      assert.equal(plan.modified.length, 1, "without the overlay the file differs");
    } finally {
      rmSync(assetsRoot, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });
});
