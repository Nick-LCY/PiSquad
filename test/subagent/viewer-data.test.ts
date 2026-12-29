/**
 * Unit tests for the local data layer of the subagent viewer.
 *
 * Covered surfaces
 * ----------------
 *   - `viewer-data.ts` (pure helpers)
 *       - `computeUsage` counts every recorded model invocation exactly
 *         once (assistant messages, tool results, compaction summaries and
 *         `usage` records) and never counts the same entry twice.
 *       - `selectActiveBranch` follows the session tree (the active branch)
 *         and keeps the file order of legacy flat files.
 *       - `entryKey` identifies an entry by its content, so a live entry and
 *         its committed twin share a key.
 *       - `mergeEntries` drops a live entry whose committed twin already
 *         exists and keeps the usage of the entries that are still live.
 *       - `buildSnapshot` assembles the snapshot and bumps the revision.
 *   - `store.ts`
 *       - `sessionUsage()` counts the assistant usage of the native session
 *         file read-only and incrementally (a growing file is only read from
 *         the byte cursor).
 *       - `sessionEntries()` parses the history on demand and
 *         `releaseHistories()` gives it back.
 *   - `manager.ts`
 *       - `tokensOf()` / `snapshot()` report the cumulative tokens of the
 *         whole recorded history (older sessions backfill automatically).
 *       - reading a snapshot never wakes the agent and never writes.
 *       - the live state of a running agent is merged into the snapshot and
 *         deduplicated against the committed entries.
 *       - the revision only changes when the content changed.
 *
 * Style: `node:test` + `node:assert/strict`, temporary directories only. The
 * tests never spawn `pi`, never use credentials and never touch the network.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SubagentManager, type RunHandle, type RunHooks, type RunOptions } from "../../.pi/extensions/subagent/manager.ts";
import { AgentStore } from "../../.pi/extensions/subagent/store.ts";
import { startRun } from "../../.pi/extensions/subagent/runner.ts";
import {
	buildSnapshot,
	computeUsage,
	entryKey,
	isSameEntry,
	liveUsageOf,
	mergeEntries,
	selectActiveBranch,
	usageTotal,
	type LiveRunState,
	type ViewerEntry,
} from "../../.pi/extensions/subagent/viewer-data.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/*                                  Fixtures                                  */
/* -------------------------------------------------------------------------- */

/** A project with a single agent template. */
function project(): string {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pisquad-viewer-data-"));
	roots.push(cwd);
	fs.mkdirSync(path.join(cwd, ".pi", "agents"), { recursive: true });
	fs.writeFileSync(
		path.join(cwd, ".pi", "agents", "worker.md"),
		"---\nname: worker\ndescription: test worker\n---\nDo the assigned work.\n",
	);
	return cwd;
}

function usage(input: number, output: number, cacheRead = 0, cacheWrite = 0) {
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** One assistant message entry in the native session shape. */
function assistantEntry(id: string, parentId: string | null, text: string, tokens: ReturnType<typeof usage>): ViewerEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2024-01-01T00:00:00.000Z",
		message: {
			role: "assistant",
			content: [{ type: "text", text }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "test-model",
			usage: tokens,
			stopReason: "stop",
			timestamp: 1,
		},
	};
}

/** One user message entry in the native session shape. */
function userEntry(id: string, parentId: string | null, text: string): ViewerEntry {
	return {
		type: "message",
		id,
		parentId,
		timestamp: "2024-01-01T00:00:00.000Z",
		message: { role: "user", content: [{ type: "text", text }], timestamp: 1 },
	};
}

/** Append native entries to a session file. */
function appendEntries(file: string, entries: ViewerEntry[]): void {
	const lines = entries.map((entry) => JSON.stringify(entry)).join("\n");
	fs.appendFileSync(file, `${lines}\n`, "utf-8");
}

/**
 * Write a chain of assistant entries that is big enough to exceed the
 * 16MB mark, so the huge-file path is really exercised.
 */
