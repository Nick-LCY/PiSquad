import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { spawnSync } from "node:child_process";
import { EXTENSION_DIRS } from "../../src/lib/plugins/core.js";
import { DEFAULT_AGENT_MODEL } from "../../src/lib/agent-model.js";
import { resolveAsset } from "../../src/lib/paths.js";
import {
	allowedStringValues,
	diffTrees,
	listFiles,
	loadSubagentExtension,
	makeImportable,
	packageRoot,
	propertySchema,
	requiredProperties,
} from "../helpers/subagent-runtime.js";

/**
 * L4 · Core extension manifest shipped via `pisquad install`
 * ------------------------------------------------------------
 *
 * The core channel advertises three always-on extensions: subagent,
 * wikilink-lint, and bash-guard. The first two have been on the manifest
 * since the CLI shipped; bash-guard was promoted to "core" in 0.3.0
 * (alongside the idle-suspension arbitration work) and the install
 * manifest in `src/lib/plugins/core.ts` (`EXTENSION_DIRS`) was missed.
 *
 * Without bash-guard in the manifest, `pisquad install --yes` lands a
 * target whose `.pi/extensions/` only contains subagent + wikilink-lint.
 * A consumer who then runs the agent sees no timeout hints on bash
 * tool calls and no system-prompt runtime note about the default —
 * silently degrading the safety net that the 0.3.0 release notes
 * promised.
 *
 * 0.4.0 changes the payload of the `subagent` extension itself: the old
 * single-tool runtime (one `subagent` tool with the usage surfacing and
 * the transcript renderer baked into it) is replaced by the 4 + 2 tool
 * interface — four orchestration tools plus the `/subagents` command on
 * the parent side, two peer tools on the child side. This suite therefore
 * pins the *installed* artefact, not the repository tree:
 *
 *   1. Spawn the freshly-built `dist/bin.js install --yes <tmp-target>`.
 *   2. Assert every core extension (derived from `EXTENSION_DIRS`, the
 *      single source of truth — never a second, mirrored list) is
 *      physically present under `<tmp-target>/.pi/extensions/`.
 *   3. Assert the installed `subagent` tree is the shipped package tree,
 *      byte for byte: no missing file, no extra file, no changed file.
 *   4. Actually *load* the installed entry and assert the interface it
 *      registers: four parent tools + `/subagents` on the parent side,
 *      two peer tools (and nothing else) on the child side.
 *   5. Assert the 0.3.2 surface is gone: the usage / transcript helpers
 *      and the single `subagent` tool are no longer part of the package.
 *   6. Assert the installed agent templates carry the default model.
 *
 * Why exercise the built binary instead of importing `installCore`
 * from src/?
 *   - It catches the full production path: CLI argv parsing → main.ts
 *     dispatch → installCommand → installCore → copyDir. A regression
 *     in any layer (e.g. someone refactors main.ts and accidentally
 *     drops the `--yes` short-circuit, or the tsup bundle stops
 *     embedding the assets lookup) flips this test red.
 *   - The user constraint says "L4 测试用的 dist 必须是新鲜构建", so
 *     the test reads `process.cwd()/dist/bin.js` and refuses to fall
 *     back to tsx — keeping the red/green logic honest.
 *
 * Red/green proof (no git stash needed):
 *   - If `extensions/bash-guard` is removed from `EXTENSION_DIRS`
 *     in `src/lib/plugins/core.ts`, the install loop in `installCore`
 *     iterates only `subagent` + `wikilink-lint`. The first assertion
 *     below fails with `bash-guard/index.ts missing under target`,
 *     making the regression visible at the install boundary — not
 *     three layers deeper inside `installCore`.
 *   - Conversely, with bash-guard restored, all three assertions pass.
 *
 * Why a dedicated test/install/ dir?
 *   - The integration test under `test/upgrade/` exercises the
 *     upgrade decision layer (DecisionDeps). It never spawns the
 *     dist binary. Putting L4 in its own directory makes the contract
 *     discoverable: anything under `test/install/` runs the built CLI.
 */

