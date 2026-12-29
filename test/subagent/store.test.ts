/**
 * Unit tests for the sub-agent store and the agent-template helpers.
 *
 * Covered surfaces
 * ----------------
 *   - `AgentStore` (`.pi/extensions/subagent/store.ts`)
 *       - no side effects while the store is empty (nothing is written)
 *       - monotonic numeric ids from `1`, deleted ids are never reused,
 *         manually chosen ids (`^[a-zA-Z0-9-]+$`) are accepted and stay
 *         case-sensitive
 *       - snapshots: callers cannot mutate the store through the returned
 *         records
 *       - persistence across store instances (reload) and isolation between
 *         parent sessions (fork)
 *       - `update()` / `delete()` / `sessionPath()` throw for unknown ids,
 *         `get()` returns `undefined`
 *       - physical deletion touches the agent's own directory only, and a
 *         failed registry write keeps the record and its history intact
 *       - `sessionPath()` points at a native pi session file and is safe on
 *         case-insensitive file systems
 *       - `transcript()` renders user / peer / assistant / tool traffic and
 *         Pi's top-level `custom_message` records, hides reasoning, tolerates
 *         malformed jsonl and never leaks messages that belong to somebody else
 *   - `resolveTemplate` / `resolveSkillPaths` (`.pi/extensions/subagent/agents.ts`)
 *       - project templates win over user templates
 *       - missing template throws
 *       - skills resolve by name and by path, unknown skills throw
 *
 * Style: `node:test` + `node:assert/strict`, temporary directories only —
 * the tests never touch the real project, never spawn `pi` and never use
 * credentials.
 */
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentStore } from "../../.pi/extensions/subagent/store.js";
import { resolveSkillPaths, resolveTemplate } from "../../.pi/extensions/subagent/agents.js";

const ENV_AGENT_DIR = "PI_CODING_AGENT_DIR";

let tmp: string;
let cwd: string;
let previousAgentDir: string | undefined;

/** Write a project agent template. */
function writeProjectAgent(name: string, frontmatter: Record<string, unknown>, body = "body text"): void {
	const dir = join(cwd, ".pi", "agents");
	mkdirSync(dir, { recursive: true });
	const fm = Object.entries(frontmatter)
		.flatMap(([key, value]) =>
			Array.isArray(value)
				? [`${key}:`, ...value.map((item) => `  - ${item}`)]
				: [`${key}: ${String(value)}`],
		)
		.join("\n");
	writeFileSync(join(dir, `${name}.md`), `---\n${fm}\n---\n\n${body}\n`, "utf-8");
}

/** Write a project skill (`<cwd>/.pi/skills/<name>/SKILL.md`). */
function writeProjectSkill(name: string): string {
	const dir = join(cwd, ".pi", "skills", name);
	mkdirSync(dir, { recursive: true });
	const file = join(dir, "SKILL.md");
	writeFileSync(file, `---\nname: ${name}\ndescription: demo skill ${name}\n---\n\nbody\n`, "utf-8");
	return file;
}

beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "pi-subagent-store-"));
	cwd = join(tmp, "project");
	mkdirSync(cwd, { recursive: true });
	previousAgentDir = process.env[ENV_AGENT_DIR];
	process.env[ENV_AGENT_DIR] = join(tmp, "isolated-agent-home");
});

afterEach(() => {
	if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
	else process.env[ENV_AGENT_DIR] = previousAgentDir;
	rmSync(tmp, { recursive: true, force: true });
});

