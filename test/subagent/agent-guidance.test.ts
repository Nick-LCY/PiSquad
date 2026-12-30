/**
 * Contract tests for the guidance the runtime injects into a child.
 *
 * What this file covers
 * ----------------------
 *   - the local runtime composes the child prompt as role prompt →
 *     common guidance → peer guidance → bash runtime note, and it
 *     still produces a usable prompt for an empty role template;
 *   - the common guidance states the rules every child needs;
 *   - the peer guidance routes the result and limits `endTurn`,
 *     without copying the tool descriptions;
 *   - the runner really writes the composed prompt into the file it
 *     hands to `pi --append-system-prompt` (the auto injection path),
 *     including the resolved bash timeout;
 *   - the shipped (assets) tree carries *the same* guidance and the
 *     same tools as the local runtime: the two trees are the same
 *     runtime, so a child never sees a different contract depending
 *     on where the extension was installed from.
 */
import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	COMMON_AGENT_GUIDANCE,
	PEER_AGENT_GUIDANCE,
	buildChildSystemPrompt,
} from "../../.pi/extensions/subagent/prompt.ts";
import {
	COMMON_AGENT_GUIDANCE as SHIPPED_COMMON_AGENT_GUIDANCE,
	PEER_AGENT_GUIDANCE as SHIPPED_PEER_AGENT_GUIDANCE,
	buildChildSystemPrompt as buildShippedChildSystemPrompt,
} from "../../assets/.pi/extensions/subagent/prompt.ts";
import shippedExtension from "../../assets/.pi/extensions/subagent/index.ts";
import localExtension from "../../.pi/extensions/subagent/index.ts";
import type { RunHooks, RunOptions } from "../../.pi/extensions/subagent/runner.ts";

process.env.SUBAGENT_IDLE_TIMEOUT_MS = "10000";
const { startRun } = await import("../../.pi/extensions/subagent/runner.ts");

/* -------------------------------------------------------------------------- */
/*                                  Helpers                                   */
/* -------------------------------------------------------------------------- */

/** A fake `pi` that dumps the `--append-system-prompt` file it was given. */
const root = mkdtempSync(join(tmpdir(), "pisquad-guidance-"));
const bin = join(root, "bin");
mkdirSync(bin);
const fakePi = join(bin, "pi");
writeFileSync(
	fakePi,
	`#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";
const dump = process.env.FAKE_PI_PROMPT_DUMP;
const index = process.argv.indexOf("--append-system-prompt");
if (dump && index >= 0) fs.copyFileSync(process.argv[index + 1], dump);
const write = (record) => process.stdout.write(JSON.stringify(record) + "\\n");
write({ type: "session", version: 3, id: "fake", cwd: process.cwd() });
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const command = JSON.parse(line);
  if (command.type === "get_state") {
    write({ type: "response", id: command.id, command: command.type, success: true, data: { model: { contextWindow: 1000000 } } });
    return;
  }
  if (command.type !== "prompt") return;
  write({ type: "response", id: command.id, command: command.type, success: true });
  write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop" } });
  write({ type: "agent_settled", aborted: false });
});
rl.on("close", () => process.exit(0));
`,
	{ mode: 0o755 },
);
chmodSync(fakePi, 0o755);
const originalPath = process.env.PATH ?? "";
process.env.PATH = `${bin}${delimiter}${originalPath}`;

after(() => {
	process.env.PATH = originalPath;
	rmSync(root, { recursive: true, force: true });
});

/** A fake ExtensionAPI that records the registered tools. */
function fakePiApi() {
	const tools = new Map<string, { description?: string }>();
	const events = new Map<string, (...args: any[]) => unknown>();
	const pi = {
		registerTool(tool: any) {
			tools.set(tool.name, tool);
		},
		registerCommand() {},
		on(name: string, callback: (...args: any[]) => unknown) {
			events.set(name, callback);
		},
		sendMessage() {},
	};
	return { pi: pi as unknown as ExtensionAPI, tools, events };
}

/**
 * Register an extension as the *main* session.
 *
 * A child process carries `PISQUAD_CHILD_ID` and registers the peer
 * tools instead of the orchestration tools. The variable may be set in
 * the environment of the test runner itself, so it is removed for the
 * duration of the registration.
 */
function registerAsMain(extension: (pi: ExtensionAPI) => void, pi: ExtensionAPI): void {
	const childId = process.env.PISQUAD_CHILD_ID;
	delete process.env.PISQUAD_CHILD_ID;
	try {
		extension(pi);
	} finally {
		if (childId !== undefined) process.env.PISQUAD_CHILD_ID = childId;
	}
}