function writeLargeSession(
	file: string,
	count: number,
	textSize: number,
	tokensPerEntry: number,
	firstParentId: string | null,
): void {
	const lines: string[] = [];
	let parentId = firstParentId;
	for (let index = 0; index < count; index++) {
		const id = `a${index}`;
		lines.push(
			JSON.stringify({
				type: "message",
				id,
				parentId,
				timestamp: "2024-01-01T00:00:00.000Z",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "x".repeat(textSize) }],
					usage: usage(tokensPerEntry, 1),
					stopReason: "stop",
					timestamp: index + 1,
				},
			}),
		);
		parentId = id;
	}
	fs.appendFileSync(file, `${lines.join("\n")}\n`, "utf-8");
}

/** A runner handle that never does anything but remember its live state. */
class FakeHandle implements RunHandle {
	live: LiveRunState | undefined;
	stopped = false;
	send() {
		return true;
	}
	resume() {
		/* no-op */
	}
	stop() {
		this.stopped = true;
	}
	tail() {
		return "";
	}
	liveState() {
		return this.live ?? { entries: [], revision: 0 };
	}
}

/** A manager whose runner is a fake (no child process is ever spawned). */
function managerWithFakeRunner(cwd: string, sessionId: string) {
	const starts: Array<{ options: RunOptions; hooks: RunHooks; handle: FakeHandle }> = [];
	const notifications: unknown[] = [];
	const manager = new SubagentManager({
		cwd,
		sessionId,
		notify: (note) => notifications.push(note),
		startRun(options, hooks) {
			const handle = new FakeHandle();
			starts.push({ options, hooks, handle });
			return handle;
		},
	});
	return { manager, starts, notifications };
}