describe("AgentStore · lifecycle", () => {
	it("writes nothing while the store is empty", () => {
		const store = new AgentStore(cwd, "session-a");
		assert.deepEqual(store.list(), []);
		assert.equal(store.get("1"), undefined);
		assert.equal(existsSync(join(cwd, ".pisquad")), false);
		assert.equal(existsSync(join(cwd, ".pi", ".pisquad")), false);
	});

	it("creates agents with monotonic numeric ids starting at 1", () => {
		const store = new AgentStore(cwd, "session-a");
		const first = store.create({ agent: "worker", description: "d1", model: "", skills: [], systemPrompt: "p" });
		const second = store.create({ agent: "worker", description: "d2", model: "", skills: [], systemPrompt: "p" });

		assert.equal(first.id, "1");
		assert.equal(second.id, "2");
		assert.equal(first.turns, 0);
		assert.equal(first.context, "");
		assert.equal(store.list().length, 2);
	});

	it("never reuses the id of a deleted agent", () => {
		const store = new AgentStore(cwd, "session-a");
		const first = store.create({ agent: "worker", description: "d", model: "", skills: [], systemPrompt: "p" });
		store.create({ agent: "worker", description: "d", model: "", skills: [], systemPrompt: "p" });
		store.delete(first.id);

		const third = store.create({ agent: "worker", description: "d", model: "", skills: [], systemPrompt: "p" });
		assert.equal(third.id, "3");
		assert.equal(store.list().length, 2);
	});

	it("skips numeric ids that are already taken by a manual id", () => {
		const store = new AgentStore(cwd, "session-a");
		const manual = store.create({ agent: "worker", description: "d", model: "", skills: [], systemPrompt: "p" }, "2");
		const auto = store.create({ agent: "worker", description: "d", model: "", skills: [], systemPrompt: "p" });
		const next = store.create({ agent: "worker", description: "d", model: "", skills: [], systemPrompt: "p" });

		assert.equal(manual.id, "2");
		assert.equal(auto.id, "1");
		assert.equal(next.id, "3");
	});

	it("accepts manual ids and rejects invalid ones", () => {
		const store = new AgentStore(cwd, "session-a");
		const created = store.create({ agent: "worker", description: "d", model: "", skills: [], systemPrompt: "p" }, "my-agent-1");
		assert.equal(created.id, "my-agent-1");

		assert.throws(() => store.create({ agent: "w", description: "", model: "", skills: [], systemPrompt: "" }, "bad id"));
		assert.throws(() => store.create({ agent: "w", description: "", model: "", skills: [], systemPrompt: "" }, "../escape"));
		assert.throws(() => store.create({ agent: "w", description: "", model: "", skills: [], systemPrompt: "" }, "my-agent-1"));
	});

	it("treats manual ids case-sensitively", () => {
		const store = new AgentStore(cwd, "session-a");
		const upper = store.create({ agent: "w", description: "", model: "", skills: [], systemPrompt: "" }, "Alpha");
		const lower = store.create({ agent: "w", description: "", model: "", skills: [], systemPrompt: "" }, "alpha");

		assert.equal(upper.id, "Alpha");
		assert.equal(lower.id, "alpha");
		assert.notEqual(store.sessionPath("Alpha"), store.sessionPath("alpha"));
		assert.equal(store.list().length, 2);
	});

	it("returns snapshots that cannot mutate the store", () => {
		const store = new AgentStore(cwd, "session-a");
		store.create({ agent: "worker", description: "d", model: "m", skills: ["a"], systemPrompt: "p" });

		const listed = store.list();
		listed[0].description = "mutated";
		listed[0].skills.push("injected");

		const fetched = store.get("1");
		assert.equal(fetched?.description, "d");
		assert.deepEqual(fetched?.skills, ["a"]);
	});

	it("updates only the mutable fields", () => {
		const store = new AgentStore(cwd, "session-a");
		store.create({ agent: "worker", description: "d", model: "m", skills: ["a"], systemPrompt: "p" });

		const updated = store.update("1", { description: "new", skills: ["b", "c"], turns: 4, context: "20% / 1M" });
		assert.equal(updated.description, "new");
		assert.deepEqual(updated.skills, ["b", "c"]);
		assert.equal(updated.turns, 4);
		assert.equal(updated.context, "20% / 1M");
		assert.equal(updated.agent, "worker");
		assert.equal(updated.model, "m");

		// persisted
		assert.equal(store.get("1")?.turns, 4);
	});

	it("throws for unknown ids on update / delete / sessionPath", () => {
		const store = new AgentStore(cwd, "session-a");
		assert.throws(() => store.update("404", { description: "x" }));
		assert.throws(() => store.delete("404"));
		assert.throws(() => store.sessionPath("404"));
		assert.throws(() => store.transcript("404"));
	});

	it("physically deletes only the agent's own data", () => {
		const store = new AgentStore(cwd, "session-a");
		const keep = store.create({ agent: "w", description: "", model: "", skills: [], systemPrompt: "p" });
		const drop = store.create({ agent: "w", description: "", model: "", skills: [], systemPrompt: "p" });

		const keepDir = store.agentDir(keep.id);
		const dropDir = store.agentDir(drop.id);
		assert.ok(existsSync(keepDir));
		assert.ok(existsSync(dropDir));

		store.delete(drop.id);

		assert.equal(existsSync(dropDir), false);
		assert.ok(existsSync(keepDir));
		assert.equal(store.list().length, 1);
		assert.equal(store.get(drop.id), undefined);
	});

	it("reports physical removal failures and retries cleanup without affecting other agents", () => {
		const store = new AgentStore(cwd, "session-a");
		const keep = store.create({ agent: "w", description: "keep", model: "", skills: [], systemPrompt: "p" });
		const drop = store.create({ agent: "w", description: "drop", model: "", skills: [], systemPrompt: "p" });
		const dropDir = store.agentDir(drop.id);
		const originalRmSync = fs.rmSync;
		let failRemoval = true;
		fs.rmSync = ((target: fs.PathLike, options?: fs.RmOptions) => {
			if (failRemoval && String(target) === dropDir) throw new Error("simulated removal failure");
			return originalRmSync(target, options);
		}) as typeof fs.rmSync;
		syncBuiltinESMExports();

		try {
			assert.throws(() => store.delete(drop.id), /simulated removal failure/);
			assert.ok(store.get(drop.id), "record stays addressable after failed physical cleanup");
			assert.ok(existsSync(dropDir), "failed cleanup leaves the agent data intact");
			assert.ok(existsSync(store.agentDir(keep.id)), "other agent data remains untouched");

			failRemoval = false;
			store.delete(drop.id);
			assert.equal(store.get(drop.id), undefined);
			assert.equal(existsSync(dropDir), false);
			assert.ok(existsSync(store.agentDir(keep.id)));
		} finally {
			fs.rmSync = originalRmSync;
			syncBuiltinESMExports();
		}
	});

	it("keeps the record and history when the registry write fails during delete", () => {
		const store = new AgentStore(cwd, "session-a");
		const agent = store.create({ agent: "w", description: "", model: "", skills: [], systemPrompt: "p" });
		const session = store.sessionPath(agent.id);
		appendFileSync(
			session,
			`${JSON.stringify({ type: "message", id: "u1", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "kept history" }] } })}\n`,
			"utf-8",
		);

		// Block atomicWriteFile at its deterministic temp path so writeRegistry fails
		// before the agent directory is removed.
		const fixedNow = 1_700_000_000_000;
		const blockedTmp = join(store.sessionDir, `.registry.json.${process.pid}.${fixedNow}.tmp`);
		const originalNow = Date.now;
		Date.now = () => fixedNow;
		mkdirSync(blockedTmp);
		try {
			assert.throws(() => store.delete(agent.id));
		} finally {
			Date.now = originalNow;
			rmSync(blockedTmp, { recursive: true, force: true });
		}

		assert.ok(store.get(agent.id), "registry record must remain after a failed write");
		assert.ok(existsSync(store.agentDir(agent.id)), "history directory must not be removed before registry commit");
		assert.match(readFileSync(session, "utf-8"), /kept history/);
	});

	it("keeps data across instances and isolates parent sessions", () => {
		const first = new AgentStore(cwd, "session-a");
		first.create({ agent: "w", description: "d", model: "", skills: [], systemPrompt: "p" });

		// reload
		const reloaded = new AgentStore(cwd, "session-a");
		assert.equal(reloaded.list().length, 1);
		assert.equal(reloaded.list()[0].description, "d");

		// fork / different parent session sees nothing
		const other = new AgentStore(cwd, "session-b");
		assert.deepEqual(other.list(), []);
		assert.notEqual(reloaded.sessionDir, other.sessionDir);
	});

	it("installs the runtime git ignore and keeps the storage private", () => {
		const store = new AgentStore(cwd, "session-a");
		store.create({ agent: "w", description: "", model: "", skills: [], systemPrompt: "p" });

		const gitignore = join(cwd, ".pi", ".pisquad", "subagents", ".gitignore");
		assert.ok(existsSync(gitignore));
		assert.equal(readFileSync(gitignore, "utf-8").trim(), "*");

		// The install state of the CLI is never touched by the runtime.
		assert.equal(existsSync(join(cwd, ".pi", ".pisquad", ".gitignore")), false);
		assert.equal(existsSync(join(cwd, ".pisquad")), false);

		if (process.platform !== "win32") {
			const mode = statSync(store.sessionDir).mode & 0o777;
			assert.equal(mode, 0o700);
		}
	});

	it("writes the registry atomically and survives a corrupt read", () => {
		const store = new AgentStore(cwd, "session-a");
		store.create({ agent: "w", description: "d", model: "", skills: [], systemPrompt: "p" });

		const registry = join(store.sessionDir, "registry.json");
		const parsed = JSON.parse(readFileSync(registry, "utf-8"));
		assert.equal(parsed.agents.length, 1);
		assert.equal(parsed.agents[0].id, "1");

		writeFileSync(registry, "{not json", "utf-8");
		assert.throws(() => store.list());
	});
});

