/**
 * Tests for the location of the sub-agent runtime directory.
 *
 * The sub-agent data lives in `<cwd>/.pi/.pisquad/subagents/` — the very
 * directory the pisquad CLI uses for its install state. The runtime shares
 * nothing but the parent directory with the CLI: `state.json`, `backups/`
 * and the nested `.gitignore` of the install flow are never touched.
 *
 * Covered surfaces
 * ----------------
 *   - the data is written to `<cwd>/.pi/.pisquad/subagents/<session>/`
 *   - no `<cwd>/.pisquad/` directory is created
 *   - parent sessions are isolated from each other
 *   - the install state (`state.json`, `backups/`) survives untouched
 *   - the nested git ignore is scoped to the sub-agent directory and is
 *     never overwritten
 *   - an empty store writes nothing at all
 *
 * Style: `node:test` + `node:assert/strict`, temporary directories only —
 * the tests never touch the real project.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore } from "../../.pi/extensions/subagent/store.js";

let tmp: string;
let cwd: string;

/** The directory name encoding of the store (readable slug + short hash). */
function encodeSegment(raw: string): string {
	const slug = raw
		.replace(/[^A-Za-z0-9_-]+/g, "-")
		.replace(/^-+/, "")
		.replace(/-+$/, "")
		.slice(0, 48);
	const hash = createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 10);
	return slug ? `${slug}-${hash}` : `x-${hash}`;
}

/** Write a pisquad install state next to the runtime directory. */
function seedInstallState(): void {
	const dir = join(cwd, ".pi", ".pisquad");
	mkdirSync(join(dir, "backups"), { recursive: true });
	writeFileSync(
		join(dir, "state.json"),
		`${JSON.stringify(
			{ version: "0.3.2", cliVersion: "0.3.2", channels: { core: true }, installedAt: "2026-01-01T00:00:00.000Z" },
			null,
			2,
		)}\n`,
		"utf-8",
	);
	writeFileSync(join(dir, ".gitignore"), "backups/\n", "utf-8");
	writeFileSync(join(dir, "backups", "2026-01-01T000000Z-before-upgrade.tar.gz"), "backup payload", "utf-8");
}

beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "pi-subagent-layout-"));
	cwd = join(tmp, "project");
	mkdirSync(cwd, { recursive: true });
});

afterEach(() => {
	rmSync(tmp, { recursive: true, force: true });
});

describe("AgentStore · runtime directory", () => {
	it("keeps the data in .pi/.pisquad/subagents and never creates .pisquad", () => {
		const store = new AgentStore(cwd, "session-a");
		store.create({ agent: "worker", description: "d", model: "", skills: [], systemPrompt: "p" });

		assert.equal(
			store.sessionDir,
			join(cwd, ".pi", ".pisquad", "subagents", encodeSegment("session-a")),
		);
		assert.equal(existsSync(join(store.sessionDir, "registry.json")), true);
		assert.equal(existsSync(join(cwd, ".pisquad")), false, "no runtime directory at the project root");
	});

	it("writes nothing while the store is empty", () => {
		const store = new AgentStore(cwd, "session-a");

		assert.deepEqual(store.list(), []);
		assert.equal(existsSync(join(cwd, ".pi")), false, "nothing was written");
	});

	it("isolates the data of different parent sessions", () => {
		const first = new AgentStore(cwd, "session-a");
		first.create({ agent: "worker", description: "d", model: "", skills: [], systemPrompt: "p" });
		const second = new AgentStore(cwd, "session-b");
		second.create({ agent: "worker", description: "other", model: "", skills: [], systemPrompt: "p" });

		assert.notEqual(first.sessionDir, second.sessionDir);
		assert.deepEqual(first.list().map((agent) => agent.description), ["d"]);
		assert.deepEqual(second.list().map((agent) => agent.description), ["other"]);
		assert.deepEqual(
			readdirSync(join(cwd, ".pi", ".pisquad", "subagents")).sort(),
			[".gitignore", encodeSegment("session-a"), encodeSegment("session-b")].sort(),
		);
	});

	it("keeps the data across a reload", () => {
		const first = new AgentStore(cwd, "session-a");
		first.create({ agent: "worker", description: "d", model: "", skills: [], systemPrompt: "p" });

		const reloaded = new AgentStore(cwd, "session-a");
		assert.deepEqual(reloaded.list().map((agent) => agent.description), ["d"]);
		assert.equal(reloaded.list()[0]?.id, "1");
	});

	it("never touches the pisquad install state", () => {
		seedInstallState();

		const store = new AgentStore(cwd, "session-a");
		store.create({ agent: "worker", description: "d", model: "", skills: [], systemPrompt: "p" });

		const stateDir = join(cwd, ".pi", ".pisquad");
		assert.equal(readFileSync(join(stateDir, "state.json"), "utf-8").includes("0.3.2"), true);
		assert.equal(existsSync(join(stateDir, "backups", "2026-01-01T000000Z-before-upgrade.tar.gz")), true);
		assert.equal(readFileSync(join(stateDir, ".gitignore"), "utf-8"), "backups/\n");
	});

	it("writes a git ignore that is scoped to the sub-agent directory", () => {
		seedInstallState();

		const store = new AgentStore(cwd, "session-a");
		store.create({ agent: "worker", description: "d", model: "", skills: [], systemPrompt: "p" });

		const scoped = join(cwd, ".pi", ".pisquad", "subagents", ".gitignore");
		assert.equal(readFileSync(scoped, "utf-8"), "*\n");
		assert.equal(readFileSync(join(cwd, ".pi", ".pisquad", ".gitignore"), "utf-8"), "backups/\n");
	});

	it("never overwrites an existing git ignore of the sub-agent directory", () => {
		const scopedDir = join(cwd, ".pi", ".pisquad", "subagents");
		mkdirSync(scopedDir, { recursive: true });
		writeFileSync(join(scopedDir, ".gitignore"), "# user rule\n", "utf-8");

		const store = new AgentStore(cwd, "session-a");
		store.create({ agent: "worker", description: "d", model: "", skills: [], systemPrompt: "p" });

		assert.equal(readFileSync(join(scopedDir, ".gitignore"), "utf-8"), "# user rule\n");
	});
});
