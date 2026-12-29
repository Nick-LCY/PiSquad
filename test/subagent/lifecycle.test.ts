import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import subagentExtension from "../../.pi/extensions/subagent/index.ts";
import { SubagentManager, type Delivery, type RunHandle, type RunHooks, type RunOptions } from "../../.pi/extensions/subagent/manager.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function project(): string {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pisquad-lifecycle-"));
	roots.push(cwd);
	fs.mkdirSync(path.join(cwd, ".pi", "agents"), { recursive: true });
	fs.writeFileSync(path.join(cwd, ".pi", "agents", "worker.md"), "---\nname: worker\ndescription: test worker\n---\nDo the assigned work.\n");
	return cwd;
}

function fakePi() {
	const tools = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
	const events = new Map<string, (...args: any[]) => unknown>();
	const sent: any[] = [];
	const pi = {
		registerTool(tool: any) { tools.set(tool.name, tool); },
		on(name: string, callback: (...args: any[]) => unknown) { events.set(name, callback); },
		sendMessage(...args: any[]) { sent.push(args); },
	};
	return { pi: pi as unknown as ExtensionAPI, tools, events, sent };
}

function context(cwd: string, sessionId: string): ExtensionToolContext {
	return { cwd, sessionManager: { getSessionId: () => sessionId } } as unknown as ExtensionToolContext;
}

function registerAsMain(pi: ExtensionAPI): void {
	const childId = process.env.PISQUAD_CHILD_ID;
	delete process.env.PISQUAD_CHILD_ID;
	try { subagentExtension(pi); } finally {
		if (childId !== undefined) process.env.PISQUAD_CHILD_ID = childId;
	}
}

async function call(fake: ReturnType<typeof fakePi>, name: string, params: any, ctx: ExtensionToolContext) {
	const tool = fake.tools.get(name);
	assert.ok(tool, `tool ${name} was registered`);
	return tool.execute("test", params, undefined, undefined, ctx);
}

function runtime(cwd: string, sessionId: string, starts: Array<{ options: RunOptions; hooks: RunHooks; handle: FakeHandle }>, notifications: any[]) {
	return new SubagentManager({
		cwd,
		sessionId,
		notify: (note) => notifications.push(note),
		startRun(options, hooks) {
			const handle = new FakeHandle();
			starts.push({ options, hooks, handle });
			return handle;
		},
	});
}

class FakeHandle implements RunHandle {
	readonly deliveries: Delivery[] = [];
	stopped = false;
	resumes = 0;
	accept = true;
	send(message: Delivery) { this.deliveries.push(message); return this.accept; }
	resume() { this.resumes++; }
	stop() { this.stopped = true; }
	tail() { return "fake tail"; }
}

