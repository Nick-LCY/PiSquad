/**
 * Contract tests for the `endTurn` parameter of the peer send tool.
 *
 * `endTurn` is the only way a subagent ends its turn without paying
 * for another model call. The contract:
 *
 *   - default (omitted or false): the message is only delivered, the
 *     turn continues exactly as before
 *   - true and the send succeeded: the turn ends right after the tool
 *     result is recorded - no further model call, no text of the
 *     sender, and the result stays in the history
 *   - true and the send failed: nothing ends, the error text of the
 *     parent stays untouched and the later turns are unaffected
 *
 * Pi ends a run after a tool batch only when *every* result of the
 * batch asks for it (`terminate`). A batch that shares the turn with
 * another tool would continue with another model call, so the turn
 * boundary ends the run in that case.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import subagentExtension from "../../.pi/extensions/subagent/index.ts";

type PeerTool = {
	description?: string;
	execute: (...args: any[]) => Promise<any>;
};

function fakePi() {
	const tools = new Map<string, PeerTool>();
	const events = new Map<string, (...args: any[]) => unknown>();
	const entries: Array<{ customType: string; data?: unknown }> = [];
	const pi = {
		registerTool(tool: any) { tools.set(tool.name, tool); },
		registerCommand() {},
		on(name: string, callback: (...args: any[]) => unknown) { events.set(name, callback); },
		appendEntry(customType: string, data?: unknown) { entries.push({ customType, data }); },
		sendMessage() {},
	};
	return { pi: pi as unknown as ExtensionAPI, tools, events, entries };
}

/** Register the peer tools of a child process. */
function registerAsChild(pi: ExtensionAPI, childId = "child-a"): void {
	const old = process.env.PISQUAD_CHILD_ID;
	process.env.PISQUAD_CHILD_ID = childId;
	try { subagentExtension(pi); } finally {
		if (old === undefined) delete process.env.PISQUAD_CHILD_ID;
		else process.env.PISQUAD_CHILD_ID = old;
	}
}

/**
 * Answer every peer request with the given reply.
 *
 * The peer tools talk to the parent over the child IPC channel, so the
 * fake parent answers by emitting the response message the tool waits
 * for. The original `process.send` / `process.connected` are restored
 * afterwards.
 */
function withFakeParent(reply: string, run: () => Promise<void>): Promise<void> {
	const originalSend = (process as any).send;
	const originalConnected = (process as any).connected;
	(process as any).send = (message: any, callback?: (error: Error | null) => void) => {
		queueMicrotask(() => {
			// `emit` has no typed "message" overload outside a child process.
			(process as any).emit("message", {
				type: "pisquad_peer_response",
				requestId: message.requestId,
				result: reply,
			});
		});
		callback?.(null);
		return true;
	};
	(process as any).connected = true;
	return run().finally(() => {
		(process as any).send = originalSend;
		(process as any).connected = originalConnected;
	});
}

/** Build the assistant message of a turn with the given tool calls. */
function assistantMessage(...calls: Array<{ id: string; name: string }>) {
	return {
		role: "assistant",
		content: calls.map((call) => ({ type: "toolCall", id: call.id, name: call.name, arguments: {} })),
	};
}

/**
 * Run the turn boundary of the child and report whether it ended the
 * run.
 */
async function runTurnEnd(
	events: Map<string, (...args: any[]) => unknown>,
	message: unknown,
	options: { toolError?: boolean; pending?: boolean; aborted?: boolean } = {},
): Promise<{ aborted: boolean }> {
	const state = { aborted: false };
	const handler = events.get("turn_end");
	assert.ok(handler, "the child registers a turn_end handler");
	await handler(
		{ message, toolResults: [{ isError: options.toolError === true }] },
		{
			abort: () => { state.aborted = true; },
			signal: options.aborted ? AbortSignal.abort() : undefined,
			hasPendingMessages: () => options.pending === true,
		},
	);
	return state;
}

const OK_REPLY = "ok: message queued for agent worker (status: running)";
const FAIL_REPLY = 'error: unknown agent "missing"';