/** Register an extension as a *child* process. */
function registerAsChild(extension: (pi: ExtensionAPI) => void, pi: ExtensionAPI, childId = "child-a"): void {
	const previous = process.env.PISQUAD_CHILD_ID;
	process.env.PISQUAD_CHILD_ID = childId;
	try {
		extension(pi);
	} finally {
		if (previous === undefined) delete process.env.PISQUAD_CHILD_ID;
		else process.env.PISQUAD_CHILD_ID = previous;
	}
}

/* -------------------------------------------------------------------------- */
/*                             Local runtime                                  */
/* -------------------------------------------------------------------------- */

describe("local runtime · child prompt", () => {
	it("puts the role prompt first and appends guidance and the runtime note", () => {
		const prompt = buildChildSystemPrompt("You are a worker agent.", "Runtime note: bash uses a default timeout.");

		assert.ok(prompt.startsWith("You are a worker agent."), "the role prompt must stay the first part");
		assert.ok(
			prompt.indexOf("You are a worker agent.") < prompt.indexOf(COMMON_AGENT_GUIDANCE),
			"the role prompt must come before the guidance",
		);
		assert.ok(
			prompt.indexOf(PEER_AGENT_GUIDANCE) < prompt.indexOf("Runtime note"),
			"the peer guidance must come before the runtime note",
		);
		assert.match(prompt, /Runtime note: bash uses a default timeout\./, "the bash note must survive");
	});

	it("still builds a usable prompt for an empty role template", () => {
		const prompt = buildChildSystemPrompt("   ", "Runtime note: bash uses a default timeout.");

		assert.match(prompt, /Follow these common rules/i);
		assert.match(prompt, /Talk to a peer only when/i);
		assert.match(prompt, /Runtime note/);
		assert.doesNotMatch(prompt, /^\s+/, "an empty role prompt must not leave a blank head");
	});
});