/** Poll until `probe` returns a value (or fail after `timeoutMs`). */
async function waitFor<T>(probe: () => T | undefined, timeoutMs = 15_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = probe();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error("timed out while waiting for the live state");
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

/** Text of the first text block of an assistant message. */
function assistantText(entry: ViewerEntry | undefined): string {
	const message = entry?.message as { content?: unknown } | undefined;
	if (!message || !Array.isArray(message.content)) return "";
	return message.content
		.filter((block): block is { type: string; text: string } => {
			return !!block && typeof block === "object" && (block as { type?: unknown }).type === "text";
		})
		.map((block) => block.text)
		.join("");
}

/**
 * A fake `pi` that speaks just enough RPC to exercise the live tracking:
 * it streams an assistant message and starts a tool that never finishes.
 */
const FAKE_PI_SOURCE = `#!/usr/bin/env node
import readline from "node:readline";
const write = (record) => process.stdout.write(JSON.stringify(record) + "\\n");
const usage = (input, output) => ({ input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output });
write({ type: "session", version: 3, id: "fake-live", cwd: process.cwd() });
const rl = readline.createInterface({ input: process.stdin });
const later = (ms, fn) => setTimeout(fn, ms);
rl.on("line", (line) => {
	let command;
	try { command = JSON.parse(line); } catch { return; }
	if (command.type === "get_state") {
		write({ type: "response", id: command.id, command: "get_state", success: true, data: { model: { contextWindow: 1000 } } });
		return;
	}
	if (command.type !== "prompt") return;
	write({ type: "response", id: command.id, command: "prompt", success: true });
	write({ type: "message_start", message: { role: "assistant", content: [], api: "openai-responses", provider: "openai", model: "shim", usage: usage(0, 0), stopReason: "pending", timestamp: 1 } });
	later(40, () => {
		write({ type: "message_update", usage: usage(5, 0), assistantMessageEvent: { type: "text_start", contentIndex: 0 } });
		write({ type: "message_update", usage: usage(5, 0), assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hello " } });
	});
	later(90, () => {
		write({ type: "message_update", usage: usage(5, 2), assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "world" } });
	});
	later(140, () => {
		write({ type: "message_update", usage: usage(5, 2), assistantMessageEvent: { type: "toolcall_end", contentIndex: 1, toolCall: { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "ls" } } } });
	});
	later(190, () => {
		write({ type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "ls" } });
	});
	later(240, () => {
		write({ type: "tool_execution_update", toolCallId: "call-1", toolName: "bash", args: { command: "ls" }, partialResult: { content: [{ type: "text", text: "partial line" }] } });
	});
	later(300, () => {
		write({ type: "tool_execution_update", toolCallId: "call-1", toolName: "bash", args: { command: "ls" }, partialResult: { content: [{ type: "text", text: "y".repeat(120000) }] } });
	});
});
`;

/* -------------------------------------------------------------------------- */
/*                             Pure viewer helpers                            */
/* -------------------------------------------------------------------------- */

describe("viewer-data helpers", () => {
	it("counts the assistant usage only, each invocation exactly once", () => {
		const entries: ViewerEntry[] = [
			assistantEntry("a1", null, "one", usage(100, 20, 5, 3)),
			userEntry("u1", "a1", "next"),
			assistantEntry("a2", "u1", "two", usage(50, 10)),
			{
				type: "compaction",
				id: "c1",
				parentId: "a2",
				timestamp: "2024-01-01T00:00:00.000Z",
				summary: "summary",
				firstKeptEntryId: "a2",
				tokensBefore: 1000,
				usage: usage(7, 3),
			},
			{
				type: "usage",
				id: "w1",
				parentId: "c1",
				timestamp: "2024-01-01T00:00:00.000Z",
				kind: "cache_warm",
				provider: "anthropic",
				model: "test-model",
				usage: usage(11, 1),
			},
			{
				type: "message",
				id: "t1",
				parentId: "w1",
				timestamp: "2024-01-01T00:00:00.000Z",
				message: {
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "bash",
					content: [{ type: "text", text: "out" }],
					usage: usage(13, 2),
				},
			},
			{
				type: "message",
				id: "a1",
				parentId: null,
				timestamp: "2024-01-01T00:00:00.000Z",
				message: { role: "assistant", content: [{ type: "text", text: "one" }], usage: usage(100, 20, 5, 3) },
			},
		];

		const totals = computeUsage(entries);
		// Only the two assistant messages count - the compaction summary,
		// the cache warming record and the tool result describe another
		// batch of tokens and must not be added on top.
		assert.equal(totals.input, 150);
		assert.equal(totals.output, 30);
		assert.equal(totals.cacheRead, 5);
		assert.equal(totals.cacheWrite, 3);
		assert.equal(usageTotal(totals), 188);
	});

	it("adds a live message only while it is not committed yet", () => {
		const live: ViewerEntry[] = [
			{
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "streaming" }],
					usage: usage(30, 4),
					timestamp: 500,
				},
			},
		];
		// Not committed yet -> the usage is missing from the file.
		assert.deepEqual(liveUsageOf(live, 400), { input: 30, output: 4, cacheRead: 0, cacheWrite: 0 });
		// Already committed -> counting it again would double count.
		assert.deepEqual(liveUsageOf(live, 500), { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
	});

	it("follows the active branch and keeps the file order of flat files", () => {
		const branch: ViewerEntry[] = [
			userEntry("u1", null, "hello"),
			assistantEntry("a1", "u1", "hi", usage(1, 1)),
			assistantEntry("a2", "u1", "other branch", usage(9, 9)),
			assistantEntry("a3", "a1", "reply", usage(2, 2)),
		];
		const active = selectActiveBranch(branch);
		assert.deepEqual(active.map((entry) => entry.id), ["u1", "a1", "a3"]);

		const flat = selectActiveBranch([{ type: "message" } as ViewerEntry, { type: "custom_message" } as ViewerEntry]);
		assert.equal(flat.length, 2);
	});

	it("keys an entry by its content so a live entry matches its committed twin", () => {
		const committed = assistantEntry("a1", null, "hello", usage(1, 1));
		const live: ViewerEntry = {
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "text", text: "hello" }],
				usage: usage(1, 1),
				stopReason: "stop",
			},
		};
		assert.equal(entryKey(committed), entryKey(live));
		assert.equal(isSameEntry(committed, live), true);

		const tool: ViewerEntry = {
			type: "message",
			message: { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [{ type: "text", text: "out" }] },
		};
		assert.equal(entryKey(tool), "tool:call-1");
	});

	it("keeps two identical answers of two different turns apart", () => {
		const first = assistantEntry("a1", null, "OK", usage(1, 1));
		const second = assistantEntry("a2", "a1", "OK", usage(1, 1));
		(second.message as { timestamp: number }).timestamp = 2;
		assert.equal(entryKey(first), entryKey(second));
		assert.equal(isSameEntry(first, second), false);
	});

	it("drops a live entry whose committed twin exists", () => {
		const committed = [assistantEntry("a1", null, "hello", usage(4, 2))];
		const live: ViewerEntry[] = [
			{
				type: "message",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "hello" }],
					usage: usage(4, 2),
					stopReason: "stop",
					timestamp: 1,
				},
			},
			{
				type: "message",
				message: {
					role: "toolResult",
					toolCallId: "call-1",
					toolName: "bash",
					content: [{ type: "text", text: "partial" }],
					isError: false,
					pending: true,
				},
			},
		];

		const merged = mergeEntries(committed, live);
		assert.equal(merged.length, 2);
		assert.equal(merged[1], live[1]);
	});

	it("builds a snapshot and bumps the revision", () => {
		const snapshot = buildSnapshot({
			meta: { id: "a1", agent: "worker", model: "anthropic/test", status: "running", turns: 3, context: "20%/1M" },
			fileEntries: [assistantEntry("a1", null, "hello", usage(4, 2))],
			fileUsage: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0 },
			revision: 7,
		});
		assert.equal(snapshot.id, "a1");
		assert.equal(snapshot.agent, "worker");
		assert.equal(snapshot.model, "anthropic/test");
		assert.equal(snapshot.status, "running");
		assert.equal(snapshot.turns, 3);
		assert.equal(snapshot.context, "20%/1M");
		assert.equal(snapshot.revision, 8);
		assert.equal(snapshot.entries.length, 1);
		assert.equal(snapshot.usage.input, 4);
	});
});