describe("subagent lifecycle tool surface", () => {
	it("registers four main tools and validates calls using a fake Pi", async () => {
		const cwd = project();
		const fake = fakePi();
		registerAsMain(fake.pi);
		assert.deepEqual([...fake.tools.keys()].sort(), ["subagent_create", "subagent_manage", "subagent_prompt", "subagent_query"]);
		const ctx = context(cwd, "surface-session");

		const created = await call(fake, "subagent_create", { agent: "worker", description: "review" }, ctx);
		assert.equal(created.details.id, "1");
		assert.equal(created.details.status, "idle");
		assert.match((await call(fake, "subagent_query", { action: "list" }, ctx)).content[0].text, /review/);
		assert.match((await call(fake, "subagent_query", { action: "transcript", id: "1" }, ctx)).content[0].text, /No transcript/);
		assert.equal((await call(fake, "subagent_manage", { action: "update", id: "1", description: "updated", skills: [] }, ctx)).isError, undefined);
		assert.equal((await call(fake, "subagent_manage", { action: "update", id: "1", model: "openai/new" }, ctx)).isError, true);
		assert.equal((await call(fake, "subagent_manage", { id: "1" }, ctx)).isError, true);
		assert.equal((await call(fake, "subagent_manage", { action: "resume", id: "missing" }, ctx)).isError, true);
		assert.equal((await call(fake, "subagent_manage", { action: "delete", id: "1" }, ctx)).isError, undefined);
		assert.match((await call(fake, "subagent_query", { action: "list" }, ctx)).content[0].text, /No subagents/);
		await fake.events.get("session_shutdown")?.();
	});

	it("isolates records by session and working directory", async () => {
		const cwdA = project();
		const cwdB = project();
		const fake = fakePi();
		registerAsMain(fake.pi);
		await call(fake, "subagent_create", { agent: "worker", id: "same", description: "A" }, context(cwdA, "session-a"));
		await call(fake, "subagent_create", { agent: "worker", id: "same", description: "B" }, context(cwdA, "session-b"));
		await call(fake, "subagent_create", { agent: "worker", id: "same", description: "C" }, context(cwdB, "session-a"));
		for (const ctx of [context(cwdA, "session-a"), context(cwdA, "session-b"), context(cwdB, "session-a")]) {
			assert.match((await call(fake, "subagent_query", { action: "list" }, ctx)).content[0].text, /same/);
		}
		assert.equal((await call(fake, "subagent_create", { agent: "worker", id: "same", description: "duplicate" }, context(cwdA, "session-a"))).isError, true);
		await fake.events.get("session_shutdown")?.();
	});
});

