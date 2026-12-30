import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	mkdtempSync,
	existsSync,
	mkdirSync,
	rmSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { execSync } from "node:child_process";
import { upgradeCommand } from "../../src/commands/upgrade.js";
import { writeState } from "../../src/lib/version.js";
import { EXTENSION_DIRS } from "../../src/lib/plugins/core.js";
import { resolveAsset } from "../../src/lib/paths.js";
import type { Channels } from "../../src/lib/ui.js";
import type { DecisionDeps } from "../../src/upgrade/decision.js";
import {
	diffTrees,
	loadSubagentExtension,
	makeImportable,
	packageRoot,
} from "../helpers/subagent-runtime.js";

/**
 * L4 · Core extension manifest shipped via `pisquad upgrade`
 * ------------------------------------------------------------
 *
 * Mirror of `test/install/core-extension-manifest.test.ts`, but on the
 * upgrade path. The 0.3.1 bug was that `bash-guard` was listed in the
 * `install` channel manifest (`src/lib/plugins/core.ts`'s `EXTENSION_DIRS`)
 * but missing from the `upgrade` diff includes array
 * (`src/commands/upgrade.ts`). The result: a fresh `pisquad install` got
 * `bash-guard`; a `pisquad upgrade` from an older install did not —
 * silent degradation of the timeout safety net.
 *
 * This test pins the contract for the upgrade path:
 *   1. Seed an empty target with a state.json describing an OLD install
 *      (so the diff is non-trivial and the upgrade goes through copy).
 *   2. Call `upgradeCommand` in-process with fake `DecisionDeps` that
 *      answer "adopt" for every interactive entry and `noSelf: true`
 *      so we never hit the network.
 *   3. Assert every core extension (derived from `EXTENSION_DIRS` so
 *      a future addition to the source-of-truth is automatically
 *      covered) is physically present under `<target>/.pi/extensions/`.
 *   4. Sanity-check bash-guard source survived intact.
 *
 * 0.4.0 adds the payload contract on top of that: the upgrade must land
 * the *new* package bytes (the 4 + 2 tool runtime) over an old install,
 * the new agent templates over the old ones, and it must keep the model
 * the user configured locally. The upgraded entry is loaded for real, so
 * the suite proves the shipped bytes are usable and not just present.
 *
 * Red/green proof (no git stash needed):
 *   - If `.pi/extensions/bash-guard` is removed from `EXTENSION_DIRS`
 *     OR from the derived includes in `src/commands/upgrade.ts`, this
 *     test fails on the `bash-guard/index.ts missing under target`
 *     assertion. The includes loop in `upgradeCommand` only copies
 *     what the diff plan contains, and the diff plan only contains
 *     what's in the includes array — so the regression is caught at
 *     the upgrade boundary, not three layers deeper inside
 *     `installCore` or `copyDir`.
 *
 * Why this lives next to `test/install/core-extension-manifest.test.ts`
 * but as an in-process test (not a `spawnSync(node dist/bin.js upgrade
 * ...)` test)?
 *   - `upgrade` requires an existing state.json + channels baseline,
 *     so it can't be spawned against a virgin tmp dir the way `install
 *     --yes` can. Driving `upgradeCommand` directly with injected
 *     `DecisionDeps` is the same pattern `test/upgrade/integration.test.ts`
 *     uses, so we lean on the established scaffolding.
 *   - The install-side test exercises the built binary (catch-all for
 *     CLI / main.ts / tsup regressions); this upgrade-side test
 *     exercises the in-process logic. Together they bracket the
 *     install → upgrade boundary from both sides.
 */

/** The model the 0.3.2 templates shipped with. */
const LEGACY_MODEL = "minimax-cn/MiniMax-M3";

/** The single tool the 0.3.2 runtime registered. */
const LEGACY_SINGLE_TOOL = "subagent";

/** The usage / transcript helpers the 0.3.2 entry exported. */
const LEGACY_USAGE_SYMBOLS = [
	"aggregateUsageToUsage",
	"appendUsageLines",
	"renderTranscript",
	"usageLine",
];