/** The core extensions every install must ship. */
const REQUIRED_CORE_EXTENSIONS = ["subagent", "wikilink-lint", "bash-guard"];

/**
 * The single tool the 0.3.2 runtime registered. The 0.4.0 interface is
 * made of four orchestration tools — the old one must be gone.
 */
const LEGACY_SINGLE_TOOL = "subagent";

/**
 * The usage / transcript helpers the 0.3.2 runtime exported from its
 * entry. 0.4.0 reports context usage only (as a percentage of the
 * window) and has no cost aggregation, so these names must be gone.
 */
const LEGACY_USAGE_SYMBOLS = [
	"aggregateUsageToUsage",
	"appendUsageLines",
	"renderTranscript",
	"usageLine",
];

function resolveDistBin(): string {
	const binPath = join(packageRoot(), "dist", "bin.js");
	if (!existsSync(binPath)) {
		throw new Error(
			`dist/bin.js not found at ${binPath}. Run \`pnpm build\` first; L4 requires a fresh build.`,
		);
	}
	return binPath;
}

/**
 * Spawn `node dist/bin.js install --yes <target>` and capture stdout+stderr.
 *
 * The child runs in `cwd` — a throw-away scratch directory of our own — and
 * writes into `target`, a second throw-away directory. Neither of them is
 * the repository, so the suite can never touch the working tree, no matter
 * which argument the CLI would fall back to.
 */