describe("subagent manager lifecycle", () => {
	it("enforces peer identity and never routes a peer send to the parent", async () => {
		const starts: Parameters<typeof runtime>[2] = [];
		const notifications: any[] = [];
		const manager = runtime(project(), "peer-session", starts, notifications);
		manager.create({ agent: "worker", id: "sender", description: "sender", prompt: "go" });
		const source = starts[0]!;
		assert.match(await source.hooks.onPeer({ action: "send", id: "User", message: "private" }), /unknown agent/);
		manager.create({ agent: "worker", id: "User", description: "literal peer" });
		assert.match(await source.hooks.onPeer({ action: "send", id: "User", message: "peer message" }), /queued/);
		assert.deepEqual(starts[1]!.options.initial, { type: "peer", text: "peer message", from: "sender" });
		assert.match(await source.hooks.onPeer({ action: "send", id: "missing", message: "x" }), /unknown agent/);
		assert.match(await source.hooks.onPeer({ action: "list" }), /User \(worker\)/);
		assert.doesNotMatch(await source.hooks.onPeer({ action: "list" }), /sender|status/);
		assert.equal(notifications.length, 0);
	});

	it("queues steer and follow_up while suspended, requeues at settlement, and runs one handle per instance", () => {
		const starts: Parameters<typeof runtime>[2] = [];
		const notifications: any[] = [];
		const manager = runtime(project(), "queue-session", starts, notifications);
		manager.create({ agent: "worker", id: "a", description: "queue" });
		assert.equal(starts.length, 0, "an idle instance must not start a process");
		manager.prompt("a", "first prompt");
		assert.equal(starts.length, 1, "the first prompt starts exactly one process");
		const first = starts[0]!;
		first.hooks.onTurn("25%/1M");
		first.hooks.onSuspended({ phase: "waiting" });
		manager.prompt("a", "steer while frozen", "steer");
		manager.prompt("a", "follow while frozen", "follow_up");
		assert.deepEqual(first.handle.deliveries, []);
		assert.equal(manager.resume("a").ok, true);
		assert.equal(first.handle.resumes, 1);
		assert.deepEqual(first.handle.deliveries.map((message: Delivery) => message.type), ["steer", "follow_up"]);
		first.handle.accept = false;
		manager.prompt("a", "settlement edge", "follow_up");
		assert.equal(starts.length, 1);
		first.hooks.onSettled("done");
		assert.equal(starts.length, 2);
		assert.equal(starts[1]!.options.initial.text, "settlement edge");
		assert.equal(manager.statusOf("a"), "running");
		assert.equal(manager.get("a")?.turns, 1);
		assert.equal(manager.get("a")?.context, "25%/1M");
		assert.deepEqual(notifications.map((n) => n.kind), ["suspended", "completed"]);
	});

	it("keeps empty finals silent and suppresses callbacks after kill, delete, and shutdown", () => {
		const starts: Parameters<typeof runtime>[2] = [];
		const notifications: any[] = [];
		const manager = runtime(project(), "cleanup-session", starts, notifications);
		manager.create({ agent: "worker", id: "silent", description: "silent", prompt: "go" });
		starts[0]!.hooks.onSettled("  \n ");
		assert.deepEqual(notifications, []);
		manager.create({ agent: "worker", id: "kill", description: "kill", prompt: "go" });
		const killed = starts[1]!;
		assert.equal(manager.kill("kill").ok, true);
		killed.hooks.onError("late error");
		assert.deepEqual(notifications, []);
		manager.create({ agent: "worker", id: "delete", description: "delete", prompt: "go" });
		const deleted = starts[2]!;
		assert.equal(manager.delete("delete").ok, true);
		deleted.hooks.onSettled("late final");
		assert.equal(manager.get("delete"), undefined);
		manager.create({ agent: "worker", id: "shutdown", description: "shutdown", prompt: "go" });
		const shutdown = starts[3]!;
		manager.dispose();
		shutdown.hooks.onSettled("late final");
		assert.equal(killed.handle.stopped, true);
		assert.equal(deleted.handle.stopped, true);
		assert.equal(shutdown.handle.stopped, true);
		assert.deepEqual(notifications, []);
	});

	it("guards panel actions with run keys and keeps manual stop/delete silent", () => {
		const starts: Parameters<typeof runtime>[2] = [];
		const notifications: any[] = [];
		const manager = runtime(project(), "panel-run-key-session", starts, notifications);
		manager.create({ agent: "worker", id: "kill-panel", description: "kill", prompt: "go" });
		const killed = starts[0]!;
		const oldRunKey = manager.runKeyOf("kill-panel");
		assert.equal(manager.killIfRun("kill-panel", oldRunKey! + 1), undefined);
		assert.equal(killed.handle.stopped, false);
		assert.equal(manager.killIfRun("kill-panel", oldRunKey)?.ok, true);
		assert.equal(killed.handle.stopped, true);
		killed.hooks.onSettled("late result");

		manager.create({ agent: "worker", id: "delete-panel", description: "delete", prompt: "go" });
		const deleted = starts[1]!;
		const deleteRunKey = manager.runKeyOf("delete-panel");
		assert.equal(manager.deleteIfRun("delete-panel", deleteRunKey)?.ok, true);
		assert.equal(manager.get("delete-panel"), undefined);
		deleted.hooks.onError("late error");
		assert.deepEqual(notifications, []);
	});

	it("validates create/update and keeps model and cwd immutable", () => {
		const starts: Parameters<typeof runtime>[2] = [];
		const manager = runtime(project(), "validation-session", starts, []);
		assert.equal(manager.create({ agent: "worker", id: "bad id", description: "x" }).ok, false);
		assert.equal(manager.create({ agent: "worker", id: "valid", description: "x", skills: ["missing-skill"] }).ok, false);
		assert.equal(manager.create({ agent: "worker", id: "valid", description: "x", model: "provider/model" }).ok, true);
		assert.equal(manager.update("valid", { description: "" }).ok, false);
		assert.equal(manager.update("valid", { skills: ["missing-skill"] }).ok, false);
		assert.equal(manager.update("valid", { description: "changed", skills: [] }).ok, true);
		assert.equal(manager.get("valid")?.model, "provider/model");
		assert.equal(manager.get("valid")?.description, "changed");
		assert.deepEqual(manager.get("valid")?.skills, []);
	});
});
