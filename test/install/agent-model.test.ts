import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { DEFAULT_AGENT_MODEL } from "../../src/lib/agent-model.js";
import { installCommand, normalizeModel } from "../../src/commands/install.js";
import { decideChannelsDetailed } from "../../src/lib/ui.js";
import { resolveAsset } from "../../src/lib/paths.js";

/**
 * L4 · Installer model selection (`--model`)
 * ------------------------------------------
 *
 * The installer lets the user pick the model that ends up in the agent
 * templates it ships (`assets/.pi/agents/*.md` → `<target>/.pi/agents/*.md`).
 *
 * Contract pinned here:
 *   1. `pisquad install --model <m>` writes `<m>` into EVERY agent template
 *      the package ships, leaving the rest of each template untouched.
 *   2. Without `--model` the templates keep the default model
 *      (`group/SubagentModel`).
 *   3. The default entry point (`pisquad --model <m>`, no subcommand) behaves
 *      like `pisquad install --model <m>`.
 *   4. A user's OWN agent files (present in the target before the install)
 *      are never rewritten — the installer only touches the templates it
 *      ships.
 *   5. Non-interactive installs stay non-interactive: no new blocking
 *      question, and `--dry-run` writes nothing at all.
 *   6. `--model` belongs to the installer ONLY: every other command
 *      (`upgrade`, `version`, `help`) rejects it, in both argument orders.
 *   7. Cancelling the interactive model question aborts the install instead
 *      of continuing with a model the user never picked.
 *
 * Why exercise the built binary: the flag travels through four layers
 * (argv parsing → main.ts dispatch → installCommand → installChannels →
 * installCore). A regression in any of them (e.g. the option being dropped
 * in main.ts, or the model never reaching the copy step) must be visible
 * here — the same rationale as `test/install/core-extension-manifest.test.ts`.
 */

/**
 * The agent templates the running package ships.
 *
 * The assets are resolved the same way the CLI resolves them
 * (`resolveAsset` → package root → `assets/`), so the test compares against
 * the very files the built binary (`dist/bin.js`, which resolves the package
 * root from `dist/`) installs — no cwd assumption, no hard-coded template
 * list.
 */
function shippedTemplateNames(): string[] {
  return readdirSync(resolveAsset(".pi/agents"))
    .filter((entry) => entry.endsWith(".md"))
    .sort();
}

function shippedTemplatePath(name: string): string {
  return join(resolveAsset(".pi/agents"), name);
}

/**
 * Replace the frontmatter's `model:` value with a placeholder.
 *
 * Everything else — key order, quoting, comments, the whole body — is kept
 * byte-for-byte, so two templates can be compared exactly apart from the
 * model they carry.
 */
function withNormalizedModel(content: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(content);
  if (!match) return content;
  const frontmatter = match[1].replace(/^model:[ \t]*.*$/m, "model: <model>");
  return content.replace(match[1], frontmatter);
}