/* -------------------------------------------------------------------------- */
/*                                    Store                                   */
/* -------------------------------------------------------------------------- */

describe("AgentStore session files", () => {
	it("counts the native session file read-only and reuses the counters", () => {
		const cwd = project();
		const store = new AgentStore(cwd, "viewer-session");
		const record = store.create({ agent: "worker", description: "d", model: "", skills: [], systemPrompt: "p" }, "a1");
		const file = store.sessionPath(record.id);

		appendEntries(file, [userEntry("u1", null, "hello"), assistantEntry("a1", "u1", "hi", usage(10, 5))]);

		const counters = store.sessionUsage("a1");
		assert.equal(counters.usage.input, 10);
		assert.equal(counters.usage.output, 5);

		// The counters are reused while the file does not change.
		const again = store.sessionUsage("a1");
		assert.equal(again.version, counters.version);

		// A changed file produces a new version and the new usage.
		appendEntries(file, [assistantEntry("a2", "a1", "more", usage(1, 1))]);
		const changed = store.sessionUsage("a1");
		assert.notEqual(changed.version, counters.version);
		assert.equal(changed.usage.input, 11);
		assert.equal(changed.usage.output, 6);
	});

	it("counts the earliest and the latest history of a huge session", () => {
		const cwd = project();
		const store = new AgentStore(cwd, "big-session");
		const record = store.create({ agent: "worker", description: "d", model: "", skills: [], systemPrompt: "p" }, "big");
		const file = store.sessionPath(record.id);

		// The very first record of the session is a "Home" bookmark.
		appendEntries(file, [
			{ type: "label", id: "l1", parentId: null, timestamp: "2024-01-01T00:00:00.000Z", targetId: "a0", label: "Home" },
		]);
		writeLargeSession(file, 170, 120_000, 10, "l1");

		const size = fs.statSync(file).size;
		assert.ok(size > 16 * 1024 * 1024, `expected a session bigger than 16MB, got ${size}`);

		// The first backfill counts the earliest *and* the latest records.
		const counters = store.sessionUsage("big");
		assert.equal(counters.usage.input, 170 * 10);
		assert.equal(counters.usage.output, 170);
		assert.equal(counters.lastAssistantTimestamp, 170);

		// The details expose the complete active branch, "Home" included.
		const entries = store.sessionEntries("big");
		assert.equal(entries.length, 172); // header + label + 170 assistant messages
		const branch = selectActiveBranch(entries);
		assert.equal(branch.length, 171);
		assert.equal(branch[0]!.id, "l1");
		assert.equal((branch[0] as { label?: string }).label, "Home");
		assert.equal(branch[branch.length - 1]!.id, "a169");

		// Appending is counted incrementally and accurately.
		appendEntries(file, [assistantEntry("a170", "a169", "late", usage(5, 5))]);
		const appended = store.sessionUsage("big");
		assert.equal(appended.usage.input, 170 * 10 + 5);
		assert.equal(appended.usage.output, 170 + 5);

		// A reload (a fresh store) reports exactly the same numbers.
		const reloaded = new AgentStore(cwd, "big-session");
		const afterReload = reloaded.sessionUsage("big");
		assert.equal(afterReload.usage.input, 170 * 10 + 5);
		assert.equal(afterReload.usage.output, 170 + 5);
		assert.equal(selectActiveBranch(reloaded.sessionEntries("big")).length, 172);
	});

	it("parses the history only on demand and releases it again", () => {
		const cwd = project();
		const store = new AgentStore(cwd, "viewer-session");
		const record = store.create({ agent: "worker", description: "d", model: "", skills: [], systemPrompt: "p" }, "a1");
		appendEntries(store.sessionPath(record.id), [assistantEntry("a1", null, "hi", usage(4, 2))]);

		// The cheap path does not keep the history in memory.
		store.sessionUsage("a1");
		const entries = store.sessionEntries("a1");
		assert.equal(entries.length, 2); // header + assistant
		assert.equal(entries[1]!.type, "message");

		store.releaseHistories();
		// The counters survive the release.
		assert.equal(store.sessionUsage("a1").usage.input, 4);
		// The history is parsed again on demand.
		assert.equal(store.sessionEntries("a1").length, 2);
	});
});

