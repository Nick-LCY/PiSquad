import { after, afterEach, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { RunHooks, RunOptions } from "../../.pi/extensions/subagent/runner.ts";

process.env.SUBAGENT_IDLE_TIMEOUT_MS = "10000";
const { startRun } = await import("../../.pi/extensions/subagent/runner.ts");
const root = mkdtempSync(join(tmpdir(), "pisquad-settlement-"));
const bin = join(root, "bin");
mkdirSync(bin);
const fakePi = join(bin, "pi");
writeFileSync(fakePi, `#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";
const log = process.env.FAKE_PI_COMMAND_LOG;
const pidFile = process.env.FAKE_PI_PID_FILE;
if (pidFile) fs.writeFileSync(pidFile, String(process.pid));
const write = (record) => process.stdout.write(JSON.stringify(record) + "\\n");
write({ type: "session", version: 3, id: "fake", cwd: process.cwd() });
const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const command = JSON.parse(line);
  if (log) fs.appendFileSync(log, JSON.stringify(command) + "\\n");
  if (command.type === "get_state") {
    write({ type: "response", id: command.id, command: command.type, success: true, data: { model: { contextWindow: 1000000 } } });
    return;
  }
  if (command.type !== "prompt") return;
  write({ type: "response", id: command.id, command: command.type, success: true });
  if (command.message === "initial") {
    write({ type: "message_start", message: { role: "assistant" } });
    setTimeout(() => write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "prior assistant text" }], stopReason: "stop" } }), 30);
    return;
  }
  if (command.message === "second") {
    write({ type: "turn_end", message: { usage: { totalTokens: 200000 } } });
    write({ type: "agent_settled" });
  }
});
rl.on("close", () => process.exit(0));
`, { mode: 0o755 });
chmodSync(fakePi, 0o755);
const originalPath = process.env.PATH ?? "";
const originalLog = process.env.FAKE_PI_COMMAND_LOG;
const originalPidFile = process.env.FAKE_PI_PID_FILE;
const commandLog = join(root, "commands.log");
const pidFile = join(root, "fake-pi.pid");
process.env.PATH = `${bin}${delimiter}${originalPath}`;
process.env.FAKE_PI_COMMAND_LOG = commandLog;
process.env.FAKE_PI_PID_FILE = pidFile;

afterEach(() => {
  let pid: number;
  try { pid = Number(readFileSync(pidFile, "utf8").trim()); } catch { return; }
  if (!Number.isInteger(pid) || pid <= 0) return;
  try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ } }
});

after(() => {
  process.env.PATH = originalPath;
  if (originalLog === undefined) delete process.env.FAKE_PI_COMMAND_LOG;
  else process.env.FAKE_PI_COMMAND_LOG = originalLog;
  if (originalPidFile === undefined) delete process.env.FAKE_PI_PID_FILE;
  else process.env.FAKE_PI_PID_FILE = originalPidFile;
  rmSync(root, { recursive: true, force: true });
});

it("serializes accepted messages through settling and clears prior text for a silent final", async () => {
  let resolveOutcome!: (text: string) => void;
  let rejectOutcome!: (error: string) => void;
  const turnContexts: string[] = [];
  const outcome = new Promise<string>((resolve, reject) => { resolveOutcome = resolve; rejectOutcome = reject; });
  const run = startRun({
    agent: { id: "settlement-queue-test", systemPrompt: "test" } as any,
    cwd: root,
    sessionPath: join(root, "session.jsonl"),
    skillPaths: [],
    initial: { type: "steer", text: "initial" },
  } satisfies RunOptions, {
    onSettled: resolveOutcome,
    onError: rejectOutcome,
    onSuspended: () => undefined,
    onTurn: (context) => turnContexts.push(context),
    onPeer: async () => "unused",
  } satisfies RunHooks);
  try {
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 2000;
      const poll = () => {
        try {
          const commands = readFileSync(commandLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
          if (commands.some((command) => command.message === "initial")) return resolve();
        } catch { /* wait for startup */ }
        if (Date.now() >= deadline) return reject(new Error("initial prompt was not dispatched"));
        setTimeout(poll, 10);
      };
      poll();
    });
    assert.equal(run.send({ type: "follow_up", text: "first" }), true);
    assert.equal(run.send({ type: "steer", text: "second" }), true);
    assert.equal(await outcome, "");
    assert.deepEqual(turnContexts, ["20%/1M"]);
    const prompts = readFileSync(commandLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((command) => command.type === "prompt");
    assert.deepEqual(prompts.map((command) => [command.message, command.streamingBehavior]), [
      ["initial", undefined],
      ["first", "followUp"],
      ["second", "steer"],
    ]);
  } finally {
    run.stop();
  }
});