function runInstall(
	target: string,
	cwd: string,
): { status: number; stdout: string; stderr: string } {
	const bin = resolveDistBin();
	const result = spawnSync(process.execPath, [bin, "install", "--yes", target], {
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

/** The extension directory names of the core channel, derived from the source of truth. */
function coreExtensionNames(): string[] {
	return Array.from(EXTENSION_DIRS).map((sub) => sub.replace(/^extensions\//, "")).sort();
}

/**
 * Assert that a path is a throw-away directory of this suite.
 *
 * The L4 suite must never install into — or work in — the repository: both
 * the working directory of the spawned CLI and its install target have to
 * be temporary directories this suite created itself.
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

describe("L4 · core extension manifest ships via install --yes", () => {
	let target = "";
	let scratch = "";
	let proc: { status: number; stdout: string; stderr: string } | undefined;

	before(() => {
		// Two independent throw-away directories, both created by this
		// suite: `scratch` is the working directory of the spawned CLI,
		// `target` is the directory it installs into. Neither is the
		// repository, so the install can neither read from nor write to the
		// working tree.
		scratch = mkdtempSync(join(tmpdir(), "pisquad-l4-manifest-cwd-"));
		target = mkdtempSync(join(tmpdir(), "pisquad-l4-manifest-"));
		assertTempDir(scratch, "the CLI working directory");
		assertTempDir(target, "the install target");
		proc = runInstall(target, scratch);
		// The target is made importable *after* the install, so the harness
		// files can never influence the copy stage.
		makeImportable(target);
	});

	after(() => {
		rmSync(target, { recursive: true, force: true });
		rmSync(scratch, { recursive: true, force: true });
	});

	it("copies every core extension into <target>/.pi/extensions/", () => {
		// Sanity: install must exit 0. A non-zero status would mask the
		// assertion failures below (e.g. missing assets dir would throw
		// inside copyDir). Surface it first so the test message is
		// actionable.
		assert.equal(
			proc?.status,
			0,
			`pisquad install --yes must exit 0\nstdout: ${proc?.stdout}\nstderr: ${proc?.stderr}`,
		);

		const extRoot = join(target, ".pi", "extensions");
		assert.equal(existsSync(extRoot), true, ".pi/extensions/ must exist after install");

		// The production source-of-truth must still carry the three known
		// core extensions. If a future refactor drops one, this assertion
		// fails first — before any install assertion — so the failure
		// message is unambiguous.
		const names = coreExtensionNames();
		for (const required of REQUIRED_CORE_EXTENSIONS) {
			assert.ok(
				names.includes(required),
				`EXTENSION_DIRS must include ${required}; got [${names.join(", ")}]`,
			);
		}

		// Every core extension lands on disk. The loop is derived from
		// `EXTENSION_DIRS`, so a new core extension is covered without
		// touching this test.
		for (const ext of names) {
			const entry = join(extRoot, ext, "index.ts");
			assert.equal(
				existsSync(entry),
				true,
				`core extension "${ext}" must ship under ${extRoot}/`,
			);
		}

		// Source content survived the copy intact. If someone replaces
		// the asset tree with a placeholder, this fails loudly.
		const bashGuardContent = readFileSync(join(extRoot, "bash-guard", "index.ts"), "utf-8");
		assert.match(
			bashGuardContent,
			/DEFAULT_BASH_TIMEOUT_S/,
			"bash-guard source must contain its timeout constant — copy may have corrupted the file",
		);
	});

	it("lands the shipped subagent payload byte for byte", () => {
		const shipped = resolveAsset(".pi/extensions/subagent");
		const installed = join(target, ".pi", "extensions", "subagent");

		// The shipped tree must not be empty — otherwise the byte
		// comparison below would pass on an empty install.
		const shippedFiles = listFiles(shipped);
		assert.ok(
			shippedFiles.length > 0,
			"the package must ship a non-empty subagent extension",
		);
		assert.ok(
			shippedFiles.includes("index.ts"),
			`the package must ship the subagent entry; got [${shippedFiles.join(", ")}]`,
		);

		const diff = diffTrees(shipped, installed);
		assert.deepEqual(
			diff.missing,
			[],
			"files shipped by the package but missing from the install",
		);
		assert.deepEqual(
			diff.extra,
			[],
			"files present in the install but not shipped by the package",
		);
		assert.deepEqual(
			diff.changed,
			[],
			"files whose bytes differ between the package and the install",
		);
	});

	it("registers the four parent tools and the /subagents command", async () => {
		const entry = join(target, ".pi", "extensions", "subagent", "index.ts");
		const loaded = await loadSubagentExtension(entry, { child: false });

		assert.deepEqual(
			loaded.tools.map((tool) => tool.name).sort(),
			["subagent_create", "subagent_manage", "subagent_prompt", "subagent_query"],
			"the parent side must register exactly the four orchestration tools",
		);
		assert.equal(
			loaded.tools.some((tool) => tool.name === LEGACY_SINGLE_TOOL),
			false,
			`the 0.3.2 single tool "${LEGACY_SINGLE_TOOL}" must be gone`,
		);

		assert.deepEqual(
			loaded.commands.map((command) => command.name),
			["subagents"],
			"the parent side must register the /subagents command",
		);

		const byName = new Map(loaded.tools.map((tool) => [tool.name, tool]));
		const create = byName.get("subagent_create");
		const prompt = byName.get("subagent_prompt");
		const query = byName.get("subagent_query");
		const manage = byName.get("subagent_manage");
		assert.ok(create && prompt && query && manage, "all four parent tools must be present");

		// The semantics the LLM relies on: instance ids are never reused,
		// a message either steers or queues, the list reports context
		// usage but no cost totals, and only `update` may change the
		// description or the skill list.
		assert.match(
			create.description ?? "",
			/never reused/i,
			"subagent_create must state that instance ids are never reused",
		);
		assert.match(
			prompt.description ?? "",
			/follow_up/,
			"subagent_prompt must document the 'follow_up' mode",
		);
		assert.match(
			query.description ?? "",
			/cost and token totals are not reported/i,
			"subagent_query must state that cost and token totals are not reported",
		);
		assert.match(
			manage.description ?? "",
			/'update' changes the description and\/or the skill list only/i,
			"subagent_manage must state that only 'update' changes description or skills",
		);

		// The parameter schemas are part of the published interface.
		assert.deepEqual(
			requiredProperties(create),
			["agent", "description"],
			"subagent_create must require the agent name and the description",
		);
		assert.ok(propertySchema(create, "id"), "subagent_create must accept an optional id");
		assert.ok(propertySchema(create, "prompt"), "subagent_create must accept an optional prompt");
		assert.ok(propertySchema(create, "model"), "subagent_create must accept an optional model");
		assert.ok(propertySchema(create, "skills"), "subagent_create must accept an optional skill list");
		assert.deepEqual(
			allowedStringValues(propertySchema(prompt, "mode")),
			["follow_up", "steer"],
			"subagent_prompt must accept the 'steer' and 'follow_up' modes",
		);
		assert.deepEqual(
			allowedStringValues(propertySchema(query, "action")),
			["list", "transcript"],
			"subagent_query must accept the 'list' and 'transcript' actions",
		);
		assert.deepEqual(
			allowedStringValues(propertySchema(manage, "action")),
			["delete", "kill", "resume", "update"],
			"subagent_manage must accept the 'update', 'resume', 'kill' and 'delete' actions",
		);
	});

	it("registers only the two peer tools in a child process", async () => {
		const entry = join(target, ".pi", "extensions", "subagent", "index.ts");
		const loaded = await loadSubagentExtension(entry, { child: true });

		assert.deepEqual(
			loaded.tools.map((tool) => tool.name).sort(),
			["agent_list", "agent_send"],
			"the child side must register exactly the two peer tools",
		);
		assert.deepEqual(
			loaded.commands.map((command) => command.name),
			[],
			"the child side must not register the /subagents command",
		);

		const byName = new Map(loaded.tools.map((tool) => [tool.name, tool]));
		const list = byName.get("agent_list");
		const send = byName.get("agent_send");
		assert.ok(list && send, "both peer tools must be present");

		assert.match(
			list.description ?? "",
			/other subagents/i,
			"agent_list must tell the model that it lists the other subagents",
		);
		assert.match(
			send.description ?? "",
			/endTurn is optional and defaults to false/i,
			"agent_send must state that endTurn defaults to false",
		);
		assert.deepEqual(
			requiredProperties(send),
			["id", "message"],
			"agent_send must require the recipient id and the message",
		);
		assert.ok(
			propertySchema(send, "endTurn"),
			"agent_send must accept an optional endTurn flag",
		);
	});

	it("no longer ships the 0.3.2 usage / transcript surface", () => {
		const entry = join(target, ".pi", "extensions", "subagent", "index.ts");
		const content = readFileSync(entry, "utf-8");
		for (const symbol of LEGACY_USAGE_SYMBOLS) {
			assert.doesNotMatch(
				content,
				new RegExp(`\\b${symbol}\\b`),
				`the shipped entry must not contain the 0.3.2 helper "${symbol}"`,
			);
		}
		assert.doesNotMatch(
			content,
			/cost\.total/,
			"the shipped entry must not aggregate cost totals any more",
		);
	});

	it("installs the agent templates with the default model", () => {
		const agentsDir = join(target, ".pi", "agents");
		const templates = listFiles(agentsDir).filter((rel) => rel.endsWith(".md"));
		assert.ok(templates.length > 0, "the install must ship the agent templates");

		for (const rel of templates) {
			const content = readFileSync(join(agentsDir, rel), "utf-8");
			assert.match(
				content,
				new RegExp(`^model:[ \\t]*${DEFAULT_AGENT_MODEL.replace("/", "\\/")}[ \\t]*$`, "m"),
				`${rel} must carry the default model ${DEFAULT_AGENT_MODEL}`,
			);
		}
	});
});
