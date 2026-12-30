/**
 * Dispatch side of the current subagent runtime.
 *
 * The runtime used to dispatch single / parallel / chain runs through
 * one tool. The dispatch is now four tools (`subagent_create`,
 * `subagent_prompt`, `subagent_query`, `subagent_manage`) around one
 * instance per agent template.
 *
 * What this file covers
 * ----------------------
 *   - the role prompt of the template really reaches the child: the
 *     runtime writes role prompt → common guidance → peer guidance →
 *     bash runtime note into the file it hands to `pi`;
 *   - a template that does not exist is rejected with a message that
 *     names the template and the available ones;
 *   - a template whose frontmatter is unusable is not a template at
 *     all, so it is rejected the same way;
 *   - the dispatched instance reports its final answer back to the
 *     session as a notification.
 *
 * The child is the shared RPC fixture (`_rpc/fake-pi.mjs`), so the
 * whole path - tool → manager → runner → child process - is real.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import subagentExtension from "../../.pi/extensions/subagent/index.ts";
import {
	COMMON_AGENT_GUIDANCE,
	PEER_AGENT_GUIDANCE,
} from "../../.pi/extensions/subagent/prompt.ts";

const fakePiPath = fileURLToPath(new URL("./_rpc/fake-pi.mjs", import.meta.url));

const roots: string[] = [];
const originalPath = process.env.PATH ?? "";

afterEach(() => {
	process.env.PATH = originalPath;
	delete process.env.FAKE_PI_PROMPT_DUMP;
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A temp project with the given agent templates. */
function project(templates: Record<string, string>): string {
	const cwd = mkdtempSync(join(tmpdir(), "pisquad-dispatch-"));
	roots.push(cwd);
	mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
	for (const [name, content] of Object.entries(templates)) {
		writeFileSync(join(cwd, ".pi", "agents", `${name}.md`), content, "utf-8");
	}
	return cwd;
}

/** Put the RPC fixture on the PATH as `pi`. */
function installFakePi(): string {
	const bin = mkdtempSync(join(tmpdir(), "pisquad-dispatch-bin-"));
	roots.push(bin);
	const command = join(bin, "pi");
	writeFileSync(
		command,
		`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakePiPath)} "$@"\n`,
		{ mode: 0o755 },
	);
	chmodSync(command, 0o755);
	process.env.PATH = `${bin}${delimiter}${originalPath}`;
	return bin;
}

/** A fake `pi` that records the registered tools and the notifications. */
function fakePi() {
	const tools = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
	const events = new Map<string, (...args: any[]) => unknown>();
	const messages: any[] = [];
	const pi = {
		registerTool(tool: any) {
			tools.set(tool.name, tool);
		},
		on(name: string, callback: (...args: any[]) => unknown) {
			events.set(name, callback);
		},
		sendMessage(message: any) {
			messages.push(message);
		},
	};
	return { pi: pi as unknown as ExtensionAPI, tools, events, messages };
}

function context(cwd: string, sessionId: string): ExtensionToolContext {
	return { cwd, sessionManager: { getSessionId: () => sessionId } } as unknown as ExtensionToolContext;
}

/** Register the extension as the *main* session. */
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

/** Wait until a notification of the given kind arrived. */
async function waitForNotification(
	fake: ReturnType<typeof fakePi>,
	kind: string,
	timeoutMs = 10_000,
): Promise<any> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const found = fake.messages.find(
			(message) => message?.details?.kind === kind && message?.customType === "subagent",
		);
		if (found) return found;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error(`no ${kind} notification within ${timeoutMs}ms`);
}

describe("subagent dispatch", () => {
	it("hands the role prompt of the template to the child", async () => {
		const cwd = project({
			worker: "---\nname: worker\ndescription: test worker\n---\nROLE-BODY-MARKER: do the work.\n",
		});
		installFakePi();
		const dump = join(cwd, "prompt-dump.md");
		process.env.FAKE_PI_PROMPT_DUMP = dump;

		const fake = fakePi();
		registerAsMain(fake.pi);
		const ctx = context(cwd, "dispatch-prompt");

		const created = await call(
			fake,
			"subagent_create",
			{ agent: "worker", description: "write the report", prompt: "go" },
			ctx,
		);
		assert.equal(created.isError, undefined, `create failed: ${created.content?.[0]?.text}`);
		assert.equal(created.details.status, "running");

		const notification = await waitForNotification(fake, "completed");
		assert.match(notification.content, /answer:go/, "the final answer must reach the session");

		assert.ok(existsSync(dump), "the child did not receive a system prompt file");
		const written = readFileSync(dump, "utf-8");
		assert.match(written, /ROLE-BODY-MARKER/, "the role prompt of the template must reach the child");
		assert.ok(written.includes(COMMON_AGENT_GUIDANCE), "the common guidance must reach the child");
		assert.ok(written.includes(PEER_AGENT_GUIDANCE), "the peer guidance must reach the child");
		assert.match(written, /Runtime note: bash uses a default timeout/, "the bash note must reach the child");
		assert.ok(
			written.indexOf("ROLE-BODY-MARKER") < written.indexOf(COMMON_AGENT_GUIDANCE),
			"the role prompt must stay the first part of the child prompt",
		);

		await fake.events.get("session_shutdown")?.();
	});

	it("rejects an unknown template and names the available ones", async () => {
		const cwd = project({
			worker: "---\nname: worker\ndescription: test worker\n---\nDo the work.\n",
		});
		const fake = fakePi();
		registerAsMain(fake.pi);
		const ctx = context(cwd, "dispatch-unknown");

		const result = await call(
			fake,
			"subagent_create",
			{ agent: "ghost", description: "does not exist" },
			ctx,
		);
		assert.equal(result.isError, true);
		const text = result.content[0].text as string;
		assert.match(text, /unknown agent template "ghost"/);
		assert.match(text, /worker/, "the error must list the available templates");

		await fake.events.get("session_shutdown")?.();
	});

	it("treats a template without a usable frontmatter as unknown", async () => {
		const cwd = project({
			"no-name": "---\ndescription: a template without a name\n---\nBody.\n",
			"no-description": "---\nname: no-description\n---\nBody.\n",
		});
		const fake = fakePi();
		registerAsMain(fake.pi);
		const ctx = context(cwd, "dispatch-frontmatter");

		for (const agent of ["no-name", "no-description"]) {
			const result = await call(fake, "subagent_create", { agent, description: "x" }, ctx);
			assert.equal(result.isError, true, `${agent} must not be dispatchable`);
			assert.match(result.content[0].text, /unknown agent template/);
		}

		await fake.events.get("session_shutdown")?.();
	});
});
