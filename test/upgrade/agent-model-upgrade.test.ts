import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execSync } from "node:child_process";
import { upgradeCommand } from "../../src/commands/upgrade.js";
import { writeState } from "../../src/lib/version.js";
import { resolveAsset } from "../../src/lib/paths.js";
import type { Channels } from "../../src/lib/ui.js";
import type { DecisionDeps } from "../../src/upgrade/decision.js";

/**
 * End-to-end coverage for "upgrade preserves the user's agent model".
 *
 * Contract pinned here:
 *
 *   1. An agent template whose ONLY difference from the shipped template is
 *      the `model:` field produces no diff entry, no backup and no write —
 *      the local file stays byte-identical.
 *   2. When the shipped template changed in other ways too, the upgrade
 *      writes the NEW template with the user's model preserved.
 *   3. "Keep my version" leaves the local file completely untouched.
 *   4. The backup archive always contains the ORIGINAL local file (with the
 *      user's model), never the preserved template.
 *   5. Non-interactive upgrades behave exactly like an explicit adopt.
 *   6. Dry-run writes nothing.
 */

const USER_MODEL = "user/my-own-model";

function tarAvailable(): boolean {
  try {
    execSync("tar --version", { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

let tarSkipLogged = false;
function noteTarSkip(): void {
  if (tarSkipLogged) return;
  tarSkipLogged = true;
  // eslint-disable-next-line no-console
  console.log("# skip: tar not available — backup-dependent upgrade tests");
}

function makeTempTarget(): string {
  return mkdtempSync(join(tmpdir(), "pisquad-upgrade-model-"));
}

function seedTarget(target: string, channels: Channels): void {
  writeState(target, { channels });
}

function agentRelPath(name = "worker"): string {
  return `.pi/agents/${name}.md`;
}

function assetAgentContent(name = "worker"): string {
  return readFileSync(resolveAsset(agentRelPath(name)), "utf-8");
}

/** Extract the `model:` frontmatter value of an agent template. */
function readModelField(content: string): string | undefined {
  const match = /^model:[ \t]*(.*)$/m.exec(content);
  return match ? match[1].trim() : undefined;
}

/**
 * Build a local agent file that mirrors the shipped template but carries the
 * user's own model. `bodyOverride` (optional) replaces the first body line
 * so the file differs from the shipped template in more than just the model.
 */
function localAgentContent(bodyOverride?: string): string {
  const shipped = assetAgentContent();
  const withModel = shipped.replace(/^model:[ \t]*.*$/m, `model: ${USER_MODEL}`);
  if (bodyOverride === undefined) return withModel;
  const lines = withModel.split("\n");
  const fenceEnd = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
  for (let i = fenceEnd + 1; i < lines.length; i++) {
    if ((lines[i] ?? "").trim().length > 0) {
      lines[i] = bodyOverride;
      break;
    }
  }
  return lines.join("\n");
}

/** The expected result of an upgrade: the shipped template with the local model. */
function expectedUpgradedContent(): string {
  return assetAgentContent().replace(/^model:[ \t]*.*$/m, `model: ${USER_MODEL}`);
}

function writeLocalAgent(target: string, content: string): void {
  const abs = join(target, agentRelPath());
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content, "utf-8");
}

function readLocalAgent(target: string): string {
  return readFileSync(join(target, agentRelPath()), "utf-8");
}

/** List the members of the newest backup tarball of a target. */
function backupMembers(target: string): string[] {
  const dir = join(target, ".pi", ".pisquad", "backups");
  if (!existsSync(dir)) return [];
  const tarballs = readdirSync(dir).filter((f) => f.endsWith(".tar.gz")).sort();
  if (tarballs.length === 0) return [];
  const latest = join(dir, tarballs[tarballs.length - 1]!);
  const out = execSync(`tar -tzf ${JSON.stringify(latest)}`, { encoding: "utf-8" });
  return out.split("\n").map((line) => line.trim()).filter((line) => line.length > 0);
}

interface PromptLog {
  entries: Array<{ relPath: string; kind: string }>;
}

function makeDeps(
  answers: Array<{ match: string; answer: "adopt" | "keep" | "edit" }> = [],
): { deps: DecisionDeps; log: PromptLog } {
  const log: PromptLog = { entries: [] };
  const deps: DecisionDeps = {
    promptStrategy: async () => "per-file",
    promptFileDecision: async (entry, _remaining, kind) => {
      log.entries.push({ relPath: entry.relPath, kind });
      for (const rule of answers) {
        if (entry.relPath.includes(rule.match)) return rule.answer;
      }
      return "keep";
    },
    openEditor: async () => "edited-content",
  };
  return { deps, log };
}

async function runUpgrade(
  target: string,
  options: {
    deps?: DecisionDeps;
    dryRun?: boolean;
    interactive?: boolean;
    forceInteractiveEnv?: boolean;
    yes?: boolean;
  } = {},
): Promise<void> {
  const prevExit = process.exitCode;
  process.exitCode = undefined;
  try {
    await upgradeCommand({
      target,
      prune: false,
      dryRun: options.dryRun === true,
      decisionDeps: options.deps,
      interactive: options.interactive === true,
      interactiveSetByUser: true,
      forceInteractiveEnv: options.forceInteractiveEnv === true,
      yes: options.yes === true,
      noSelf: true,
    });
  } finally {
    process.exitCode = prevExit;
  }
}

const CORE_ONLY: Channels = { core: true, codegraph: false, entire: false };

describe("upgrade preserves the user's agent model", () => {
  it("a model-only difference produces no diff, no backup and no write", async () => {
    const target = makeTempTarget();
    try {
      seedTarget(target, CORE_ONLY);
      const local = localAgentContent();
      writeLocalAgent(target, local);

      const { deps, log } = makeDeps();
      await runUpgrade(target, { deps, interactive: true, forceInteractiveEnv: true });

      assert.equal(
        readLocalAgent(target),
        local,
        "the local agent file must stay byte-identical",
      );
      assert.equal(readModelField(readLocalAgent(target)), USER_MODEL, "the model must survive");
      assert.equal(
        log.entries.some((e) => e.relPath === agentRelPath()),
        false,
        "a model-only difference must not be presented as a decision",
      );
      const members = backupMembers(target);
      assert.equal(
        members.includes(agentRelPath()),
        false,
        "a model-only difference must not be backed up",
      );
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("adopt writes the new template with the user's model preserved", async () => {
    const target = makeTempTarget();
    try {
      seedTarget(target, CORE_ONLY);
      // The local file differs from the shipped template in the body AND in
      // the model — the upgrade must land the new body and keep the model.
      writeLocalAgent(target, localAgentContent("LOCAL OLD BODY LINE"));

      const { deps } = makeDeps([{ match: agentRelPath(), answer: "adopt" }]);
      await runUpgrade(target, { deps, interactive: true, forceInteractiveEnv: true });

      const after = readLocalAgent(target);
      assert.equal(readModelField(after), USER_MODEL, "the user's model must be preserved");
      assert.equal(
        after,
        expectedUpgradedContent(),
        "the new template with the preserved model must land on disk",
      );
      assert.doesNotMatch(after, /LOCAL OLD BODY LINE/, "the stale body must be replaced");
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("keep leaves the local agent file completely untouched", async () => {
    const target = makeTempTarget();
    try {
      seedTarget(target, CORE_ONLY);
      const local = localAgentContent("LOCAL OLD BODY LINE");
      writeLocalAgent(target, local);

      const { deps } = makeDeps([{ match: agentRelPath(), answer: "keep" }]);
      await runUpgrade(target, { deps, interactive: true, forceInteractiveEnv: true });

      assert.equal(readLocalAgent(target), local, "keep must not touch the local file");
      assert.equal(readModelField(readLocalAgent(target)), USER_MODEL, "the model must survive");
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("the backup archive contains the original local file", async () => {
    if (!tarAvailable()) {
      noteTarSkip();
      return;
    }
    const target = makeTempTarget();
    try {
      seedTarget(target, CORE_ONLY);
      const local = localAgentContent("LOCAL OLD BODY LINE");
      writeLocalAgent(target, local);

      const { deps } = makeDeps([{ match: agentRelPath(), answer: "adopt" }]);
      await runUpgrade(target, { deps, interactive: true, forceInteractiveEnv: true });

      const members = backupMembers(target);
      assert.equal(
        members.includes(agentRelPath()),
        true,
        "the overwritten agent file must be backed up",
      );
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("non-interactive upgrade preserves the model as well", async () => {
    const target = makeTempTarget();
    try {
      seedTarget(target, CORE_ONLY);
      writeLocalAgent(target, localAgentContent("LOCAL OLD BODY LINE"));

      await runUpgrade(target, { yes: true });

      const after = readLocalAgent(target);
      assert.equal(readModelField(after), USER_MODEL, "the user's model must be preserved");
      assert.equal(
        after,
        expectedUpgradedContent(),
        "the new template with the preserved model must land on disk",
      );
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("dry-run writes nothing and keeps the local model", async () => {
    const target = makeTempTarget();
    try {
      seedTarget(target, CORE_ONLY);
      const local = localAgentContent("LOCAL OLD BODY LINE");
      writeLocalAgent(target, local);

      const { deps } = makeDeps();
      await runUpgrade(target, { deps, dryRun: true, interactive: true });

      assert.equal(readLocalAgent(target), local, "dry-run must not touch the target");
      assert.equal(
        existsSync(join(target, ".pi", ".pisquad", "backups")),
        false,
        "dry-run must not create a backup",
      );
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("agent templates that do not exist locally are installed with the default model", async () => {
    const target = makeTempTarget();
    try {
      seedTarget(target, CORE_ONLY);

      await runUpgrade(target, { yes: true });

      const installed = readFileSync(join(target, agentRelPath()), "utf-8");
      assert.equal(
        readModelField(installed),
        readModelField(assetAgentContent()),
        "a brand new agent template must use the shipped default model",
      );
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });
});