describe("AgentStore · session files", () => {
	it("points at an absolute native pi session file", () => {
		const store = new AgentStore(cwd, "session-a");
		store.create({ agent: "w", description: "", model: "", skills: [], systemPrompt: "p" });

		const file = store.sessionPath("1");
		assert.ok(file.startsWith("/") || /^[A-Za-z]:/.test(file));
		assert.ok(file.endsWith(".jsonl"));
		assert.ok(existsSync(file));

		const header = JSON.parse(readFileSync(file, "utf-8").split("\n")[0]);
		assert.equal(header.type, "session");
		assert.equal(typeof header.id, "string");
		assert.equal(header.cwd, cwd);
	});

	it("keeps session paths distinct for ids that only differ in case", () => {
		const store = new AgentStore(cwd, "session-a");
		store.create({ agent: "w", description: "", model: "", skills: [], systemPrompt: "p" }, "Alpha");
		store.create({ agent: "w", description: "", model: "", skills: [], systemPrompt: "p" }, "alpha");

		const alpha = store.sessionPath("Alpha");
		const lower = store.sessionPath("alpha");
		assert.notEqual(alpha.toLowerCase(), lower.toLowerCase());
	});
});

describe("AgentStore · transcript", () => {
	function seedSession(store: AgentStore, id: string, lines: string[]): void {
		const file = store.sessionPath(id);
		writeFileSync(file, `${lines.join("\n")}\n`, "utf-8");
	}

	it("renders user, peer, assistant and tool traffic but hides reasoning", () => {
		const store = new AgentStore(cwd, "session-a");
		store.create({ agent: "w", description: "", model: "", skills: [], systemPrompt: "p" });

		seedSession(store, "1", [
			JSON.stringify({ type: "session", version: 3, id: "sub-1", timestamp: "2026-01-01T00:00:00.000Z", cwd }),
			JSON.stringify({
				type: "message",
				id: "m1",
				message: { role: "user", content: [{ type: "text", text: "hello there" }] },
			}),
			JSON.stringify({
				type: "message",
				id: "m2",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "secret reasoning" },
						{ type: "text", text: "on it" },
						{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
					],
				},
			}),
			JSON.stringify({
				type: "message",
				id: "m3",
				message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "README.md" }] },
			}),
			JSON.stringify({
				type: "message",
				id: "m4",
				message: { role: "peer", content: [{ type: "text", text: "ping from worker" }] },
			}),
			JSON.stringify({
				type: "message",
				id: "m5",
				message: { role: "user", content: [{ type: "text", text: "belongs to someone else" }], ownerId: "other" },
			}),
			"{ this is not json",
			JSON.stringify({
				type: "message",
				id: "m6",
				message: { role: "user", content: [{ type: "text", text: "last one" }] },
			}),
		]);

		const transcript = store.transcript("1");
		assert.match(transcript, /User: hello there/);
		assert.match(transcript, /Assistant: on it \[tool: bash\(command=ls\)\]/);
		assert.match(transcript, /Tool bash: README\.md/);
		assert.match(transcript, /Peer: ping from worker/);
		assert.match(transcript, /User: last one/);
		assert.doesNotMatch(transcript, /secret reasoning/);
		assert.doesNotMatch(transcript, /belongs to someone else/);
	});

	it("returns the latest N lines, defaulting to 10 and capping at 50", () => {
		const store = new AgentStore(cwd, "session-a");
		store.create({ agent: "w", description: "", model: "", skills: [], systemPrompt: "p" });

		const messages: string[] = [];
		for (let i = 0; i < 60; i++) {
			messages.push(
				JSON.stringify({
					type: "message",
					id: `m${i}`,
					message: { role: "user", content: [{ type: "text", text: `line-${i}` }] },
				}),
			);
		}
		seedSession(store, "1", messages);

		const defaulted = store.transcript("1").split("\n");
		assert.equal(defaulted.length, 10);
		assert.match(defaulted[defaulted.length - 1], /line-59/);
		assert.match(defaulted[0], /line-50/);

		const capped = store.transcript("1", 500).split("\n");
		assert.equal(capped.length, 50);
		assert.match(capped[0], /line-10/);

		const two = store.transcript("1", 2).split("\n");
		assert.equal(two.length, 2);
		assert.match(two[0], /line-58/);
	});

	it("renders Pi custom_message peer records with sender and message exactly once", () => {
		const store = new AgentStore(cwd, "session-a");
		store.create({ agent: "w", description: "", model: "", skills: [], systemPrompt: "p" });
		const timestamp = "2026-01-01T00:00:00.000Z";

		seedSession(store, "1", [
			JSON.stringify({ type: "session", version: 3, id: "sub-1", timestamp, cwd }),
			JSON.stringify({
				type: "message",
				id: "u1",
				parentId: null,
				timestamp,
				message: { role: "user", content: [{ type: "text", text: "hello from parent" }] },
			}),
			JSON.stringify({
				type: "message",
				id: "a1",
				parentId: "u1",
				timestamp,
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "private reasoning" },
						{ type: "text", text: "working" },
						{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls" } },
					],
					stopReason: "toolUse",
					usage: { input: 1, output: 1, totalTokens: 2 },
				},
			}),
			JSON.stringify({
				type: "custom_message",
				customType: "pisquad_peer",
				content: "[from agent 7] ping from worker",
				display: true,
				details: { from: "7" },
				id: "p1",
				parentId: "a1",
				timestamp,
			}),
			JSON.stringify({
				type: "custom_message",
				customType: "pisquad_peer",
				content: [{ type: "text", text: "details-only sender" }],
				display: true,
				details: { from: "8" },
				id: "p2",
				parentId: "p1",
				timestamp,
			}),
			JSON.stringify({
				type: "custom_message",
				customType: "pisquad_peer",
				content: "[from agent 9] content-only sender",
				display: true,
				details: {},
				id: "p3",
				parentId: "p2",
				timestamp,
			}),
			JSON.stringify({
				type: "message",
				id: "t1",
				parentId: "p3",
				timestamp,
				message: {
					role: "toolResult",
					toolCallId: "c1",
					toolName: "bash",
					content: [{ type: "text", text: "README.md" }],
				},
			}),
			JSON.stringify({
				type: "message",
				id: "a2",
				parentId: "t1",
				timestamp,
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "later secret" },
						{ type: "text", text: "done" },
					],
				},
			}),
		]);

		const transcript = store.transcript("1", 50);
		const lines = transcript.split("\n");
		assert.deepEqual(
			lines.filter((line) => line.startsWith("Peer ")),
			[
				"Peer 7: ping from worker",
				"Peer 8: details-only sender",
				"Peer 9: content-only sender",
			],
		);
		assert.equal(lines.filter((line) => line.includes("ping from worker")).length, 1);
		assert.match(transcript, /User: hello from parent/);
		assert.match(transcript, /Assistant: working \[tool: bash\(command=ls\)\]/);
		assert.match(transcript, /Tool bash: README\.md/);
		assert.match(transcript, /Assistant: done/);
		assert.doesNotMatch(transcript, /\[from agent/);
		assert.doesNotMatch(transcript, /private reasoning|later secret/);
	});

	it("filters custom_message records by owner without treating the peer sender as the owner", () => {
		const store = new AgentStore(cwd, "session-a");
		store.create({ agent: "w", description: "", model: "", skills: [], systemPrompt: "p" });
		const timestamp = "2026-01-01T00:00:00.000Z";

		seedSession(store, "1", [
			JSON.stringify({
				type: "custom_message",
				customType: "pisquad_peer",
				content: "[from agent 2] allowed peer",
				display: true,
				details: { from: "2" },
				id: "p1",
				parentId: null,
				timestamp,
			}),
			JSON.stringify({
				type: "custom_message",
				customType: "pisquad_peer",
				content: "foreign top-level owner",
				display: true,
				details: { from: "3" },
				ownerId: "other",
				id: "p2",
				parentId: "p1",
				timestamp,
			}),
			JSON.stringify({
				type: "custom_message",
				customType: "pisquad_peer",
				content: "foreign details owner",
				display: true,
				details: { from: "4", ownerId: "other" },
				id: "p3",
				parentId: "p2",
				timestamp,
			}),
		]);

		const transcript = store.transcript("1");
		assert.match(transcript, /^Peer 2: allowed peer$/);
		assert.doesNotMatch(transcript, /foreign top-level owner|foreign details owner/);
	});

	it("hides non-text custom blocks and bounds long transcript lines", () => {
		const store = new AgentStore(cwd, "session-a");
		store.create({ agent: "w", description: "", model: "", skills: [], systemPrompt: "p" });

		seedSession(store, "1", [
			JSON.stringify({
				type: "custom_message",
				customType: "pisquad_peer",
				content: [
					{ type: "thinking", thinking: "hidden custom reasoning" },
					{ type: "text", text: `[from agent 99] ${"x".repeat(2000)}` },
					{ type: "image", data: "AAAA", mimeType: "image/png" },
				],
				display: true,
				details: { from: "99", thinking: "hidden details reasoning" },
				id: "p1",
				parentId: null,
				timestamp: "2026-01-01T00:00:00.000Z",
			}),
			JSON.stringify({
				type: "custom_message",
				customType: "notes",
				content: "extension note",
				display: false,
				id: "p2",
				parentId: "p1",
				timestamp: "2026-01-01T00:00:01.000Z",
			}),
		]);

		const transcript = store.transcript("1");
		const lines = transcript.split("\n");
		assert.ok(lines.every((line) => line.length <= 400));
		assert.match(lines[0], /^Peer 99: x/);
		assert.match(lines[0], /…$/);
		assert.match(transcript, /Custom: extension note/);
		assert.doesNotMatch(transcript, /hidden custom reasoning|hidden details reasoning/);
	});

	it("hides empty Pi system records while retaining tool messages", () => {
		const store = new AgentStore(cwd, "session-a");
		store.create({ agent: "w", description: "", model: "", skills: [], systemPrompt: "p" });
		seedSession(store, "1", [
			JSON.stringify({ type: "message", id: "s1", message: { role: "system", content: "" } }),
			JSON.stringify({ type: "message", id: "s2", message: { role: "system", content: [] } }),
			JSON.stringify({
				type: "message",
				id: "t1",
				message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "still visible" }] },
			}),
		]);

		const transcript = store.transcript("1");
		assert.equal(transcript, "Tool bash: still visible");
		assert.doesNotMatch(transcript, /System: \(no output\)/);
	});

	it("reads the current active transcript as Pi appends records", () => {
		const store = new AgentStore(cwd, "session-a");
		store.create({ agent: "w", description: "", model: "", skills: [], systemPrompt: "p" });
		const timestamp = "2026-01-01T00:00:00.000Z";
		seedSession(store, "1", [
			JSON.stringify({ type: "session", version: 3, id: "sub-1", timestamp, cwd }),
			JSON.stringify({
				type: "message",
				id: "u1",
				parentId: null,
				timestamp,
				message: { role: "user", content: [{ type: "text", text: "first" }] },
			}),
		]);
		assert.match(store.transcript("1"), /User: first/);

		appendFileSync(
			store.sessionPath("1"),
			[
				JSON.stringify({
					type: "custom_message",
					customType: "pisquad_peer",
					content: "[from agent 3] follow-up",
					display: true,
					details: { from: "3" },
					id: "p1",
					parentId: "u1",
					timestamp,
				}),
				JSON.stringify({
					type: "message",
					id: "a1",
					parentId: "p1",
					timestamp,
					message: { role: "assistant", content: [{ type: "text", text: "replied" }] },
				}),
			].join("\n") + "\n",
			"utf-8",
		);

		const transcript = store.transcript("1");
		assert.match(transcript, /User: first/);
		assert.match(transcript, /Peer 3: follow-up/);
		assert.match(transcript, /Assistant: replied/);
	});

	it("renders only the current active branch of a Pi JSONL tree", () => {
		const store = new AgentStore(cwd, "session-a");
		store.create({ agent: "w", description: "", model: "", skills: [], systemPrompt: "p" });
		const timestamp = "2026-01-01T00:00:00.000Z";
		const messageEntry = (id: string, parentId: string | null, role: "user" | "assistant", text: string) =>
			JSON.stringify({
				type: "message",
				id,
				parentId,
				timestamp,
				message: { role, content: [{ type: "text", text }] },
			});

		seedSession(store, "1", [
			JSON.stringify({ type: "session", version: 3, id: "sub-1", timestamp, cwd }),
			messageEntry("u1", null, "user", "root prompt"),
			messageEntry("a1", "u1", "assistant", "root answer"),
			messageEntry("u2", "a1", "user", "abandoned user"),
			messageEntry("a2", "u2", "assistant", "abandoned answer"),
			messageEntry("u3", "a1", "user", "current user"),
			JSON.stringify({
				type: "custom_message",
				customType: "pisquad_peer",
				content: "[from agent 2] current peer",
				display: true,
				details: { from: "2" },
				id: "p1",
				parentId: "u3",
				timestamp,
			}),
			messageEntry("a3", "p1", "assistant", "current answer"),
		]);

		const transcript = store.transcript("1", 50);
		assert.match(transcript, /User: root prompt/);
		assert.match(transcript, /Assistant: root answer/);
		assert.match(transcript, /User: current user/);
		assert.match(transcript, /Peer 2: current peer/);
		assert.match(transcript, /Assistant: current answer/);
		assert.doesNotMatch(transcript, /abandoned user|abandoned answer/);
	});

	it("returns an empty transcript when the session file is gone", () => {
		const store = new AgentStore(cwd, "session-a");
		store.create({ agent: "w", description: "", model: "", skills: [], systemPrompt: "p" });
		rmSync(store.sessionPath("1"));
		assert.equal(store.transcript("1"), "");
	});
});

