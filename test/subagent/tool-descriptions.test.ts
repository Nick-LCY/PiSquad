/**
 * Contract tests for the tool descriptions of the subagent extension.
 *
 * The descriptions are the only channel through which the model learns
 * *when* to stop working and *when* to keep working: the runtime hands
 * a finished subagent back as a follow-up message, so a description that
 * suggests waiting would make the main agent sleep or poll forever.
 *
 * The main side is kept free of the peer implementation: the main agent
 * must not learn how a message reaches another subagent, neither from a
 * tool description nor from the workflow skill. The capability itself
 * (subagents can find and talk to each other) stays - only the tool
 * names are hidden.
 *
 * The assertions are semantic anchors (regex on functional phrases), not
 * byte-level snapshots: they pin the contract the model has to read, and
 * they keep failing when a description drops one of its parts.
 *
 * Coverage:
 *   - subagent_create / subagent_prompt: replies arrive automatically,
 *     the agent keeps working meanwhile, the turn ends when no work is
 *     left, and sleeping/polling is forbidden
 *   - subagent_query: a purposeful inspection, never a waiting loop
 *   - agent_send (peer tool): endTurn decides whether the turn ends, a
 *     turn that only hands work over leaves the final text empty, no
 *     confirmation/summary/silence marker, and a failed send must not
 *     affect later turns
 *   - the main side names no peer tool, in the tool descriptions or in
 *     the two workflow skill documents
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import subagentExtension, { CHILD_ID_ENV } from "../../.pi/extensions/subagent/index.ts";

/** Root of the repository (the test lives in `<repo>/test/subagent`). */
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function fakePi() {
	const tools = new Map<string, { description?: string }>();
	const events = new Map<string, (...args: any[]) => unknown>();
	const pi = {
		registerTool(tool: any) { tools.set(tool.name, tool); },
		registerCommand() {},
		on(name: string, callback: (...args: any[]) => unknown) { events.set(name, callback); },
		sendMessage() {},
	};
	return { pi: pi as unknown as ExtensionAPI, tools, events };
}

function registerAsMain(pi: ExtensionAPI): void {
	const childId = process.env[CHILD_ID_ENV];
	delete process.env[CHILD_ID_ENV];
	try { subagentExtension(pi); } finally {
		if (childId !== undefined) process.env[CHILD_ID_ENV] = childId;
	}
}

function registerAsChild(pi: ExtensionAPI, childId = "child-a"): void {
	const old = process.env[CHILD_ID_ENV];
	process.env[CHILD_ID_ENV] = childId;
	try { subagentExtension(pi); } finally {
		if (old === undefined) delete process.env[CHILD_ID_ENV];
		else process.env[CHILD_ID_ENV] = old;
	}
}

function descriptionOf(tools: Map<string, { description?: string }>, name: string): string {
	const tool = tools.get(name);
	assert.ok(tool, `tool ${name} was registered`);
	return tool.description ?? "";
}

describe("subagent tool descriptions", () => {
	it("tells the main agent that replies arrive on their own and that waiting is forbidden", () => {
		const fake = fakePi();
		registerAsMain(fake.pi);

		for (const name of ["subagent_create", "subagent_prompt"]) {
			const description = descriptionOf(fake.tools, name);
			assert.match(description, /reply that carries content reaches you automatically/i, `${name} must promise an automatic notification`);
			assert.match(description, /keep working on your own task/i, `${name} must tell the agent to continue working meanwhile`);
			assert.match(description, /end your turn/i, `${name} must tell the agent to end the turn when no work is left`);
			assert.match(description, /next message .* wakes you up/i, `${name} must explain that a later message wakes the agent up`);
			assert.match(description, /never sleep or poll/i, `${name} must forbid sleeping and polling`);
		}
	});

	it("restricts subagent_query to purposeful inspection instead of polling", () => {
		const fake = fakePi();
		registerAsMain(fake.pi);

		const description = descriptionOf(fake.tools, "subagent_query");
		assert.match(description, /specific purpose only/i);
		assert.match(description, /inspect progress/i);
		assert.match(description, /diagnose a problem/i);
		assert.match(description, /read the transcript/i);
		assert.match(description, /never poll it in a loop/i);
	});

	it("makes the peer agent_send offer endTurn and keep a handover silent", () => {
		const fake = fakePi();
		registerAsChild(fake.pi);

		const description = descriptionOf(fake.tools, "agent_send");
		assert.match(description, /endturn is optional and defaults to false/i);
		assert.match(description, /you keep this turn/i);
		assert.match(description, /with endturn true/i);
		assert.match(description, /when the whole tool batch succeeds and no message is queued/i);
		assert.match(description, /a failed sibling tool/i);
		assert.match(description, /a queued message keeps the turn alive/i);
		assert.match(description, /no further model call runs/i);
		assert.match(description, /none of your text reaches the main session/i);
		assert.match(description, /ends with no text at all/i);
		assert.match(description, /no confirmation/i);
		assert.match(description, /summary/i);
		assert.match(description, /silent marker/i);
		assert.match(description, /non-empty final text is reported to the main session/i);
		assert.match(description, /if the send fails, handle the failure and carry on/i);
		assert.match(description, /must not affect your later turns/i);
		// The old wording forced every send to end the turn. That is a
		// choice now, so the unconditional instruction must be gone.
		assert.doesNotMatch(description, /end your turn right away/i);
		assert.doesNotMatch(description, /last action of your turn/i);

		// The peer tools attach to the child IPC channel: close them again.
		fake.events.get("session_shutdown")?.();
	});

	it("keeps the peer delivery mechanics out of the main-side descriptions", () => {
		const fake = fakePi();
		registerAsMain(fake.pi);

		for (const name of ["subagent_create", "subagent_prompt", "subagent_query", "subagent_manage"]) {
			const description = descriptionOf(fake.tools, name);
			assert.doesNotMatch(description, /from other subagents/i, `${name} must not describe how peer messages are routed`);
			assert.doesNotMatch(description, /always steer/i, `${name} must not describe how peer messages are routed`);
			assert.doesNotMatch(description, /\bagent_list\b/, `${name} must not name the peer tools`);
			assert.doesNotMatch(description, /\bagent_send\b/, `${name} must not name the peer tools`);
		}
	});

	it("keeps the peer tool names out of the workflow skill but keeps the capability", () => {
		for (const file of [".pi/skills/workflow/SKILL.md", ".pi/skills/workflow/orchestration.md"]) {
			const content = fs.readFileSync(path.join(repoRoot, file), "utf-8");
			assert.doesNotMatch(content, /\bagent_list\b/, `${file} must not name the peer tools`);
			assert.doesNotMatch(content, /\bagent_send\b/, `${file} must not name the peer tools`);
			assert.match(content, /互相发现并直接沟通/, `${file} must keep the peer-to-peer capability`);
		}
	});
});