/**
 * A stand-in for the 0.3.2 entry: one tool, plus the usage surfacing and
 * the transcript renderer. The upgrade has to replace it completely.
 */
const LEGACY_ENTRY = `/**
 * Legacy 0.3.2 entry (test fixture).
 */
export function aggregateUsageToUsage(): string {
	return "";
}

export function appendUsageLines(): string {
	return "";
}

export function renderTranscript(): string {
	return "";
}

export function usageLine(): string {
	return "";
}

export default function (pi: { registerTool: (tool: { name: string }) => void }): void {
	pi.registerTool({ name: "${LEGACY_SINGLE_TOOL}" });
}
`;

/** The 0.3.2 helpers that shipped next to the entry. */
const LEGACY_AGENTS = "// Legacy 0.3.2 agent discovery (test fixture).\n";
const LEGACY_SUSPENSIONS = "// Legacy 0.3.2 suspensions (test fixture).\n";

function makeTempTarget(): string {
	const target = mkdtempSync(join(tmpdir(), "pisquad-upgrade-manifest-"));
	// The upgrade writes only inside this throw-away directory: the target
	// is a temporary copy of our own, never the repository.
	assertTempDir(target, "the upgrade target");
	return target;
}

/**
 * Assert that a path is a throw-away directory of this suite.
 *
 * The upgrade suite must never write into the repository it runs from:
 * every target has to be a temporary directory this suite created itself.
 */
function assertTempDir(path: string, what: string): void {
	const resolved = resolve(path);
	const tempRoot = resolve(tmpdir());
	assert.ok(
		resolved.startsWith(tempRoot + sep),
		`${what} must be a temporary directory of this suite; got ${resolved}`,
	);
	assert.notEqual(
		resolved,
		resolve(packageRoot()),
		`${what} must not be the repository`,
	);
}

/**
 * Seed an "old" install: state.json with prior assets + CLI versions
 * so the upgrade has a non-trivial version diff to print and the
 * state-write stage exercises a real transition. The target itself
 * is otherwise empty — meaning every core extension entry will be
 * classified as `added` by `diffTree` and routed through the copy
 * stage (which is exactly the code path the bug bypassed).
 */
function seedOldInstall(target: string, channels: Channels): void {
	writeState(target, {
		version: "0.2.0",
		cliVersion: "0.2.0",
		channels,
	});
}

/**
 * Seed a 0.3.2 install: the legacy runtime (one tool, usage / transcript
 * helpers) and an agent template that carries the old model and the old
 * body. This is the state a user upgrading from 0.3.2 is in.
 *
 * The 0.3.2 package shipped exactly `agents.ts`, `index.ts` and
 * `suspensions.ts` next to the entry — all three names are still shipped
 * by the 0.4.0 package, so a real 0.3.2 → 0.4.0 upgrade leaves no stale
 * file behind and the upgraded tree is the package tree, file for file.
 */
function seedLegacyInstall(target: string, channels: Channels): void {
	writeState(target, {
		version: "0.3.2",
		cliVersion: "0.3.2",
		channels,
	});
	writeTargetFile(
		target,
		".pi/extensions/subagent/index.ts",
		LEGACY_ENTRY,
	);
	writeTargetFile(target, ".pi/extensions/subagent/agents.ts", LEGACY_AGENTS);
	writeTargetFile(target, ".pi/extensions/subagent/suspensions.ts", LEGACY_SUSPENSIONS);
	writeTargetFile(target, ".pi/agents/worker.md", legacyTemplate());
}

/** Write a file below the target, creating the directories on the way. */
function writeTargetFile(target: string, relPath: string, content: string): void {
	const abs = join(target, relPath);
	mkdirSync(dirname(abs), { recursive: true });
	writeFileSync(abs, content, "utf-8");
}

/**
 * Decision deps that auto-adopt everything and never open an editor.
 * Mirrors `test/upgrade/integration.test.ts`'s all-adopt spy.
 */
function makeAutoAdoptDeps(): DecisionDeps {
	return {
		promptStrategy: async () => "all-adopt",
		promptFileDecision: async () => "adopt",
		openEditor: async () => "",
	};
}

