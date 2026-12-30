/**
 * Transcript surface of the current subagent runtime.
 *
 * The runtime used to expose a single `subagent` tool that dispatched
 * single / parallel / chain runs and rendered a post-mortem transcript
 * out of the *parent* session file (`PI_SESSION_FILE`). That dispatcher
 * is gone: every instance owns a native pi session file and the
 * transcript is read from there through `subagent_query`.
 *
 * What this file covers
 * ----------------------
 *   - `subagent_query` with action `transcript` needs an id and
 *     reports a clear error for an unknown instance;
 *   - an instance that never ran says so instead of returning noise;
 *   - the transcript is rendered from the *instance* session file and
 *     ignores the legacy parent-session file of the retired dispatcher;
 *   - the `lines` parameter is honoured (default 10, hard cap 50);
 *   - the query schema knows exactly two actions and carries none of
 *     the parameters of the retired dispatcher.
 *
 * Style
 * -----
 * `node:test` + `node:assert/strict`, like the rest of the subagent
 * suite. The extension is registered against a fake `pi`, so the tool
 * boundary is exercised end to end without a real pi process.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import subagentExtension from "../../.pi/extensions/subagent/index.ts";
import { AgentStore } from "../../.pi/extensions/subagent/store.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A temp project with one agent template. */
function project(): string {
	const cwd = mkdtempSync(join(tmpdir(), "pisquad-transcript-"));
	roots.push(cwd);
	mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
	writeFileSync(
		join(cwd, ".pi", "agents", "worker.md"),
		"---\nname: worker\ndescription: test worker\n---\nDo the work.\n",
	);
	return cwd;
}

/** A fake `pi` that records the registered tools and the events. */
function fakePi() {
	const tools = new Map<string, { description?: string; parameters?: unknown; execute: (...args: any[]) => Promise<any> }>();
	const events = new Map<string, (...args: any[]) => unknown>();
	const pi = {
		registerTool(tool: any) {
			tools.set(tool.name, tool);
		},
		on(name: string, callback: (...args: any[]) => unknown) {
			events.set(name, callback);
		},
		sendMessage() {},
	};
	return { pi: pi as unknown as ExtensionAPI, tools, events };
}

function context(cwd: string, sessionId: string): ExtensionToolContext {
	return { cwd, sessionManager: { getSessionId: () => sessionId } } as unknown as ExtensionToolContext;
}

function registerAsMain(pi: ExtensionAPI): void {
	const childId = process.env.PISQUAD_CHILD_ID;
	delete process.env.PISQUAD_CHILD_ID;
	try {
		subagentExtension(pi);
	} finally {
		if (childId !== undefined) process.env.PISQUAD_CHILD_ID = childId;
	}
}

async function call(fake: ReturnType<typeof fakePi>, name: string, params: unknown, ctx: ExtensionToolContext) {
	const tool = fake.tools.get(name);
	assert.ok(tool, `tool ${name} was registered`);
	return tool.execute("test-call", params, undefined, undefined, ctx);
}

/** Write the session file of one instance. */
function seedSession(cwd: string, sessionId: string, id: string, lines: string[]): string {
	const store = new AgentStore(cwd, sessionId);
	const file = store.sessionPath(id);
	writeFileSync(file, `${lines.join("\n")}\n`, "utf-8");
	return file;
}

/** One rendered user message. */
function userMessage(index: number): string {
	return JSON.stringify({
		type: "message",
		id: `m${index}`,
		message: { role: "user", content: [{ type: "text", text: `line-${index}` }] },
	});
}