describe("local runtime · common guidance", () => {
	it("states the rules every child needs", () => {
		assert.match(COMMON_AGENT_GUIDANCE, /unless your role or the task says otherwise/i);
		assert.match(COMMON_AGENT_GUIDANCE, /isolated context/i);
		assert.match(COMMON_AGENT_GUIDANCE, /workspace may be shared/i);
		assert.match(COMMON_AGENT_GUIDANCE, /never revert or delete someone else's change/i);
		assert.match(COMMON_AGENT_GUIDANCE, /Answer in the language of the task/i);
		assert.match(COMMON_AGENT_GUIDANCE, /asks for another output language, use that one/i);
		assert.match(COMMON_AGENT_GUIDANCE, /match the code around it/i);
		assert.match(COMMON_AGENT_GUIDANCE, /leave out empty sections/i);
		assert.match(COMMON_AGENT_GUIDANCE, /For a hypothetical, answer from the stated facts and do not invent facts/i);
		assert.match(COMMON_AGENT_GUIDANCE, /Skip unrelated project history and next steps/i);
		assert.match(COMMON_AGENT_GUIDANCE, /Say what you checked and what you inferred/i);
		assert.match(COMMON_AGENT_GUIDANCE, /Do not repeat the task back/i);
		// The rule is stated once, next to the simple question rule.
		assert.equal(
			COMMON_AGENT_GUIDANCE.split("Skip unrelated project history and next steps").length - 1,
			1,
			"the skip-history rule must not be stated twice",
		);
		// The blanket brevity rule is gone: it made a weak model answer a
		// simple question with several sources instead of one reference.
		assert.doesNotMatch(COMMON_AGENT_GUIDANCE, /Keep the answer short/i);
		assert.doesNotMatch(COMMON_AGENT_GUIDANCE, /A short question gets a direct answer/i);
		assert.doesNotMatch(COMMON_AGENT_GUIDANCE, /stop when one reliable source directly answers it/i);
	});

	it("ends with the two-line rule for a simple factual question", () => {
		// Substring anchors, not the whole sentence: the wording may
		// change, the contract may not.
		assert.match(COMMON_AGENT_GUIDANCE, /For a simple factual question/);
		assert.match(COMMON_AGENT_GUIDANCE, /one reliable source/);
		assert.match(COMMON_AGENT_GUIDANCE, /reply in exactly two lines in the task language/);
		assert.match(COMMON_AGENT_GUIDANCE, /one reference/);
		// The exceptions stay: a conflict, a requested verification, a
		// requested amount of detail and a requested format.
		assert.match(COMMON_AGENT_GUIDANCE, /sources conflict/);
		assert.match(COMMON_AGENT_GUIDANCE, /requests verification/);
		assert.match(COMMON_AGENT_GUIDANCE, /more detail or a different format/);
		// The rule carries a concrete example.
		assert.match(COMMON_AGENT_GUIDANCE, /The default port is 8080\./);
		assert.match(COMMON_AGENT_GUIDANCE, /config\/server\.ts:12/);
		// It sits at the end, so it is the last thing the model reads.
		assert.ok(
			COMMON_AGENT_GUIDANCE.trimEnd().endsWith("`config/server.ts:12`"),
			"the simple factual question rule must be the last block",
		);
	});
});

describe("local runtime · peer guidance", () => {
	it("routes the result and limits endTurn to a peer-only hand-over", () => {
		assert.match(PEER_AGENT_GUIDANCE, /By default your final answer goes to the parent session/i);
		assert.match(PEER_AGENT_GUIDANCE, /agent_list/);
		assert.match(PEER_AGENT_GUIDANCE, /agent_send/);
		assert.match(PEER_AGENT_GUIDANCE, /Use endTurn only when the result belongs to that peer alone/i);
		assert.match(PEER_AGENT_GUIDANCE, /put the result in the message, and do not report it again/i);
		assert.match(
			PEER_AGENT_GUIDANCE,
			/A failed send, a failed sibling tool, or a queued message keeps your turn alive/i,
		);
		assert.match(PEER_AGENT_GUIDANCE, /Never create subagents from a subagent/i);
		// The tool description explains the mechanics; the guidance must
		// not restate them verbatim.
		assert.doesNotMatch(PEER_AGENT_GUIDANCE, /no further model call runs/i);
		assert.doesNotMatch(PEER_AGENT_GUIDANCE, /silent marker/i);
		assert.doesNotMatch(PEER_AGENT_GUIDANCE, /none of your text reaches the main session/i);
	});
});

describe("local runtime · auto injection", () => {
	it("writes the composed prompt into the file handed to pi", async () => {
		const dump = join(root, "prompt-dump.md");
		process.env.FAKE_PI_PROMPT_DUMP = dump;

		// A role prompt with several blocks: the runtime must keep it
		// word for word and append the guidance behind it.
		const rolePrompt = [
			"# Role",
			"",
			"ROLE-MARKER: first paragraph.",
			"",
			"- ROLE-MARKER bullet one",
			"- ROLE-MARKER bullet two",
		].join("\n");

		let resolveOutcome!: (outcome: { settled?: string; error?: string }) => void;
		const outcome = new Promise<{ settled?: string; error?: string }>((resolve) => {
			resolveOutcome = resolve;
		});
		const run = startRun(
			{
				agent: { id: "guidance-child", systemPrompt: rolePrompt } as any,
				cwd: root,
				sessionPath: join(root, "guidance-child.jsonl"),
				skillPaths: [],
				initial: { type: "steer", text: "do the thing" },
			} satisfies RunOptions,
			{
				onSettled: (text) => resolveOutcome({ settled: text }),
				onError: (error) => resolveOutcome({ error }),
				onSuspended: () => undefined,
				onTurn: () => undefined,
				onPeer: async () => "unused",
			} satisfies RunHooks,
		);

		try {
			const result = await outcome;
			assert.equal(result.error, undefined, `the child must not fail: ${result.error ?? ""}`);
		} finally {
			run.stop();
			delete process.env.FAKE_PI_PROMPT_DUMP;
		}

		const written = readFileSync(dump, "utf-8");
		assert.ok(written.includes(rolePrompt), "the role prompt must reach the child word for word");
		assert.ok(written.includes(COMMON_AGENT_GUIDANCE), "the common guidance must reach the child");
		assert.ok(written.includes(PEER_AGENT_GUIDANCE), "the peer guidance must reach the child");
		assert.match(written, /Runtime note: bash uses a default timeout/, "the bash note must reach the child");
		assert.ok(
			written.indexOf(rolePrompt) < written.indexOf(COMMON_AGENT_GUIDANCE),
			"the role prompt must stay the first part of the child prompt",
		);

		// The prompt file carries the role instructions of the agent:
		// only the owner of the process may read it.
		const mode = statSync(dump).mode & 0o777;
		assert.equal(mode, 0o600, `the prompt file must stay private, got mode ${mode.toString(8)}`);
	});

	it("puts the resolved bash timeout into the runtime note", async () => {
		const dump = join(root, "prompt-dump-timeout.md");
		process.env.FAKE_PI_PROMPT_DUMP = dump;
		const previous = process.env.BASH_GUARD_DEFAULT_TIMEOUT_S;
		process.env.BASH_GUARD_DEFAULT_TIMEOUT_S = "42";

		let resolveOutcome!: (outcome: { settled?: string; error?: string }) => void;
		const outcome = new Promise<{ settled?: string; error?: string }>((resolve) => {
			resolveOutcome = resolve;
		});
		const run = startRun(
			{
				agent: { id: "guidance-timeout", systemPrompt: "ROLE" } as any,
				cwd: root,
				sessionPath: join(root, "guidance-timeout.jsonl"),
				skillPaths: [],
				initial: { type: "steer", text: "do the thing" },
			} satisfies RunOptions,
			{
				onSettled: (text) => resolveOutcome({ settled: text }),
				onError: (error) => resolveOutcome({ error }),
				onSuspended: () => undefined,
				onTurn: () => undefined,
				onPeer: async () => "unused",
			} satisfies RunHooks,
		);

		try {
			const result = await outcome;
			assert.equal(result.error, undefined, `the child must not fail: ${result.error ?? ""}`);
		} finally {
			run.stop();
			delete process.env.FAKE_PI_PROMPT_DUMP;
			if (previous === undefined) delete process.env.BASH_GUARD_DEFAULT_TIMEOUT_S;
			else process.env.BASH_GUARD_DEFAULT_TIMEOUT_S = previous;
		}

		const written = readFileSync(dump, "utf-8");
		assert.match(
			written,
			/Runtime note: bash uses a default timeout of 42 seconds/,
			"the runtime note must carry the configured bash timeout",
		);
	});
});

/* -------------------------------------------------------------------------- */
/*                            Shipped (assets) tree                           */
/* -------------------------------------------------------------------------- */

describe("shipped runtime · child prompt", () => {
	it("carries the same guidance as the local runtime", () => {
		assert.equal(
			SHIPPED_COMMON_AGENT_GUIDANCE,
			COMMON_AGENT_GUIDANCE,
			"the shipped common guidance must equal the local guidance",
		);
		assert.equal(
			SHIPPED_PEER_AGENT_GUIDANCE,
			PEER_AGENT_GUIDANCE,
			"the shipped peer guidance must equal the local guidance",
		);
	});

	it("composes the prompt in the same order", () => {
		const prompt = buildShippedChildSystemPrompt("ROLE-MARKER", "Runtime note: bash uses a default timeout.");
		const parts = prompt.split("\n\n");

		assert.equal(parts[0], "ROLE-MARKER", "the role prompt must stay first");
		assert.equal(parts[1], COMMON_AGENT_GUIDANCE, "the common guidance comes second");
		assert.equal(parts[2], PEER_AGENT_GUIDANCE, "the peer guidance comes third");
		assert.match(parts[3]!, /Runtime note/, "the runtime note comes last");
	});

	it("still builds a usable prompt for an empty role template", () => {
		const prompt = buildShippedChildSystemPrompt("", "Runtime note: bash uses a default timeout.");

		assert.match(prompt, /Follow these common rules/i);
		assert.match(prompt, /Runtime note/);
		assert.doesNotMatch(prompt, /^\s+/, "an empty role prompt must not leave a blank head");
	});

	it("registers the same tools as the local runtime", () => {
		const fake = fakePiApi();
		registerAsMain(shippedExtension, fake.pi);

		for (const name of ["subagent_create", "subagent_prompt", "subagent_query", "subagent_manage"]) {
			assert.ok(fake.tools.has(name), `the shipped runtime must register ${name}`);
		}
		// The retired dispatcher is gone: there is no single `subagent`
		// tool any more that dispatched single / parallel / chain runs.
		assert.equal(fake.tools.has("subagent"), false, "the shipped runtime must not expose the retired dispatcher");
	});

	it("keeps the peer tools out of the main session and in the child", () => {
		// Both trees are the same runtime: the peer channel exists on
		// both sides, and it belongs to the child only.
		for (const [side, extension] of [["local", localExtension], ["shipped", shippedExtension]] as const) {
			const main = fakePiApi();
			registerAsMain(extension, main.pi);
			assert.equal(main.tools.has("agent_list"), false, `the ${side} main session must not see the peer tools`);
			assert.equal(main.tools.has("agent_send"), false, `the ${side} main session must not see the peer tools`);

			const child = fakePiApi();
			registerAsChild(extension, child.pi);
			assert.ok(child.tools.has("agent_list"), `a ${side} child must see agent_list`);
			assert.ok(child.tools.has("agent_send"), `a ${side} child must see agent_send`);
			for (const name of ["subagent_create", "subagent_prompt", "subagent_query", "subagent_manage"]) {
				assert.equal(
					child.tools.has(name),
					false,
					`a ${side} child must not see ${name}: the orchestration tools belong to the parent`,
				);
			}
			// The peer tools listen on the IPC channel of the child: close
			// them again so the test process keeps no listener.
			(child.events.get("session_shutdown") as (() => void) | undefined)?.();
		}
	});
});