/**
 * List the core extension directory names by stripping the
 * `extensions/` prefix from each `EXTENSION_DIRS` entry. This makes the
 * assertion automatically cover any future addition to the
 * single-source-of-truth (subagent, wikilink-lint, bash-guard, ...).
 */
function coreExtensionNames(): string[] {
	return Array.from(EXTENSION_DIRS).map((sub) => sub.replace(/^extensions\//, "")).sort();
}

/** The `model:` value of an agent template. */
function readModelField(content: string): string | undefined {
	const match = /^model:[ \t]*(.*)$/m.exec(content);
	return match ? match[1].trim() : undefined;
}

/** Replace the `model:` value of a template, keeping everything else. */
function replaceModelField(content: string, model: string): string {
	return content.replace(/^model:[ \t]*.*$/m, `model: ${model}`);
}

/** Replace the first non-empty line of the body (after the frontmatter). */
function replaceFirstBodyLine(content: string, replacement: string): string {
	const lines = content.split("\n");
	let inFrontmatter = false;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] ?? "";
		if (i === 0 && line.trim() === "---") {
			inFrontmatter = true;
			continue;
		}
		if (inFrontmatter) {
			if (line.trim() === "---") inFrontmatter = false;
			continue;
		}
		if (line.trim().length > 0) {
			lines[i] = replacement;
			return lines.join("\n");
		}
	}
	return content;
}

/** The 0.3.2 worker template: the old model and the old body. */
function legacyTemplate(): string {
	const shipped = readFileSync(resolveAsset(".pi/agents/worker.md"), "utf-8");
	return replaceFirstBodyLine(
		replaceModelField(shipped, LEGACY_MODEL),
		"LEGACY 0.3.2 BODY — the old worker instructions.",
	);
}

/** What the upgrade must leave on disk: the new template, the local model. */
function expectedUpgradedTemplate(): string {
	const shipped = readFileSync(resolveAsset(".pi/agents/worker.md"), "utf-8");
	return replaceModelField(shipped, LEGACY_MODEL);
}