/* -------------------------------------------------------------------------- */
/*                                  Manager                                   */
/* -------------------------------------------------------------------------- */

describe("SubagentManager viewer data", () => {
	it("reports the tokens of the whole recorded history of an older session", () => {
		const cwd = project();
		const { manager } = managerWithFakeRunner(cwd, "viewer-session");
		manager.create({ agent: "worker", id: "a1", description: "history" });

		const store = new AgentStore(cwd, "viewer-session");
		const file = store.sessionPath("a1");
		appendEntries(file, [
			userEntry("u1", null, "hello"),
			assistantEntry("a1", "u1", "hi", usage(100, 20, 5, 3)),
			assistantEntry("a2", "a1", "again", usage(40, 10)),
		]);

		assert.equal(manager.tokensOf("a1"), 100 + 20 + 5 + 3 + 40 + 10);
		const snapshot = manager.snapshot("a1");
		assert.ok(snapshot);
		assert.deepEqual(snapshot.usage, { input: 140, output: 30, cacheRead: 5, cacheWrite: 3 });
		assert.equal(snapshot.id, "a1");
		assert.equal(snapshot.agent, "worker");
		assert.equal(snapshot.status, "idle");
		assert.equal(snapshot.turns, 0);
		assert.ok(snapshot.entries.length >= 2);
		assert.equal((snapshot.entries[1] as ViewerEntry).type, "message");
	});

	it("keeps the usage after a reload and needs no migration", () => {
		const cwd = project();
		const first = managerWithFakeRunner(cwd, "viewer-session");
		first.manager.create({ agent: "worker", id: "a1", description: "history" });
		const store = new AgentStore(cwd, "viewer-session");
		appendEntries(store.sessionPath("a1"), [assistantEntry("a1", null, "hi", usage(7, 3))]);
		assert.equal(first.manager.tokensOf("a1"), 10);

		// A fresh manager (a reloaded session) backfills the same numbers.
		const second = managerWithFakeRunner(cwd, "viewer-session");
		assert.equal(second.manager.tokensOf("a1"), 10);
		const snapshot = second.manager.snapshot("a1");
		assert.ok(snapshot);
		assert.equal(snapshot.usage.input, 7);
	});

	it("never wakes the agent and never writes while building a snapshot", () => {
		const cwd = project();
		const { manager, starts } = managerWithFakeRunner(cwd, "viewer-session");
		manager.create({ agent: "worker", id: "a1", description: "idle" });

		const store = new AgentStore(cwd, "viewer-session");
		const file = store.sessionPath("a1");
		appendEntries(file, [assistantEntry("a1", null, "hi", usage(7, 3))]);

		const before = fs.readFileSync(file, "utf-8");
		const beforeListing = fs.readdirSync(path.dirname(file)).sort();

		const snapshot = manager.snapshot("a1");
		assert.ok(snapshot);
		assert.equal(snapshot.status, "idle");
		assert.equal(starts.length, 0);
		assert.equal(fs.readFileSync(file, "utf-8"), before);
		assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), beforeListing);
	});

	it("merges the live state of a running agent and removes the committed twin", () => {
		const cwd = project();
		const { manager, starts } = managerWithFakeRunner(cwd, "viewer-session");
		manager.create({ agent: "worker", id: "a1", description: "live", prompt: "go" });

		assert.equal(starts.length, 1);
		const handle = starts[0]!.handle;
		const store = new AgentStore(cwd, "viewer-session");
		const file = store.sessionPath("a1");
		appendEntries(file, [userEntry("u1", null, "go"), assistantEntry("a1", "u1", "working", usage(10, 2))]);

		// The child streams the same assistant message (already committed)
		// and runs a tool that is not finished yet.
		handle.live = {
			revision: 1,
			entries: [
				{
					type: "message",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "working" }],
						usage: usage(10, 2),
						stopReason: "toolUse",
						timestamp: 1,
					},
				},
				{
					type: "message",
					message: {
						role: "toolResult",
						toolCallId: "call-1",
						toolName: "bash",
						content: [{ type: "text", text: "partial output" }],
						isError: false,
						pending: true,
					},
					pending: true,
				},
			],
		};

		const snapshot = manager.snapshot("a1");
		assert.ok(snapshot);
		const texts = snapshot.entries.map((entry) => JSON.stringify(entry));
		assert.equal(texts.filter((text) => text.includes('"working"')).length, 1);
		assert.equal(texts.filter((text) => text.includes("partial output")).length, 1);
		// The committed usage is not counted twice.
		assert.equal(snapshot.usage.input, 10);
		assert.equal(snapshot.usage.output, 2);
		assert.equal(snapshot.status, "running");
	});

	it("reports the in-flight usage of a message that is not committed yet", () => {
		const cwd = project();
		const { manager, starts } = managerWithFakeRunner(cwd, "viewer-session");
		manager.create({ agent: "worker", id: "a1", description: "live", prompt: "go" });

		const handle = starts[0]!.handle;
		handle.live = {
			revision: 1,
			entries: [
				{
					type: "message",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "streaming" }],
						usage: usage(30, 4),
						stopReason: "pending",
						timestamp: 999,
					},
				},
			],
		};

		assert.equal(manager.tokensOf("a1"), 34);
		const snapshot = manager.snapshot("a1");
		assert.ok(snapshot);
		assert.equal(snapshot.usage.input, 30);
		assert.equal(snapshot.usage.output, 4);
	});

	it("keeps the revision stable while nothing changed and bumps it on progress", () => {
		const cwd = project();
		const { manager, starts } = managerWithFakeRunner(cwd, "viewer-session");
		manager.create({ agent: "worker", id: "a1", description: "live", prompt: "go" });
		const handle = starts[0]!.handle;

		handle.live = { revision: 1, entries: [] };
		const first = manager.snapshot("a1");
		assert.ok(first);
		const second = manager.snapshot("a1");
		assert.ok(second);
		assert.equal(second.revision, first.revision);
		assert.equal(second, first);

		handle.live = {
			revision: 2,
			entries: [
				{
					type: "message",
					message: { role: "assistant", content: [{ type: "text", text: "more" }], usage: usage(1, 1) },
				},
			],
		};
		const third = manager.snapshot("a1");
		assert.ok(third);
		assert.ok(third.revision > first.revision);
		assert.equal(third.entries.length, 1);
	});

	it("returns undefined for an unknown instance", () => {
		const cwd = project();
		const { manager } = managerWithFakeRunner(cwd, "viewer-session");
		assert.equal(manager.snapshot("nope"), undefined);
		assert.equal(manager.tokensOf("nope"), 0);
	});

	it("releases the resident history and rebuilds it on demand", () => {
		const cwd = project();
		const { manager } = managerWithFakeRunner(cwd, "viewer-session");
		manager.create({ agent: "worker", id: "a1", description: "idle" });
		const store = new AgentStore(cwd, "viewer-session");
		appendEntries(store.sessionPath("a1"), [assistantEntry("a1", null, "hi", usage(9, 1))]);

		const before = manager.snapshot("a1");
		assert.ok(before);
		assert.equal(before.entries.length, 1);
		assert.equal(before.usage.input, 9);

		manager.releaseViewerData();

		// The counters survive, the history is parsed again.
		assert.equal(manager.tokensOf("a1"), 10);
		const after = manager.snapshot("a1");
		assert.ok(after);
		assert.equal(after.entries.length, 1);
		assert.equal(after.usage.input, 9);
	});
});

