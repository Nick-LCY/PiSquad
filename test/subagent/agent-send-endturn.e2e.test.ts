/**
 * Integration test for the `agent_send` endTurn flag.
 *
 * The child is a real `pi --mode rpc` process that loads the real
 * subagent extension (`.pi/extensions/subagent`) and talks to a mock
 * provider. The provider counts every model request, so the test can
 * answer the one question that matters for this flag:
 *
 *   does a successful `agent_send({ ..., endTurn: true })` leave a
 *   follow-up model request behind?
 *
 * Covered behaviour:
 *   1. a successful endTurn send ends the turn: exactly one model
 *      request, no report to the main session, the tool result stays in
 *      the session history;
 *   2. a message that arrives later wakes the instance again and it
 *      reports normally;
 *   3. `endTurn: false` (and an omitted flag) keeps the next model
 *      request;
 *   4. a failed send keeps the next model request as well.
 *
 * The test never touches the user configuration: HOME, the agent dir
 * and the model are all redirected into a temp directory, and the
 * provider is a local mock that never leaves the machine.
 */
import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Delivery, RunHooks, RunOptions } from "../../.pi/extensions/subagent/runner.ts";

process.env.SUBAGENT_IDLE_TIMEOUT_MS = "5000";
const runnerPath = fileURLToPath(new URL("../../.pi/extensions/subagent/runner.ts", import.meta.url));
const { startRun } = await import(runnerPath);

const repoRoot = fileURLToPath(new URL("../..", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "pisquad-endturn-e2e-"));
const workspace = join(root, "workspace");
const sessions = join(root, "sessions");
const agentDir = join(root, "pi-dir");
const extensionsDir = join(agentDir, "extensions");
mkdirSync(workspace, { recursive: true });
mkdirSync(sessions, { recursive: true });
mkdirSync(extensionsDir, { recursive: true });

// The child loads the real subagent extension (peer tools) and the mock
// provider. The extension is symlinked, so the test always runs against
// the current implementation in the repository.
symlinkSync(join(repoRoot, ".pi", "extensions", "subagent"), join(extensionsDir, "subagent"));
copyFileSync(
	fileURLToPath(new URL("./_rpc/pi-endturn-fixture.mjs", import.meta.url)),
	join(extensionsDir, "pi-endturn-fixture.js"),
);
// The fixture imports the pi-ai helper of the SDK; the extension symlink
// resolves the remaining imports inside the repository.
symlinkSync(join(repoRoot, "node_modules"), join(root, "node_modules"));

/* -------------------------------------------------------------------------- */
/*                              Environment                                   */
/* -------------------------------------------------------------------------- */

const savedEnv = new Map<string, string | undefined>();
const setEnv = (key: string, value: string | undefined) => {
	if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
	if (value === undefined) delete process.env[key];
	else process.env[key] = value;
};

const originalPath = process.env.PATH ?? "";
setEnv("PATH", originalPath);
setEnv("HOME", join(root, "home"));
mkdirSync(join(root, "home"), { recursive: true });
setEnv("PI_CODING_AGENT_DIR", agentDir);
setEnv("PI_OFFLINE", "1");
for (const key of Object.keys(process.env)) {
	if (/(?:API_KEY|ACCESS_KEY|SECRET|TOKEN|ENTIRE)/i.test(key)) setEnv(key, undefined);
}

/* -------------------------------------------------------------------------- */
/*                                 Helpers                                    */
/* -------------------------------------------------------------------------- */

type Outcome = { kind: "settled" | "error"; text?: string; error?: string };
type PeerRequest = { action: "list" | "send"; id?: string; message?: string };
type ModelCall = { pid: number; childId: string; call: number; hasToolResult: boolean };

interface Scenario {
	/** Id of the child instance (also the id of the peer it talks to). */
	childId?: string;
	/** Script of the mock provider, keyed by child id. */
	script: Record<string, unknown>;
	/** Answer of the parent for a peer request. */
	peerReply?: (request: PeerRequest) => string;
	/** First delivery of the run. */
	delivery?: Delivery;
	/** Reuse an existing session file (a woken up instance). */
	sessionPath?: string;
}

let runCounter = 0;
const handles: Array<{ stop: () => void }> = [];

function readCalls(path: string): ModelCall[] {
	if (!existsSync(path)) return [];
	return readFileSync(path, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as ModelCall);
}