function resolveDistBin(): string {
  const binPath = resolve(process.cwd(), "dist", "bin.js");
  if (!existsSync(binPath)) {
    throw new Error(
      `dist/bin.js not found at ${binPath}. Run \`pnpm build\` first; L4 requires a fresh build.`,
    );
  }
  return binPath;
}

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], cwd?: string): RunResult {
  const bin = resolveDistBin();
  const result = spawnSync(process.execPath, [bin, ...args], {
    encoding: "utf-8",
    timeout: 60_000,
    cwd,
    env: { ...process.env, NO_COLOR: "1" },
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

/** Extract the `model:` frontmatter value of an agent template. */
function readModelField(content: string): string | undefined {
  const match = /^model:[ \t]*(.*)$/m.exec(content);
  if (!match) return undefined;
  let value = match[1].trim();
  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    value = value.slice(1, -1);
  }
  return value;
}

/** Path of an installed agent template (`name` is a file name, e.g. "worker.md"). */
function agentPath(target: string, name: string): string {
  return join(target, ".pi", "agents", name);
}

describe("L4 · install writes the selected model into the shipped agent templates", () => {
  it("install --model <m> rewrites the model of every shipped template", () => {
    const target = mkdtempSync(join(tmpdir(), "pisquad-model-explicit-"));
    try {
      const proc = runCli(["install", "--yes", "--model", "acme/custom-model", target]);
      assert.equal(
        proc.status,
        0,
        `install --model must exit 0\nstdout: ${proc.stdout}\nstderr: ${proc.stderr}`,
      );

      const shipped = shippedTemplateNames();
      assert.ok(shipped.length > 0, "the package must ship agent templates");

      for (const name of shipped) {
        const path = agentPath(target, name);
        assert.equal(existsSync(path), true, `${name} must be installed`);
        const installed = readFileSync(path, "utf-8");
        assert.equal(
          readModelField(installed),
          "acme/custom-model",
          `${name} must carry the explicitly requested model`,
        );
        // The rewrite must only touch the `model:` field: apart from it, the
        // installed template is byte-identical to the shipped one. Comparing
        // against the shipped asset (instead of a hard-coded sentence) keeps
        // the test valid when the template wording changes.
        assert.equal(
          withNormalizedModel(installed),
          withNormalizedModel(readFileSync(shippedTemplatePath(name), "utf-8")),
          `${name} must be identical to the shipped template apart from the model line`,
        );
      }

      // The installed set must be exactly the shipped set — nothing added,
      // nothing missing.
      assert.deepEqual(
        readdirSync(join(target, ".pi", "agents"))
          .filter((entry) => entry.endsWith(".md"))
          .sort(),
        shipped,
        "the installed agent templates must match the shipped ones exactly",
      );
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("install without --model keeps the default model", () => {
    const target = mkdtempSync(join(tmpdir(), "pisquad-model-default-"));
    try {
      const proc = runCli(["install", "--yes", target]);
      assert.equal(proc.status, 0, `install --yes must exit 0\nstderr: ${proc.stderr}`);

      for (const name of shippedTemplateNames()) {
        const installed = readFileSync(agentPath(target, name), "utf-8");
        assert.equal(
          readModelField(installed),
          DEFAULT_AGENT_MODEL,
          `${name} must fall back to the default model`,
        );
        // Without an explicit model the installed template must be
        // byte-identical to the shipped one (the default model is the model
        // the templates already carry).
        assert.equal(
          installed,
          readFileSync(shippedTemplatePath(name), "utf-8"),
          `${name} must be identical to the shipped template`,
        );
      }
      assert.equal(
        DEFAULT_AGENT_MODEL,
        "group/SubagentModel",
        "the shipped default model must be group/SubagentModel",
      );
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("the default entry point (no subcommand) honours --model", () => {
    const target = mkdtempSync(join(tmpdir(), "pisquad-model-default-entry-"));
    try {
      // No subcommand → the default command installs into the cwd.
      const proc = runCli(["--model", "acme/default-entry"], target);
      assert.equal(
        proc.status,
        0,
        `default entry must exit 0\nstdout: ${proc.stdout}\nstderr: ${proc.stderr}`,
      );
      const content = readFileSync(agentPath(target, "worker.md"), "utf-8");
      assert.equal(
        readModelField(content),
        "acme/default-entry",
        "the default install entry must honour --model",
      );
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("keeps the user's own extra agents untouched", () => {
    const target = mkdtempSync(join(tmpdir(), "pisquad-model-extra-"));
    const customDir = join(target, ".pi", "agents");
    const customContent = [
      "---",
      "name: my-agent",
      "description: hand written by the user",
      "model: user/own-model",
      "---",
      "",
      "My own agent.",
      "",
    ].join("\n");
    try {
      mkdirSync(customDir, { recursive: true });
      writeFileSync(join(customDir, "my-agent.md"), customContent, "utf-8");

      const proc = runCli(["install", "--yes", "--model", "acme/custom-model", target]);
      assert.equal(proc.status, 0, `install --yes must exit 0\nstderr: ${proc.stderr}`);

      assert.equal(
        readFileSync(join(customDir, "my-agent.md"), "utf-8"),
        customContent,
        "a user-owned agent must never be rewritten by the installer",
      );
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("--dry-run writes nothing", () => {
    const target = mkdtempSync(join(tmpdir(), "pisquad-model-dry-run-"));
    try {
      const proc = runCli(["install", "--yes", "--dry-run", "--model", "acme/custom-model", target]);
      assert.equal(proc.status, 0, `install --dry-run must exit 0\nstderr: ${proc.stderr}`);
      assert.equal(
        existsSync(join(target, ".pi", "agents")),
        false,
        "--dry-run must not write the agent templates",
      );
      assert.equal(
        existsSync(join(target, ".pi", ".pisquad", "state.json")),
        false,
        "--dry-run must not write the state file",
      );
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("keeps YAML-special characters in the model value", () => {
    const target = mkdtempSync(join(tmpdir(), "pisquad-model-special-"));
    const model = "acme/weird: model #1";
    try {
      const proc = runCli(["install", "--yes", "--model", model, target]);
      assert.equal(proc.status, 0, `install --model must exit 0\nstderr: ${proc.stderr}`);
      const content = readFileSync(agentPath(target, "worker.md"), "utf-8");
      assert.equal(
        readModelField(content),
        model,
        "a model containing YAML-special characters must round-trip unchanged",
      );
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("does not add a blocking question to non-interactive installs", () => {
    const target = mkdtempSync(join(tmpdir(), "pisquad-model-noninteractive-"));
    try {
      const proc = runCli(["install", "--yes", target]);
      assert.equal(proc.status, 0, `install --yes must exit 0\nstderr: ${proc.stderr}`);
      assert.doesNotMatch(
        proc.stdout + proc.stderr,
        /Model for the installed agent templates/,
        "a non-interactive install must not ask the model question",
      );
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });
});

describe("L4 · `--model` belongs to the installer only", () => {
  it("rejects --model for `upgrade` (option after the command)", () => {
    const target = mkdtempSync(join(tmpdir(), "pisquad-model-upgrade-after-"));
    try {
      const proc = runCli(["upgrade", "--model", "acme/model", target]);
      assert.notEqual(proc.status, 0, "upgrade must not accept --model");
      assert.match(
        proc.stderr,
        /unknown option '--model'/,
        `upgrade must reject --model\nstdout: ${proc.stdout}\nstderr: ${proc.stderr}`,
      );
      // The rejection must come from the option parsing, NOT from a later
      // "there is nothing to upgrade" check.
      assert.doesNotMatch(
        proc.stdout + proc.stderr,
        /already installed|not installed|state file/i,
        "the failure must be the unknown option, not the install state",
      );
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("rejects --model for `upgrade` (option before the command)", () => {
    const target = mkdtempSync(join(tmpdir(), "pisquad-model-upgrade-before-"));
    try {
      const proc = runCli(["--model", "acme/model", "upgrade", target]);
      assert.notEqual(proc.status, 0, "upgrade must not accept --model");
      assert.match(
        proc.stderr,
        /unknown option '--model'/,
        `upgrade must reject --model\nstdout: ${proc.stdout}\nstderr: ${proc.stderr}`,
      );
      assert.doesNotMatch(
        proc.stdout + proc.stderr,
        /already installed|not installed|state file/i,
        "the failure must be the unknown option, not the install state",
      );
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("rejects --model for `version` and `help`", () => {
    for (const args of [
      ["version", "--model", "acme/model"],
      ["help", "--model", "acme/model"],
    ]) {
      const proc = runCli(args);
      assert.notEqual(proc.status, 0, `${args[0]} must not accept --model`);
      assert.match(
        proc.stderr,
        /unknown option '--model'/,
        `${args[0]} must reject --model\nstdout: ${proc.stdout}\nstderr: ${proc.stderr}`,
      );
    }
  });

  it("keeps the program help and --version working", () => {
    const help = runCli(["--help"]);
    assert.equal(help.status, 0, "--help must keep working");
    assert.match(help.stdout, /Usage: pisquad/, "--help must show the program help");

    const version = runCli(["--version"]);
    assert.equal(version.status, 0, "--version must keep working");
    assert.match(version.stdout, /\d+\.\d+\.\d+/, "--version must print the version");
  });
});

describe("L4 · the default install entry has no target directory", () => {
  it("rejects `pisquad --model <m> <path>` instead of installing somewhere else", () => {
    const cwd = mkdtempSync(join(tmpdir(), "pisquad-default-entry-cwd-"));
    const target = join(tmpdir(), "pisquad-default-entry-target-");
    try {
      const proc = runCli(["--model", "acme/model", target], cwd);
      assert.notEqual(proc.status, 0, "the default entry must not accept a target path");
      assert.match(
        proc.stderr,
        /unknown command/,
        `the default entry must reject the path\nstdout: ${proc.stdout}\nstderr: ${proc.stderr}`,
      );
      // Nothing may be installed — neither into the current directory
      // (the "silent cwd install") nor into the named path.
      assert.equal(
        existsSync(join(cwd, ".pi")),
        false,
        "the default entry must not install into the current directory",
      );
      assert.equal(
        existsSync(join(cwd, "docs")),
        false,
        "the default entry must not write into the current directory",
      );
      assert.equal(
        existsSync(target),
        false,
        "the default entry must not create the named directory",
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("rejects an unknown command instead of installing it", () => {
    const cwd = mkdtempSync(join(tmpdir(), "pisquad-default-entry-unknown-"));
    try {
      const proc = runCli(["foo"], cwd);
      assert.notEqual(proc.status, 0, "an unknown command must not install anything");
      assert.match(
        proc.stderr,
        /unknown command 'foo'/,
        `an unknown command must be rejected\nstdout: ${proc.stdout}\nstderr: ${proc.stderr}`,
      );
      assert.equal(
        existsSync(join(cwd, ".pi")),
        false,
        "an unknown command must not install into the current directory",
      );
      assert.equal(
        existsSync(join(cwd, "foo")),
        false,
        "an unknown command must not create a directory named after it",
      );

      // A later word that happens to be a subcommand name must not turn the
      // argv into a subcommand invocation: Commander cannot dispatch the
      // first word, so it would fall back to the default entry and install
      // into the cwd the user never named.
      for (const args of [["foo", "upgrade"], [join(cwd, "sub"), "upgrade"]]) {
        const mixed = runCli(args, cwd);
        assert.notEqual(mixed.status, 0, `pisquad ${args.join(" ")} must be rejected`);
        assert.match(
          mixed.stderr,
          /unknown command/,
          `pisquad ${args.join(" ")} must be rejected\nstdout: ${mixed.stdout}\nstderr: ${mixed.stderr}`,
        );
        assert.equal(
          existsSync(join(cwd, ".pi")),
          false,
          `pisquad ${args.join(" ")} must not install into the current directory`,
        );
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("rejects an isolated path other than '.'", () => {
    const cwd = mkdtempSync(join(tmpdir(), "pisquad-default-entry-path-"));
    const target = join(tmpdir(), "pisquad-default-entry-path-target-");
    try {
      for (const args of [[target], [".."], ["./sub"]]) {
        const proc = runCli(args, cwd);
        assert.notEqual(proc.status, 0, `\`pisquad ${args[0]}\` must be rejected`);
        assert.match(
          proc.stderr,
          /unknown command/,
          `\`pisquad ${args[0]}\` must be rejected\nstdout: ${proc.stdout}\nstderr: ${proc.stderr}`,
        );
        assert.equal(
          existsSync(join(cwd, ".pi")),
          false,
          `\`pisquad ${args[0]}\` must not install into the current directory`,
        );
      }
      assert.equal(existsSync(target), false, "the named path must not be created");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("keeps `pisquad .` installing into the current directory", () => {
    const cwd = mkdtempSync(join(tmpdir(), "pisquad-default-entry-dot-"));
    try {
      const proc = runCli(["."], cwd);
      assert.equal(
        proc.status,
        0,
        `pisquad . must install into the current directory\nstdout: ${proc.stdout}\nstderr: ${proc.stderr}`,
      );
      assert.equal(
        existsSync(join(cwd, ".pi", "agents", "worker.md")),
        true,
        "pisquad . must install the agent templates into the current directory",
      );
      assert.equal(
        existsSync(join(cwd, ".pi", ".pisquad", "state.json")),
        true,
        "pisquad . must write the state file into the current directory",
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("keeps `pisquad --model <m> .` installing into the current directory", () => {
    const cwd = mkdtempSync(join(tmpdir(), "pisquad-default-entry-dot-model-"));
    try {
      const proc = runCli(["--model", "acme/dot-model", "."], cwd);
      assert.equal(
        proc.status,
        0,
        `pisquad --model <m> . must install into the current directory\nstdout: ${proc.stdout}\nstderr: ${proc.stderr}`,
      );
      const content = readFileSync(join(cwd, ".pi", "agents", "worker.md"), "utf-8");
      assert.equal(
        readModelField(content),
        "acme/dot-model",
        "pisquad --model <m> . must apply the model in the current directory",
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("L4 · cancelling the model question aborts the install", () => {
  it("lets the cancellation escape and writes nothing", async () => {
    const target = mkdtempSync(join(tmpdir(), "pisquad-model-cancel-"));
    // A cancelled prompt (Ctrl+C) rejects — this is what @inquirer/prompts
    // does when the user hits Ctrl+C.
    const cancelled = new Error("User force closed the prompt with SIGINT");
    try {
      await assert.rejects(
        installCommand(
          { target },
          {
            // Pretend the channel checkbox was answered interactively.
            decideChannels: async () => ({
              channels: { core: true, codegraph: false, entire: false },
              prompted: true,
            }),
            promptModel: async () => {
              throw cancelled;
            },
          },
        ),
        /force closed/,
        "a cancelled model question must abort the install, not fall back to a default",
      );

      // Nothing may be written: the install never got past the question.
      assert.equal(
        existsSync(join(target, ".pi")),
        false,
        "a cancelled install must not write anything into the target",
      );
      assert.equal(
        existsSync(join(target, "docs")),
        false,
        "a cancelled install must not write anything into the target",
      );
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it("does not ask for a model when the channels were not chosen interactively", async () => {
    const target = mkdtempSync(join(tmpdir(), "pisquad-model-noninteractive-"));
    let asked = false;
    try {
      await installCommand(
        { target, yes: true },
        {
          promptModel: async () => {
            asked = true;
            return "acme/model";
          },
        },
      );
      assert.equal(asked, false, "a non-interactive install must not ask for a model");
      // The default model is used instead.
      const content = readFileSync(agentPath(target, "worker.md"), "utf-8");
      assert.equal(readModelField(content), DEFAULT_AGENT_MODEL);
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });
});

describe("install · model resolution helpers", () => {
  it("normalizeModel treats blank input as 'not provided'", () => {
    assert.equal(normalizeModel(undefined), undefined);
    assert.equal(normalizeModel(""), undefined);
    assert.equal(normalizeModel("   "), undefined);
    assert.equal(normalizeModel("acme/model"), "acme/model");
    assert.equal(normalizeModel("  acme/model  "), "acme/model");
  });

  it("never marks a non-interactive channel decision as prompted", async () => {
    const cases = [
      { opts: { yes: true } },
      { opts: { all: true } },
      { opts: { with: "codegraph" } },
      { opts: { without: "entire" } },
      { opts: { env: { PISQUAD_WITH: "codegraph" } } },
      { opts: { env: { PISQUAD_WITHOUT: "entire" } } },
    ];
    for (const { opts } of cases) {
      const decision = await decideChannelsDetailed(opts);
      assert.equal(
        decision.prompted,
        false,
        `channel decision for ${JSON.stringify(opts)} must not report a prompt`,
      );
    }
  });
});
