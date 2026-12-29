import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import subagentExtension from "../../.pi/extensions/subagent/index.ts";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function project(): string {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pisquad-panel-command-"));
	roots.push(cwd);
	fs.mkdirSync(path.join(cwd, ".pi", "agents"), { recursive: true });
	fs.writeFileSync(path.join(cwd, ".pi", "agents", "worker.md"), "---\nname: worker\ndescription: test worker\n---\nDo the assigned work.\n");
	return cwd;
}

function fakePi() {
	const tools = new Map<string, unknown>();
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> }>();
	const events = new Map<string, (...args: any[]) => unknown>();
	const pi = {
		registerTool(tool: any) { tools.set(tool.name, tool); },
		registerCommand(name: string, command: any) { commands.set(name, command); },
		on(name: string, callback: (...args: any[]) => unknown) { events.set(name, callback); },
		sendMessage() { throw new Error("panel actions must not send notifications"); },
	};
	return { pi: pi as unknown as ExtensionAPI, tools, commands, events };
}

function toolContext(cwd: string, sessionId: string): ExtensionToolContext {
	return { cwd, sessionManager: { getSessionId: () => sessionId } } as unknown as ExtensionToolContext;
}

function registerAsMain(pi: ExtensionAPI): void {
	const childId = process.env.PISQUAD_CHILD_ID;
	delete process.env.PISQUAD_CHILD_ID;
	try { subagentExtension(pi); } finally {
		if (childId !== undefined) process.env.PISQUAD_CHILD_ID = childId;
	}
}

function fakeUi(cwd: string, sessionId = "panel-session") {
	let component: any;
	let finish!: () => void;
	const theme = new Proxy({}, { get: (_target, key: string) => (...args: any[]) => key === "style" ? args[0] : String(args[1] ?? args[0] ?? "") });
	const ctx = {
		hasUI: true,
		cwd,
		sessionManager: { getSessionId: () => sessionId },
		ui: {
			async custom(factory: (...args: any[]) => unknown) {
				await new Promise<void>((resolve) => {
					finish = resolve;
					component = factory({ requestRender() {}, terminal: { rows: 24 } }, theme, {}, resolve);
				});
			},
		},
	} as unknown as ExtensionCommandContext;
	return { ctx, component: () => component, finish: () => finish() };
}

async function open(fake: ReturnType<typeof fakePi>, cwd: string, sessionId = "panel-session") {
	const ui = fakeUi(cwd, sessionId);
	const command = fake.commands.get("subagents");
	assert.ok(command, "/subagents registered");
	const pending = command.handler("", ui.ctx);
	while (!ui.component()) await new Promise((resolve) => setImmediate(resolve));
	return { ...ui, pending };
}

describe("/subagents command", () => {
	it("registers only in the parent and opens a panel linked to its session manager", async () => {
		const cwd = project();
		const parent = fakePi();
		registerAsMain(parent.pi);
		assert.deepEqual([...parent.tools.keys()].sort(), ["subagent_create", "subagent_manage", "subagent_prompt", "subagent_query"]);
		assert.deepEqual([...parent.commands.keys()], ["subagents"]);

		const child = fakePi();
		const old = process.env.PISQUAD_CHILD_ID;
		process.env.PISQUAD_CHILD_ID = "child-a";
		try { subagentExtension(child.pi); } finally {
			if (old === undefined) delete process.env.PISQUAD_CHILD_ID;
			else process.env.PISQUAD_CHILD_ID = old;
		}
		assert.equal(child.commands.has("subagents"), false);
		assert.deepEqual([...child.tools.keys()], ["agent_list", "agent_send"]);

		const create = parent.tools.get("subagent_create") as any;
		const tctx = toolContext(cwd, "panel-session");
		await create.execute("test", { agent: "worker", id: "idle", description: "keep idle" }, undefined, undefined, tctx);
		const ui = await open(parent, cwd);
		try {
			ui.component().handleInput("\t");
			assert.equal(ui.component().render(80).some((line: string) => line.includes("idle")), true);
		} finally {
			ui.component().handleInput("\u001b");
			await ui.pending;
		}
		await parent.events.get("session_shutdown")?.();
	});

	it("closes the panel on session shutdown", async () => {
		const cwd = project();
		const fake = fakePi();
		registerAsMain(fake.pi);
		const ui = await open(fake, cwd);
		// The session ends while the panel is open: the panel has to close,
		// otherwise the command would hang and the old list could be
		// mounted into the next session.
		await fake.events.get("session_shutdown")?.();
		const closed = await Promise.race([
			ui.pending.then(() => true),
			new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 1000)),
		]);
		assert.equal(closed, true, "the panel must close when the session shuts down");
	});

	it("closes the panel of the previous extension instance on reload", async () => {
		const cwd = project();
		const first = fakePi();
		registerAsMain(first.pi);
		const ui = await open(first, cwd);
		// The extension is reloaded: a new instance registers while the old
		// one is shut down. The panel of the old instance must not survive.
		const second = fakePi();
		registerAsMain(second.pi);
		await first.events.get("session_shutdown")?.();
		const closed = await Promise.race([
			ui.pending.then(() => true),
			new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
		]);
		assert.equal(closed, true, "the panel of the old instance must close");
	});

	it("deletes from the owning session silently and handles a non-UI command", async () => {
		const cwd = project();
		const fake = fakePi();
		registerAsMain(fake.pi);
		const create = fake.tools.get("subagent_create") as any;
		const manage = fake.tools.get("subagent_manage") as any;
		const ctx = toolContext(cwd, "panel-actions");
		await create.execute("test", { agent: "worker", id: "delete-me", description: "panel target" }, undefined, undefined, ctx);
		const ui = await open(fake, cwd, "panel-actions");
		try {
			ui.component().handleInput("\t");
			ui.component().handleInput("D");
			ui.component().handleInput("\t");
			ui.component().handleInput("\r");
			await new Promise((resolve) => setImmediate(resolve));
			assert.match((await manage.execute("test", { action: "resume", id: "delete-me" }, undefined, undefined, ctx)).content[0].text, /unknown agent/);
		} finally {
			ui.finish();
			await ui.pending;
		}

		const nonUi = fakeUi(cwd);
		(nonUi.ctx as any).hasUI = false;
		await fake.commands.get("subagents")!.handler("", nonUi.ctx);
		await fake.events.get("session_shutdown")?.();
	});
});