describe("L4 · core extension manifest ships via upgrade", () => {
	it(
		"upgradeCommand lands every core extension at <target>/.pi/extensions/ after an old-version upgrade",
		async () => {
			const target = makeTempTarget();
			const channels: Channels = { core: true, codegraph: false, entire: false };
			seedOldInstall(target, channels);

			// Sanity: the production source-of-truth must already include the
			// three known core extensions. If a future refactor drops one,
			// this assertion fails first — before any upgrade runs — so the
			// failure message is unambiguous.
			const names = coreExtensionNames();
			for (const required of ["subagent", "wikilink-lint", "bash-guard"]) {
				assert.ok(
					names.includes(required),
					`EXTENSION_DIRS must include ${required}; got [${names.join(", ")}]`,
				);
			}

			const deps = makeAutoAdoptDeps();
			const prevExit = process.exitCode;
			process.exitCode = undefined;
			try {
				await upgradeCommand({
					target,
					prune: false,
					decisionDeps: deps,
					interactive: false,
					interactiveSetByUser: true,
					noSelf: true,
				});
			} finally {
				process.exitCode = prevExit;
			}

			// For each core extension, verify the directory + entry file
			// landed. This is the regression that motivated the test.
			const extRoot = join(target, ".pi", "extensions");
			for (const ext of names) {
				const entry = join(extRoot, ext, "index.ts");
				assert.equal(
					existsSync(entry),
					true,
					`${ext}/index.ts must ship under ${extRoot}/ after upgrade — ` +
						`regression: extension missing from upgrade includes array`,
				);
			}

			// Sanity check on the bash-guard copy specifically: its
			// `DEFAULT_BASH_TIMEOUT_S` constant must survive the round-trip
			// through `copyDir` so the upgraded copy is functional, not an
			// empty placeholder.
			const bashGuardSrc = join(extRoot, "bash-guard", "index.ts");
			const bashGuardContent = readFileSync(bashGuardSrc, "utf-8");
			assert.match(
				bashGuardContent,
				/DEFAULT_BASH_TIMEOUT_S/,
				"bash-guard source must contain its timeout constant after upgrade",
			);

			// The upgraded subagent tree must be the shipped package tree,
			// byte for byte: the 0.4.0 runtime (4 + 2 tools) is what lands,
			// not a truncated copy of it.
			const shipped = resolveAsset(".pi/extensions/subagent");
			const diff = diffTrees(shipped, join(extRoot, "subagent"));
			assert.deepEqual(
				diff.missing,
				[],
				"files shipped by the package but missing after the upgrade",
			);
			assert.deepEqual(
				diff.extra,
				[],
				"files present after the upgrade but not shipped by the package",
			);
			assert.deepEqual(
				diff.changed,
				[],
				"files whose bytes differ between the package and the upgrade",
			);

			// The upgraded entry must load and register the published
			// interface — four parent tools plus the `/subagents` command.
			makeImportable(target);
			const parent = await loadSubagentExtension(join(extRoot, "subagent", "index.ts"), {
				child: false,
			});
			assert.deepEqual(
				parent.tools.map((tool) => tool.name).sort(),
				["subagent_create", "subagent_manage", "subagent_prompt", "subagent_query"],
				"the upgraded parent side must register exactly the four orchestration tools",
			);
			assert.deepEqual(
				parent.commands.map((command) => command.name),
				["subagents"],
				"the upgraded parent side must register the /subagents command",
			);

			// The child side registers the two peer tools — and nothing else.
			const child = await loadSubagentExtension(join(extRoot, "subagent", "index.ts"), {
				child: true,
			});
			assert.deepEqual(
				child.tools.map((tool) => tool.name).sort(),
				["agent_list", "agent_send"],
				"the upgraded child side must register exactly the two peer tools",
			);
			assert.deepEqual(
				child.commands.map((command) => command.name),
				[],
				"the upgraded child side must not register the /subagents command",
			);

			// Cleanup. Use rmSync with recursive to ensure nested dirs
			// (.pi/extensions/bash-guard, .pi/.pisquad, ...) are gone.
			rmSync(target, { recursive: true, force: true });
		},
	);

	it(
		"upgradeCommand replaces the 0.3.2 runtime with the 0.4.0 package bytes",
		async () => {
			// An upgrade that overwrites existing files backs them up first,
			// and the backup stage needs the system `tar`. The note keeps the
			// skip visible instead of letting the case pass silently.
			if (!tarAvailable()) {
				noteTarSkip();
				return;
			}
			const target = makeTempTarget();
			const channels: Channels = { core: true, codegraph: false, entire: false };
			seedLegacyInstall(target, channels);

			const deps = makeAutoAdoptDeps();
			const prevExit = process.exitCode;
			process.exitCode = undefined;
			try {
				await upgradeCommand({
					target,
					prune: false,
					decisionDeps: deps,
					interactive: false,
					interactiveSetByUser: true,
					noSelf: true,
				});
			} finally {
				process.exitCode = prevExit;
			}

			// The legacy runtime is gone: the shipped tree now sits in the
			// target, file for file and byte for byte.
			const installed = join(target, ".pi", "extensions", "subagent");
			const diff = diffTrees(resolveAsset(".pi/extensions/subagent"), installed);
			assert.deepEqual(diff.missing, [], "the 0.4.0 runtime must land completely");
			assert.deepEqual(diff.extra, [], "no stale file may survive the upgrade");
			assert.deepEqual(diff.changed, [], "the landed runtime must be byte-identical");

			// The 0.3.2 surface is gone — the usage / transcript helpers and
			// the single tool.
			const entryContent = readFileSync(join(installed, "index.ts"), "utf-8");
			for (const symbol of LEGACY_USAGE_SYMBOLS) {
				assert.doesNotMatch(
					entryContent,
					new RegExp(`\\b${symbol}\\b`),
					`the upgraded entry must not contain the 0.3.2 helper "${symbol}"`,
				);
			}
			assert.doesNotMatch(
				entryContent,
				/cost\.total/,
				"the upgraded entry must not aggregate cost totals any more",
			);

			makeImportable(target);
			const parent = await loadSubagentExtension(join(installed, "index.ts"), {
				child: false,
			});
			assert.equal(
				parent.tools.some((tool) => tool.name === LEGACY_SINGLE_TOOL),
				false,
				`the 0.3.2 single tool "${LEGACY_SINGLE_TOOL}" must be gone after the upgrade`,
			);
			assert.deepEqual(
				parent.tools.map((tool) => tool.name).sort(),
				["subagent_create", "subagent_manage", "subagent_prompt", "subagent_query"],
				"the upgraded parent side must register exactly the four orchestration tools",
			);

			// The upgraded agent template carries the new body and keeps the
			// model the user had locally.
			const upgraded = readFileSync(join(target, ".pi", "agents", "worker.md"), "utf-8");
			assert.equal(
				readModelField(upgraded),
				LEGACY_MODEL,
				"the upgrade must keep the model the user configured locally",
			);
			assert.equal(
				upgraded,
				expectedUpgradedTemplate(),
				"the upgrade must land the new template with the local model preserved",
			);
			assert.doesNotMatch(
				upgraded,
				/LEGACY 0\.3\.2 BODY/,
				"the stale 0.3.2 body must be replaced",
			);

			rmSync(target, { recursive: true, force: true });
		},
	);

	it(
		"upgradeCommand lands every core extension even with --interactive + tty (managed path is non-interactive regardless)",
		async () => {
			// Defence in depth: the previous test exercises the
			// all-adopt / non-interactive branch. This test exercises the
			// --interactive + tty branch (forced via `forceInteractiveEnv`)
			// to make sure the per-file interactive loop also leaves the
			// core extensions alone — they are managed, so they must be
			// auto-adopted regardless of what the user picks for the
			// interactive files.
			//
			// We still skip the test on hosts without `tar`: an empty
			// target still goes through the decision layer, which doesn't
			// call createBackup; the only tar dependency would be if
			// somewhere along the way a backup kicks in (it doesn't here).
			// We borrow the integration test's `tarAvailable()` check so
			// the two suites stay aligned on what's runnable where.
			if (!tarAvailable()) {
				noteTarSkip();
				return;
			}
			const target = makeTempTarget();
			const channels: Channels = { core: true, codegraph: false, entire: false };
			seedOldInstall(target, channels);

			// Interactive deps that pick "keep" for every interactive file.
			// Managed extensions must still be auto-resolved.
			const deps: DecisionDeps = {
				promptStrategy: async () => "per-file",
				promptFileDecision: async () => "keep",
				openEditor: async () => "",
			};

			const prevExit = process.exitCode;
			process.exitCode = undefined;
			try {
				await upgradeCommand({
					target,
					prune: false,
					decisionDeps: deps,
					interactive: true,
					interactiveSetByUser: true,
					forceInteractiveEnv: true,
					noSelf: true,
				});
			} finally {
				process.exitCode = prevExit;
			}

			const extRoot = join(target, ".pi", "extensions");
			for (const ext of coreExtensionNames()) {
				assert.equal(
					existsSync(join(extRoot, ext, "index.ts")),
					true,
					`${ext}/index.ts must land even when interactive mode is forced and user picks "keep" everywhere`,
				);
			}

			// The managed payload is the shipped one — the interactive
			// strategy must not influence it.
			const diff = diffTrees(
				resolveAsset(".pi/extensions/subagent"),
				join(extRoot, "subagent"),
			);
			assert.deepEqual(diff.missing, [], "the managed runtime must land completely");
			assert.deepEqual(diff.extra, [], "no stale file may survive the upgrade");
			assert.deepEqual(diff.changed, [], "the landed runtime must be byte-identical");

			rmSync(target, { recursive: true, force: true });
		},
	);
});

/** Local copy of the integration test's tar probe — kept here so the
 * two suites don't drift on what counts as a "skip" host. */
function tarAvailable(): boolean {
	try {
		execSync("tar --version", { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

/** Logged once per test run when tar is missing, so a skipped case stays
 * visible in the CI output instead of passing silently. */
let tarSkipLogged = false;
function noteTarSkip(): void {
	if (tarSkipLogged) return;
	tarSkipLogged = true;
	// eslint-disable-next-line no-console
	console.log("# skip: tar not available — backup-dependent upgrade tests");
}