describe("agent templates", () => {
	it("resolves a project template with model and YAML list skills", () => {
		writeProjectAgent("demo", { name: "demo", description: "demo agent", model: "group/SubagentModel", skills: ["project-docs", "workflow"] }, "you are demo");

		const template = resolveTemplate(cwd, "demo");
		assert.equal(template.name, "demo");
		assert.equal(template.systemPrompt, "you are demo");
		assert.equal(template.model, "group/SubagentModel");
		assert.deepEqual(template.skills, ["project-docs", "workflow"]);
	});

	it("lets a project template override the user template model", () => {
		const agentDir = join(tmp, "user-home");
		process.env[ENV_AGENT_DIR] = agentDir;
		const dir = join(agentDir, "agents");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "shared.md"), "---\\nname: shared\\ndescription: user scoped shared\\nmodel: user/model\\n---\\n\\nuser body\\n", "utf-8");
		writeProjectAgent("shared", { name: "shared", description: "project agent", model: "project/model" }, "project body");

		const template = resolveTemplate(cwd, "shared");
		assert.equal(template.systemPrompt, "project body");
		assert.equal(template.model, "project/model");
	});

	it("supports an empty YAML skill list", () => {
		writeProjectAgent("empty", { name: "empty", description: "empty skills", skills: [] });
		assert.deepEqual(resolveTemplate(cwd, "empty").skills, []);
	});

	it("throws for an unknown template", () => {
		assert.throws(() => resolveTemplate(cwd, "nope"), /Unknown agent template/);
	});
});