describe("subagent_query · transcript", () => {
	it("needs an id and reports an unknown instance", async () => {
		const cwd = project();
		const fake = fakePi();
		registerAsMain(fake.pi);
		const ctx = context(cwd, "transcript-errors");

		const missing = await call(fake, "subagent_query", { action: "transcript" }, ctx);
		assert.equal(missing.isError, true);
		assert.match(missing.content[0].text, /requires the id of an agent/);

		const unknown = await call(fake, "subagent_query", { action: "transcript", id: "nope" }, ctx);
		assert.equal(unknown.isError, true);
		assert.match(unknown.content[0].text, /unknown agent "nope"/);

		await fake.events.get("session_shutdown")?.();
	});

	it("says so when the instance has no transcript yet", async () => {
		const cwd = project();
		const fake = fakePi();
		registerAsMain(fake.pi);
		const ctx = context(cwd, "transcript-empty");

		const created = await call(fake, "subagent_create", { agent: "worker", description: "reader" }, ctx);
		assert.equal(created.isError, undefined);
		const id = created.details.id as string;

		const result = await call(fake, "subagent_query", { action: "transcript", id }, ctx);
		assert.equal(result.isError, undefined);
		assert.match(result.content[0].text, /No transcript recorded for agent/);

		await fake.events.get("session_shutdown")?.();
	});

	it("renders the tail of the instance session file and ignores the legacy parent session file", async () => {
		const cwd = project();
		const fake = fakePi();
		registerAsMain(fake.pi);
		const ctx = context(cwd, "transcript-render");

		const created = await call(fake, "subagent_create", { agent: "worker", description: "reader" }, ctx);
		const id = created.details.id as string;
		seedSession(cwd, "transcript-render", id, [
			JSON.stringify({ type: "session", version: 3, id: "sub-1", timestamp: "2026-01-01T00:00:00.000Z", cwd }),
			userMessage(1),
			JSON.stringify({
				type: "message",
				id: "m2",
				message: {
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "private reasoning" },
						{ type: "text", text: "on it" },
					],
				},
			}),
		]);

		// The retired dispatcher read the *parent* session file. That
		// source must not influence the transcript any more.
		const legacyParent = join(cwd, "parent-session.jsonl");
		writeFileSync(legacyParent, `${userMessage(99)}\n`, "utf-8");
		const previous = process.env.PI_SESSION_FILE;
		process.env.PI_SESSION_FILE = legacyParent;
		try {
			const result = await call(fake, "subagent_query", { action: "transcript", id }, ctx);
			const text = result.content[0].text as string;
			assert.match(text, /User: line-1/);
			assert.match(text, /Assistant: on it/);
			assert.doesNotMatch(text, /private reasoning/);
			assert.doesNotMatch(text, /line-99/, "the parent session file must not be read");
		} finally {
			if (previous === undefined) delete process.env.PI_SESSION_FILE;
			else process.env.PI_SESSION_FILE = previous;
		}

		await fake.events.get("session_shutdown")?.();
	});

	it("honours the lines parameter and caps it at 50", async () => {
		const cwd = project();
		const fake = fakePi();
		registerAsMain(fake.pi);
		const ctx = context(cwd, "transcript-lines");

		const created = await call(fake, "subagent_create", { agent: "worker", description: "reader" }, ctx);
		const id = created.details.id as string;
		const messages: string[] = [];
		for (let i = 0; i < 60; i++) messages.push(userMessage(i));
		seedSession(cwd, "transcript-lines", id, messages);

		const defaulted = await call(fake, "subagent_query", { action: "transcript", id }, ctx);
		const defaultLines = (defaulted.content[0].text as string).split("\n");
		assert.equal(defaultLines.length, 10, "the default tail is 10 lines");
		assert.match(defaultLines[0]!, /line-50/);
		assert.match(defaultLines[defaultLines.length - 1]!, /line-59/);

		const capped = await call(fake, "subagent_query", { action: "transcript", id, lines: 500 }, ctx);
		const cappedLines = (capped.content[0].text as string).split("\n");
		assert.equal(cappedLines.length, 50, "the tail is capped at 50 lines");
		assert.match(cappedLines[0]!, /line-10/);

		const two = await call(fake, "subagent_query", { action: "transcript", id, lines: 2 }, ctx);
		assert.equal((two.content[0].text as string).split("\n").length, 2);

		await fake.events.get("session_shutdown")?.();
	});

	it("knows exactly two actions and none of the retired dispatcher parameters", async () => {
		const cwd = project();
		const fake = fakePi();
		registerAsMain(fake.pi);

		const tool = fake.tools.get("subagent_query");
		assert.ok(tool, "subagent_query was registered");
		const schema = JSON.parse(JSON.stringify(tool.parameters)) as {
			properties?: Record<string, unknown>;
			additionalProperties?: boolean;
		};
		assert.deepEqual(
			Object.keys(schema.properties ?? {}).sort(),
			["action", "id", "lines"],
			"the query takes an action, an id and a line count - nothing else",
		);
		assert.equal(schema.additionalProperties, false, "unknown parameters must be rejected");
		const action = JSON.stringify(schema.properties?.action);
		assert.match(action, /"list"/);
		assert.match(action, /"transcript"/);
		assert.doesNotMatch(action, /"chain"/, "the retired chain mode must be gone");
		assert.doesNotMatch(action, /"parallel"/, "the retired parallel mode must be gone");
		assert.doesNotMatch(action, /"tasks"/, "the retired task list must be gone");
		assert.doesNotMatch(action, /"mode"/, "the retired mode switch must be gone");

		await fake.events.get("session_shutdown")?.();
	});
});