/* -------------------------------------------------------------------------- */
/*                                Runner live state                           */
/* -------------------------------------------------------------------------- */

describe("runner live state", () => {
	it("follows the streamed assistant message and the running tool", async () => {
		const cwd = project();
		const bin = fs.mkdtempSync(path.join(os.tmpdir(), "pisquad-viewer-bin-"));
		roots.push(bin);
		const script = path.join(bin, "fake-pi.mjs");
		fs.writeFileSync(script, FAKE_PI_SOURCE, "utf-8");
		const shim = path.join(bin, "pi");
		fs.writeFileSync(shim, `#!/usr/bin/env bash\nexec node "${script}" "$@"\n`, "utf-8");
		fs.chmodSync(shim, 0o755);

		const previousPath = process.env.PATH;
		process.env.PATH = `${bin}:${previousPath ?? ""}`;

		const sessionPath = path.join(cwd, "session.jsonl");
		fs.writeFileSync(sessionPath, "", "utf-8");

		const handle = startRun(
			{
				agent: {
					id: "a1",
					agent: "worker",
					description: "live",
					model: "",
					skills: [],
					systemPrompt: "be brief",
					turns: 0,
					context: "",
				},
				cwd,
				sessionPath,
				skillPaths: [],
				initial: { type: "steer", text: "go" },
			},
			{
				onSettled: () => undefined,
				onError: () => undefined,
				onSuspended: () => undefined,
				onTurn: () => undefined,
				onPeer: async () => "ok",
			},
		);

		try {
			const first = await waitFor(() => {
				const live = handle.liveState?.();
				if (!live) return undefined;
				const text = assistantText(live.entries[0]);
				return text === "hello " ? live : undefined;
			});
			assert.equal(first.entries.length, 1);
			assert.equal(assistantText(first.entries[0]), "hello ");

			const second = await waitFor(() => {
				const live = handle.liveState?.();
				if (!live) return undefined;
				return assistantText(live.entries[0]) === "hello world" ? live : undefined;
			});
			assert.ok(second.revision > first.revision);
			assert.equal(assistantText(second.entries[0]), "hello world");

			const third = await waitFor(() => {
				const live = handle.liveState?.();
				if (!live || live.entries.length < 2) return undefined;
				const tool = live.entries[1]!.message as { role?: string; pending?: boolean; content?: unknown };
				if (tool.role !== "toolResult") return undefined;
				if (!Array.isArray(tool.content) || tool.content.length === 0) return undefined;
				return live;
			});
			assert.ok(third.revision > second.revision);

			const tool = third.entries[1]!.message as { role?: string; pending?: boolean; toolName?: string; content?: unknown };
			assert.equal(tool.role, "toolResult");
			assert.equal(tool.toolName, "bash");
			assert.equal(tool.pending, true);
			assert.deepEqual(tool.content, [{ type: "text", text: "partial line" }]);

			// The tool call of the streamed assistant message is native-like.
			const assistant = third.entries[0]!.message as { content?: unknown };
			assert.ok(Array.isArray(assistant.content));
			const call = (assistant.content as Array<{ type?: string }>).find((block) => block.type === "toolCall");
			assert.ok(call);

			// A huge tool output does not pile up in the live state.
			const fourth = await waitFor(() => {
				const live = handle.liveState?.();
				if (!live || live.entries.length < 2) return undefined;
				const message = live.entries[1]!.message as { content?: unknown };
				const blocks = Array.isArray(message.content) ? message.content : [];
				const text = blocks.map((block) => (block as { text?: string }).text ?? "").join("");
				return text.length > 1000 ? live : undefined;
			});
			const output = fourth.entries[1]!.message as { content?: unknown };
			const text = (output.content as Array<{ text?: string }>).map((block) => block.text ?? "").join("");
			assert.ok(text.length <= 33_000, `the live tool output must stay bounded, got ${text.length}`);
			assert.match(text, /truncated/);
		} finally {
			handle.stop();
			process.env.PATH = previousPath;
		}
	});
});