async function waitFor<T>(promise: Promise<T>, ms = 20_000): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
		promise.then(
			(value) => {
				clearTimeout(timer);
				resolve(value);
			},
			(error) => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

/** Run one child with the mock provider and collect what it did. */
async function runScenario(scenario: Scenario) {
	const runId = ++runCounter;
	const callLog = join(root, `calls-${runId}.jsonl`);
	const sessionPath = scenario.sessionPath ?? join(sessions, `child-${runId}.jsonl`);
	setEnv("PI_FIXTURE_SCRIPT", JSON.stringify(scenario.script));
	setEnv("PI_FIXTURE_CALL_LOG", callLog);

	const peerRequests: PeerRequest[] = [];
	const events: Array<[string, ...unknown[]]> = [];
	let resolveOutcome!: (value: Outcome) => void;
	const outcome = new Promise<Outcome>((resolve) => {
		resolveOutcome = resolve;
	});

	const options: RunOptions = {
		agent: { id: scenario.childId ?? "sender", systemPrompt: "test system" } as never,
		cwd: workspace,
		sessionPath,
		skillPaths: [],
		initial: scenario.delivery ?? { type: "steer", text: "hello" },
	};
	const hooks: RunHooks = {
		onSettled: (text) => {
			events.push(["settled", text]);
			resolveOutcome({ kind: "settled", text });
		},
		onError: (error) => {
			events.push(["error", error]);
			resolveOutcome({ kind: "error", error });
		},
		onSuspended: (snapshot) => events.push(["suspended", snapshot]),
		onTurn: (context) => events.push(["turn", context]),
		onPeer: async (request) => {
			peerRequests.push(request);
			return (
				scenario.peerReply?.(request) ??
				"ok: message queued for agent receiver (status: idle)"
			);
		},
	};

	const handle = startRun(options, hooks);
	handles.push(handle);
	const result = await waitFor(outcome);
	handle.stop();
	return { result, events, peerRequests, calls: readCalls(callLog), sessionPath };
}

/** Script of a child that sends one message to a peer. */
function sendScript(args: Record<string, unknown>, followUpText = "after-tool-report") {
	return {
		sender: {
			tool: { name: "agent_send", arguments: args },
			followUpText,
		},
	};
}

const okReply = (request: PeerRequest) =>
	`ok: message queued for agent ${request.id ?? "unknown"} (status: idle)`;

/* -------------------------------------------------------------------------- */
/*                                  Tests                                     */
/* -------------------------------------------------------------------------- */

/**
 * The test needs a real Pi CLI. The exact version does not matter, but
 * the suite is skipped when no Pi 1.x is on the PATH.
 */
const piVersion = spawnSync("pi", ["--version"], {
	encoding: "utf8",
	env: { ...process.env, PATH: originalPath },
});
const piAvailable = piVersion.status === 0 && /^1\./.test(piVersion.stdout.trim());
const piSkipReason = `installed Pi 1.x is unavailable (${piVersion.stdout.trim() || piVersion.stderr.trim()})`;

describe("agent_send endTurn (real Pi child, mock provider)", { concurrency: false, skip: piAvailable ? false : piSkipReason }, () => {
	it("ends the turn after a successful endTurn send", async () => {
		const run = await runScenario({
			script: sendScript({ id: "receiver", message: "ping", endTurn: true }),
			peerReply: okReply,
		});

		assert.equal(run.result.kind, "settled", `run failed: ${run.result.error ?? ""}`);
		assert.equal(
			run.calls.length,
			1,
			`a successful endTurn send must not leave a follow-up model request behind (calls: ${JSON.stringify(run.calls)})`,
		);
		assert.equal(run.calls[0]?.hasToolResult, false, "the only request is the one that made the tool call");
		assert.equal(
			run.result.text ?? "",
			"",
			"the run ends without a report, so nothing reaches the main session",
		);
		assert.deepEqual(
			run.peerRequests.map((request) => request.action),
			["send"],
			"the peer request reached the parent",
		);
		assert.equal(run.peerRequests[0]?.id, "receiver");
		assert.equal(run.peerRequests[0]?.message, "ping");

		const session = readFileSync(run.sessionPath, "utf8");
		assert.match(session, /agent_send/, "the tool call is part of the history");
		assert.match(
			session,
			/ok: message queued for agent receiver/,
			"the result of the send is recorded in the history",
		);
	});

	it("wakes the instance with a new message and reports normally", async () => {
		const first = await runScenario({
			script: sendScript({ id: "receiver", message: "ping", endTurn: true }),
			peerReply: okReply,
		});
		assert.equal(first.result.kind, "settled", `run failed: ${first.result.error ?? ""}`);
		assert.equal(first.calls.length, 1, "the endTurn send ends the turn without a second request");

		// The instance is idle now. A message that arrives later starts
		// a new run on the same session file (this is what the manager
		// does for a peer delivery).
		const second = await runScenario({
			script: sendScript({ id: "receiver", message: "ping", endTurn: true }),
			peerReply: okReply,
			sessionPath: first.sessionPath,
			delivery: { type: "peer", from: "receiver", text: "are you there?" },
		});

		assert.equal(second.result.kind, "settled", `run failed: ${second.result.error ?? ""}`);
		assert.equal(second.calls.length, 1, "the new message triggers exactly one model request");
		assert.equal(
			second.result.text ?? "",
			"after-tool-report",
			"the woken up instance reports normally",
		);
		const session = readFileSync(second.sessionPath, "utf8");
		assert.match(session, /agent_send/, "the history of the first run is preserved");
		assert.match(session, /are you there\?/, "the new message is part of the history");
	});

	it("keeps the next model request when endTurn is omitted", async () => {
		const run = await runScenario({
			script: sendScript({ id: "receiver", message: "ping" }),
			peerReply: okReply,
		});

		assert.equal(run.result.kind, "settled", `run failed: ${run.result.error ?? ""}`);
		assert.equal(run.calls.length, 2, "the default keeps the follow-up model request");
		assert.equal(run.result.text ?? "", "after-tool-report", "the run reports its result");
	});

	it("keeps the next model request when endTurn is explicitly false", async () => {
		const run = await runScenario({
			script: sendScript({ id: "receiver", message: "ping", endTurn: false }),
			peerReply: okReply,
		});

		assert.equal(run.result.kind, "settled", `run failed: ${run.result.error ?? ""}`);
		assert.equal(run.calls.length, 2, "false keeps the follow-up model request");
		assert.equal(run.result.text ?? "", "after-tool-report", "the run reports its result");
	});

	it("ends the turn when the batch holds another tool as well", async () => {
		const run = await runScenario({
			script: {
				sender: {
					tool: [
						{ name: "agent_send", arguments: { id: "receiver", message: "ping", endTurn: true } },
						{ name: "agent_send", arguments: { id: "other", message: "second" } },
					],
					followUpText: "after-tool-report",
				},
			},
			peerReply: okReply,
		});

		assert.equal(run.result.kind, "settled", `run failed: ${run.result.error ?? ""}`);
		assert.equal(
			run.calls.length,
			1,
			`the batch must not leave a follow-up model request behind (calls: ${JSON.stringify(run.calls)})`,
		);
		assert.equal(run.result.text ?? "", "", "the batch ends without a report");
		const session = readFileSync(run.sessionPath, "utf8");
		assert.match(session, /ok: message queued for agent receiver/, "the send is recorded");
		assert.match(session, /ok: message queued for agent other/, "the other tool is recorded as well");
		assert.match(session, /pisquad_end_turn/, "the runner's explicit end marker is recorded with the completed batch");
	});

	it("lets the model handle a failed sibling tool in an endTurn batch", async () => {
		const run = await runScenario({
			script: {
				sender: {
					tool: [
						{ name: "agent_send", arguments: { id: "receiver", message: "ping", endTurn: true } },
						{ name: "agent_send", arguments: { id: "missing", message: "second" } },
					],
					// This response is only produced if Pi starts the next
					// model request after the mixed tool batch.
					followUpText: "handled-sibling-tool-error",
				},
			},
			peerReply: (request) =>
				request.id === "receiver"
					? okReply(request)
					: 'error: unknown agent "missing"',
		});

		assert.equal(run.result.kind, "settled", `run failed: ${run.result.error ?? ""}`);
		assert.equal(run.calls.length, 2, "the model gets another request to handle the sibling tool failure");
		assert.equal(run.calls[1]?.hasToolResult, true, "the next request includes the prior batch's tool results");
		assert.equal(run.result.text, "handled-sibling-tool-error", "the model handles the tool error and reports");
		assert.deepEqual(
			run.peerRequests.map((request) => request.id),
			["receiver", "missing"],
			"the successful and failed sibling calls both ran",
		);
		const session = readFileSync(run.sessionPath, "utf8");
		assert.match(session, /ok: message queued for agent receiver/, "the successful send is recorded");
		assert.match(session, /unknown agent/, "the sibling tool error is recorded for the model");
	});

	it("keeps the next model request when the send fails", async () => {
		const run = await runScenario({
			script: sendScript({ id: "missing", message: "ping", endTurn: true }),
			peerReply: () => 'error: unknown agent "missing"',
		});

		assert.equal(run.result.kind, "settled", `run failed: ${run.result.error ?? ""}`);
		assert.equal(run.calls.length, 2, "a failed send must not swallow the next model request");
		assert.equal(run.result.text ?? "", "after-tool-report", "the run recovers and reports");
		const session = readFileSync(run.sessionPath, "utf8");
		assert.match(session, /unknown agent/, "the failure is recorded in the history");
	});
});

after(() => {
	for (const handle of handles) {
		try {
			handle.stop();
		} catch {
			/* the child is gone already */
		}
	}
	for (const [key, value] of savedEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	rmSync(root, { recursive: true, force: true });
});