describe("agent_send endTurn", () => {
	it("offers endTurn as an optional boolean", () => {
		const fake = fakePi();
		registerAsChild(fake.pi);
		const tool = fake.tools.get("agent_send") as any;
		assert.ok(tool, "agent_send is registered inside a child");
		const schema = tool.parameters;
		assert.equal(schema.properties.endTurn?.type, "boolean", "endTurn is a boolean");
		assert.deepEqual(schema.required, ["id", "message"], "endTurn stays optional");
		fake.events.get("session_shutdown")?.();
	});

	it("ends the turn after a successful send when endTurn is true", async () => {
		const fake = fakePi();
		registerAsChild(fake.pi);
		const tool = fake.tools.get("agent_send");
		assert.ok(tool, "agent_send is registered inside a child");

		await withFakeParent(OK_REPLY, async () => {
			const result = await tool.execute(
				"call-1",
				{ id: "worker", message: "please review", endTurn: true },
				undefined,
				undefined,
				{},
			);
			assert.equal(result.terminate, true, "the tool asks Pi to end the turn after the batch");
			assert.equal(result.details?.endTurn, true, "the result carries the marker for the parent");
			const text = result.content[0].text as string;
			assert.match(text, /^ok: message queued for agent worker \(status: running\)/, "the ok line is kept");
			assert.ok(!result.isError, "a successful send is not an error");
		});
		await fake.events.get("session_shutdown")?.();
	});

	it("keeps the turn when endTurn is omitted", async () => {
		const fake = fakePi();
		registerAsChild(fake.pi);
		const tool = fake.tools.get("agent_send");
		assert.ok(tool, "agent_send is registered inside a child");

		await withFakeParent(OK_REPLY, async () => {
			const result = await tool.execute(
				"call-1",
				{ id: "worker", message: "please review" },
				undefined,
				undefined,
				{},
			);
			assert.equal(result.terminate, undefined, "the turn continues without endTurn");
			assert.equal(result.details?.endTurn, undefined, "no marker without endTurn");
			assert.equal(result.content[0].text, OK_REPLY, "the result is the answer of the parent");
		});
		await fake.events.get("session_shutdown")?.();
	});

	it("keeps the turn when endTurn is false", async () => {
		const fake = fakePi();
		registerAsChild(fake.pi);
		const tool = fake.tools.get("agent_send");
		assert.ok(tool, "agent_send is registered inside a child");

		await withFakeParent(OK_REPLY, async () => {
			const result = await tool.execute(
				"call-1",
				{ id: "worker", message: "please review", endTurn: false },
				undefined,
				undefined,
				{},
			);
			assert.equal(result.terminate, undefined, "the turn continues with endTurn false");
			assert.equal(result.content[0].text, OK_REPLY, "the result is the answer of the parent");
		});
		await fake.events.get("session_shutdown")?.();
	});

	it("never ends the turn when the send failed", async () => {
		const fake = fakePi();
		registerAsChild(fake.pi);
		const tool = fake.tools.get("agent_send");
		assert.ok(tool, "agent_send is registered inside a child");

		await withFakeParent(FAIL_REPLY, async () => {
			const result = await tool.execute(
				"call-1",
				{ id: "missing", message: "hello", endTurn: true },
				undefined,
				undefined,
				{},
			);
			assert.equal(result.terminate, undefined, "a failed send does not end the turn");
			assert.equal(result.details?.endTurn, undefined, "a failed send leaves no marker");
			assert.equal(result.content[0].text, FAIL_REPLY, "the error text of the parent is untouched");
		});
		await fake.events.get("session_shutdown")?.();
	});

	it("lets Pi end the run when the batch holds nothing but the send", async () => {
		const fake = fakePi();
		registerAsChild(fake.pi);
		const tool = fake.tools.get("agent_send");
		assert.ok(tool, "agent_send is registered inside a child");

		await withFakeParent(OK_REPLY, async () => {
			await tool.execute(
				"call-1",
				{ id: "worker", message: "please review", endTurn: true },
				undefined,
				undefined,
				{},
			);
		});
		const outcome = await runTurnEnd(fake.events, assistantMessage({ id: "call-1", name: "agent_send" }));
		assert.equal(outcome.aborted, false, "Pi ends the run by itself, no abort is needed");
		await fake.events.get("session_shutdown")?.();
	});

	it("ends the run at the turn boundary when the batch holds another tool", async () => {
		const fake = fakePi();
		registerAsChild(fake.pi);
		const tool = fake.tools.get("agent_send");
		assert.ok(tool, "agent_send is registered inside a child");

		await withFakeParent(OK_REPLY, async () => {
			await tool.execute(
				"call-1",
				{ id: "worker", message: "please review", endTurn: true },
				undefined,
				undefined,
				{},
			);
		});
		const outcome = await runTurnEnd(
			fake.events,
			assistantMessage({ id: "call-1", name: "agent_send" }, { id: "call-2", name: "read" }),
		);
		assert.equal(outcome.aborted, true, "the run ends instead of calling the model again");
		assert.equal(fake.entries[0]?.customType, "pisquad_end_turn", "the runner gets explicit evidence of its own abort");
		await fake.events.get("session_shutdown")?.();
	});

	it("does not end the run when the send of the turn failed", async () => {
		const fake = fakePi();
		registerAsChild(fake.pi);
		const tool = fake.tools.get("agent_send");
		assert.ok(tool, "agent_send is registered inside a child");

		await withFakeParent(FAIL_REPLY, async () => {
			await tool.execute(
				"call-1",
				{ id: "missing", message: "hello", endTurn: true },
				undefined,
				undefined,
				{},
			);
		});
		const outcome = await runTurnEnd(fake.events, assistantMessage({ id: "call-1", name: "agent_send" }));
		assert.equal(outcome.aborted, false, "a failed send leaves the turn alone");
		await fake.events.get("session_shutdown")?.();
	});

	it("keeps the turn when a sibling tool failed", async () => {
		const fake = fakePi();
		registerAsChild(fake.pi);
		const tool = fake.tools.get("agent_send");
		assert.ok(tool, "agent_send is registered inside a child");

		await withFakeParent(OK_REPLY, async () => {
			await tool.execute(
				"call-1",
				{ id: "worker", message: "please review", endTurn: true },
				undefined,
				undefined,
				{},
			);
		});
		const outcome = await runTurnEnd(
			fake.events,
			assistantMessage({ id: "call-1", name: "agent_send" }, { id: "call-2", name: "read" }),
			{ toolError: true },
		);
		assert.equal(outcome.aborted, false, "the model gets a chance to handle sibling errors");
		await fake.events.get("session_shutdown")?.();
	});

	it("keeps the turn when a message is queued for the child", async () => {
		const fake = fakePi();
		registerAsChild(fake.pi);
		const tool = fake.tools.get("agent_send");
		assert.ok(tool, "agent_send is registered inside a child");

		await withFakeParent(OK_REPLY, async () => {
			await tool.execute(
				"call-1",
				{ id: "worker", message: "please review", endTurn: true },
				undefined,
				undefined,
				{},
			);
		});
		const outcome = await runTurnEnd(
			fake.events,
			assistantMessage({ id: "call-1", name: "agent_send" }, { id: "call-2", name: "read" }),
			{ pending: true },
		);
		assert.equal(outcome.aborted, false, "queued messages take precedence over the handover");
		await fake.events.get("session_shutdown")?.();
	});

	it("keeps the turn when an external abort already started", async () => {
		const fake = fakePi();
		registerAsChild(fake.pi);
		const tool = fake.tools.get("agent_send");
		assert.ok(tool, "agent_send is registered inside a child");

		await withFakeParent(OK_REPLY, async () => {
			await tool.execute(
				"call-1",
				{ id: "worker", message: "please review", endTurn: true },
				undefined,
				undefined,
				{},
			);
		});
		const outcome = await runTurnEnd(
			fake.events,
			assistantMessage({ id: "call-1", name: "agent_send" }, { id: "call-2", name: "read" }),
			{ aborted: true },
		);
		assert.equal(outcome.aborted, false, "the extension does not claim an external abort as its own");
		await fake.events.get("session_shutdown")?.();
	});

	it("does not end a turn without a send", async () => {
		const fake = fakePi();
		registerAsChild(fake.pi);
		const outcome = await runTurnEnd(fake.events, assistantMessage({ id: "call-1", name: "read" }));
		assert.equal(outcome.aborted, false, "a turn without a send runs on");
		await fake.events.get("session_shutdown")?.();
	});
});