describe("skill resolution", () => {
	it("resolves an empty whitelist to no skills", () => {
		assert.deepEqual(resolveSkillPaths(cwd, []), []);
	});

	it("resolves skill names, explicit SKILL.md paths, and skill directories", () => {
		const skillFile = writeProjectSkill("demo-skill");
		const paths = resolveSkillPaths(cwd, ["demo-skill"]);
		assert.deepEqual(paths, [skillFile]);

		const explicit = resolveSkillPaths(cwd, ["./.pi/skills/demo-skill/SKILL.md"]);
		assert.deepEqual(explicit, [skillFile]);

		const directory = resolveSkillPaths(cwd, ["./.pi/skills/demo-skill"]);
		assert.deepEqual(directory, [skillFile]);
	});

	it("rejects arbitrary files and directories without valid SKILL.md", () => {
		const arbitraryFile = join(cwd, "notes.md");
		writeFileSync(arbitraryFile, "not a skill", "utf-8");
		const emptyDirectory = join(cwd, "empty-skill");
		mkdirSync(emptyDirectory);

		assert.throws(() => resolveSkillPaths(cwd, ["./notes.md"]), /valid SKILL.md/);
		assert.throws(() => resolveSkillPaths(cwd, ["./empty-skill"]), /valid SKILL.md/);
	});

	it("handles an isolated missing project cwd", () => {
		const missingCwd = join(tmp, "does-not-exist");
		assert.deepEqual(resolveSkillPaths(missingCwd, []), []);
		assert.throws(() => resolveSkillPaths(missingCwd, ["missing-skill"]), /Unknown skill/);
	});

	it("throws for unknown skills and missing paths", () => {
		assert.throws(() => resolveSkillPaths(cwd, ["does-not-exist"]), /Unknown skill/);
		assert.throws(() => resolveSkillPaths(cwd, ["./nope/SKILL.md"]), /does not exist/);
	});
});
