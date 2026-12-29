/**
 * Contract tests for the runner side of the `endTurn` handover.
 *
 * A child that ends its turn on purpose may abort its run at the turn
 * boundary (when the tool batch held another tool as well). The parent
 * has to read such a run as a finished turn and not as a failure:
 * the instance goes back to idle and the main session hears nothing.
 *
 * Coverage:
 *   - an aborted run without the marker is still a failure
 *   - an aborted run with the marker settles silently
 */
import { after, afterEach, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { RunHooks, RunOptions } from "../../.pi/extensions/subagent/runner.ts";

process.env.SUBAGENT_IDLE_TIMEOUT_MS = "10000";
const { startRun } = await import("../../.pi/extensions/subagent/runner.ts");
const root = mkdtempSync(join(tmpdir(), "pisquad-endturn-"));
const bin = join(root, "bin");
mkdirSync(bin);
const fakePi = join(bin, "pi");
writeFileSync(fakePi, `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";
const pidFile = process.env.FAKE_PI_PID_FILE;
if (pidFile) fs.writeFileSync(pidFile, String(process.pid));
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
  const marker = process.env.FAKE_PI_END_TURN === "1";
  const externalAbort = process.env.FAKE_PI_EXTERNAL_ABORT === "1";
  const siblingError = process.env.FAKE_PI_SIBLING_ERROR === "1";
  write({
    type: "tool_execution_end",
    toolCallId: "call-1",
    toolName: "agent_send",
    isError: false,
    result: {
      content: [{ type: "text", text: "ok: message queued for agent worker (status: running)" }],
      details: marker ? { endTurn: true } : {},
      ...(marker ? { terminate: true } : {}),
    },
  });
  const assistant = { role: "assistant", content: [{ type: "toolCall", id: "call-1", name: "agent_send", arguments: {} }], stopReason: "toolUse" };
  write({ type: "message_end", message: assistant });
  if (marker && !externalAbort) {
    write({ type: "turn_end", message: assistant, toolResults: [{ isError: siblingError }] });
    if (!siblingError) write({ type: "entry_appended", entry: { type: "custom", customType: "pisquad_end_turn" } });
  }
  write({ type: "agent_settled", aborted: true });
});
rl.on("close", () => process.exit(0));
`, { mode: 0o755 });
chmodSync(fakePi, 0o755);
const originalPath = process.env.PATH ?? "";
const originalEndTurn = process.env.FAKE_PI_END_TURN;
const originalExternalAbort = process.env.FAKE_PI_EXTERNAL_ABORT;
const originalSiblingError = process.env.FAKE_PI_SIBLING_ERROR;
const originalPidFile = process.env.FAKE_PI_PID_FILE;
const pidFile = join(root, "fake-pi.pid");
process.env.PATH = `${bin}${delimiter}${originalPath}`;
process.env.FAKE_PI_PID_FILE = pidFile;

afterEach(() => {
	let pid: number;
	try { pid = Number(readFileSync(pidFile, "utf8").trim()); } catch { return; }
	if (!Number.isInteger(pid) || pid <= 0) return;
	try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ } }
});

after(() => {
	process.env.PATH = originalPath;
	if (originalEndTurn === undefined) delete process.env.FAKE_PI_END_TURN;
	else process.env.FAKE_PI_END_TURN = originalEndTurn;
	if (originalExternalAbort === undefined) delete process.env.FAKE_PI_EXTERNAL_ABORT;
	else process.env.FAKE_PI_EXTERNAL_ABORT = originalExternalAbort;
	if (originalSiblingError === undefined) delete process.env.FAKE_PI_SIBLING_ERROR;
	else process.env.FAKE_PI_SIBLING_ERROR = originalSiblingError;
	if (originalPidFile === undefined) delete process.env.FAKE_PI_PID_FILE;
	else process.env.FAKE_PI_PID_FILE = originalPidFile;
	rmSync(root, { recursive: true, force: true });
});

/** Run one child and report how the run ended. */
async function runChild(id: string): Promise<{ settled?: string; error?: string }> {
	let resolveOutcome!: (outcome: { settled?: string; error?: string }) => void;
	const outcome = new Promise<{ settled?: string; error?: string }>((resolve) => { resolveOutcome = resolve; });
	const run = startRun({
		agent: { id, systemPrompt: "test" } as any,
		cwd: root,
		sessionPath: join(root, `${id}.jsonl`),
		skillPaths: [],
		initial: { type: "steer", text: "initial" },
	} satisfies RunOptions, {
		onSettled: (text) => resolveOutcome({ settled: text }),
		onError: (error) => resolveOutcome({ error }),
		onSuspended: () => undefined,
		onTurn: () => undefined,
		onPeer: async () => "unused",
	} satisfies RunHooks);
	try {
		return await outcome;
	} finally {
		run.stop();
	}
}

it("reports an aborted run without the end marker as a failure", async () => {
	process.env.FAKE_PI_END_TURN = "0";
	const outcome = await runChild("abort-without-marker");
	assert.equal(outcome.error, "subagent run aborted", "an aborted run is a failure");
	assert.equal(outcome.settled, undefined, "an aborted run does not settle");
});

it("reports an external abort after an endTurn tool result but before its turn_end as a failure", async () => {
	process.env.FAKE_PI_END_TURN = "1";
	process.env.FAKE_PI_EXTERNAL_ABORT = "1";
	const outcome = await runChild("external-abort-before-turn-end");
	assert.equal(outcome.error, "subagent run aborted", "a tool result alone is not proof of an intentional end");
	assert.equal(outcome.settled, undefined, "the externally aborted run does not settle");
});

it("settles silently when turn_end confirms the intentional end", async () => {
	process.env.FAKE_PI_END_TURN = "1";
	delete process.env.FAKE_PI_EXTERNAL_ABORT;
	delete process.env.FAKE_PI_SIBLING_ERROR;
	const outcome = await runChild("abort-with-marker");
	assert.equal(outcome.error, undefined, "an intentional end is not a failure");
	assert.equal(outcome.settled, "", "the settled turn has no text, so the main session hears nothing");
});

it("keeps an aborted run as a failure when a sibling tool failed", async () => {
	process.env.FAKE_PI_END_TURN = "1";
	process.env.FAKE_PI_SIBLING_ERROR = "1";
	const outcome = await runChild("abort-with-sibling-error");
	assert.equal(outcome.error, "subagent run aborted", "the failed sibling prevents intentional-end attribution");
	assert.equal(outcome.settled, undefined, "the model must be allowed to process the failed tool");
});
