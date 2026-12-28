import { after, afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Delivery, RunHooks, RunOptions } from "../../.pi/extensions/subagent/runner.ts";

process.env.SUBAGENT_IDLE_TIMEOUT_MS = "250";
const runnerPath = fileURLToPath(new URL("../../.pi/extensions/subagent/runner.ts", import.meta.url));
const { startRun } = await import(runnerPath);

const root = mkdtempSync(join(tmpdir(), "pisquad-rpc-e2e-"));
const bin = join(root, "bin");
const sessionDir = join(root, "sessions");
mkdirSync(bin);
mkdirSync(sessionDir);
const fakePi = fileURLToPath(new URL("./_rpc/fake-pi.mjs", import.meta.url));
const fakePiCommand = join(bin, "pi");
writeFileSync(fakePiCommand, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakePi)} "$@"\n`, { mode: 0o755 });
const activeRuns = new Map<ReturnType<typeof startRun>, string[]>();
const originalPath = process.env.PATH ?? "";
const originalHome = process.env.HOME;
process.env.PATH = `${bin}${delimiter}${originalPath}`;

afterEach(() => {
  for (const [handle, pidFiles] of activeRuns) {
    try { handle.stop(); } catch { /* still force recorded processes down below */ }
    for (const pidFile of pidFiles) {
      if (!existsSync(pidFile)) continue;
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      if (!Number.isInteger(pid) || pid <= 0) continue;
      try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ } }
    }
  }
  activeRuns.clear();
});

after(() => {
  process.env.PATH = originalPath;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  rmSync(root, { recursive: true, force: true });
});

function launch(mode: string, initial: Delivery = { type: "steer", text: "hello" }, extraEnv: Record<string, string> = {}) {
  const id = `${mode}-${Math.random().toString(16).slice(2)}`;
  const events: Array<[string, ...unknown[]]> = [];
  let resolveOutcome!: (value: { kind: string; text?: string; error?: string }) => void;
  const outcome = new Promise<{ kind: string; text?: string; error?: string }>((resolve) => { resolveOutcome = resolve; });
  const pidFile = join(root, `${id}.pid`);
  const childEnv = { FAKE_PI_MODE: mode, FAKE_PI_PID_FILE: pidFile, ...extraEnv };
  const savedEnv = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(childEnv)) {
    savedEnv.set(key, process.env[key]);
    process.env[key] = value;
  }
  let handle: ReturnType<typeof startRun>;
  try {
    const options: RunOptions = {
      agent: { id, systemPrompt: "test system", model: "fake/model" } as any,
      cwd: root,
      sessionPath: join(sessionDir, `${id}.jsonl`),
      skillPaths: [],
      initial,
    };
    const hooks: RunHooks = {
      onSettled: (text) => { events.push(["settled", text]); resolveOutcome({ kind: "settled", text }); },
      onError: (error) => { events.push(["error", error]); resolveOutcome({ kind: "error", error }); },
      onSuspended: (snapshot) => events.push(["suspended", snapshot]),
      onTurn: (context) => events.push(["turn", context]),
      onPeer: async (request) => { events.push(["peer", request]); return "peer-ok"; },
    };
    handle = startRun(options, hooks);
  } finally {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  activeRuns.set(handle, [childEnv.FAKE_PI_PID_FILE, extraEnv.FAKE_PI_TREE_PID_FILE].filter((path): path is string => path !== undefined));
  return { handle, events, outcome, id, env: extraEnv };
}

async function waitFor<T>(promise: Promise<T>, ms = 3000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
    promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
  });
}

async function waitUntil(condition: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${ms}ms`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function readCommands(path: string): any[] {
  try {
    return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function piPackageRoot(): string | undefined {
  const extensions = process.platform === "win32"
    ? (process.env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";")
    : [""];
  for (const directory of originalPath.split(delimiter)) {
    if (!directory) continue;
    for (const extension of extensions) {
      const executable = join(directory, `pi${extension}`);
      if (!existsSync(executable)) continue;
      try {
        let current = dirname(realpathSync(executable));
        while (current !== dirname(current)) {
          if (existsSync(join(current, "node_modules", "@earendil-works", "pi-ai")) && existsSync(join(current, "package.json"))) return current;
          current = dirname(current);
        }
      } catch { /* ignore unreadable executable symlink */ }
    }
  }
  return undefined;
}

describe("subagent RPC child lifecycle", { concurrency: false }, () => {
  it("waits for startup readiness, delivers the initial prompt once, and settles", async () => {
    const run = launch("settle", { type: "steer", text: "hello" });
    const result = await waitFor(run.outcome);
    assert.deepEqual(result, { kind: "settled", text: "answer:hello" });
    assert.equal(run.events.filter(([name]) => name === "settled").length, 1);
    assert.ok(run.events.some(([name, context]) => name === "turn" && context === "25%/1k"));
  });

  it("reports a rejected RPC prompt as an error", async () => {
    const run = launch("reject");
    const result = await waitFor(run.outcome);
    assert.equal(result.kind, "error");
    assert.match(result.error ?? "", /fake rejection/);
  });

  it("reports a child extension error", async () => {
    const run = launch("extension_error");
    const result = await waitFor(run.outcome);
    assert.equal(result.kind, "error");
    assert.match(result.error ?? "", /fake extension blew up/);
  });

  it("does not repeat a prior assistant response after active prompt steering", async () => {
    const commandLog = join(root, "steer-commands.log");
    const run = launch("steer", { type: "steer", text: "first" }, { FAKE_PI_COMMAND_LOG: commandLog });
    await waitUntil(() => readCommands(commandLog).filter((record) => record.kind === "command" && record.type === "prompt").length === 1);
    assert.equal(run.handle.send({ type: "steer", text: "second" }), true);
    const result = await waitFor(run.outcome);
    assert.deepEqual(result, { kind: "settled", text: "final response" });
    assert.doesNotMatch(result.text ?? "", /prior response/);
    const prompts = readCommands(commandLog).filter((record) => record.kind === "command" && record.type === "prompt");
    assert.equal(prompts.length, 2);
    assert.equal(prompts[0].streamingBehavior, undefined);
    assert.equal(prompts[1].message, "second");
    assert.equal(prompts[1].streamingBehavior, "steer");
  });

  it("delivers a follow_up message with Pi's followUp streaming behavior", async () => {
    const commandLog = join(root, "follow-up-commands.log");
    const run = launch("steer", { type: "steer", text: "first" }, { FAKE_PI_COMMAND_LOG: commandLog });
    await waitUntil(() => readCommands(commandLog).filter((record) => record.kind === "command" && record.type === "prompt").length === 1);
    assert.equal(run.handle.send({ type: "follow_up", text: "after-turn" }), true);
    const result = await waitFor(run.outcome);
    assert.deepEqual(result, { kind: "settled", text: "final response" });
    const prompts = readCommands(commandLog).filter((record) => record.kind === "command" && record.type === "prompt");
    assert.equal(prompts.length, 2);
    assert.equal(prompts[1].streamingBehavior, "followUp");
  });

  it("refuses new sends while the child is settling and keeps queued messages out of the session", async () => {
    const commandLog = join(root, "settle-commands.log");
    const run = launch("settle", undefined, { FAKE_PI_STAY_AFTER_SETTLE_MS: "250", FAKE_PI_COMMAND_LOG: commandLog });
    await waitUntil(() => readCommands(commandLog).some((record) => record.kind === "event" && record.type === "agent_settled"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(run.handle.send({ type: "steer", text: "late-message" }), false);
    const result = await waitFor(run.outcome);
    assert.deepEqual(result, { kind: "settled", text: "answer:hello" });
    assert.ok(!readCommands(commandLog).some((record) => record.kind === "command" && record.message === "late-message"));
  });

  it("sends peer tool requests over IPC and answers the child", async () => {
    const ipcLog = join(root, "ipc.log");
    const run = launch("peer_tool", undefined, { FAKE_PI_IPC_LOG: ipcLog });
    const result = await waitFor(run.outcome);
    assert.deepEqual(result, { kind: "settled", text: "answer:hello" });
    const records = readFileSync(ipcLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(records.some((record) => record.type === "pisquad_peer_response" && record.requestId === "req-1" && record.result === "peer-ok"));
    assert.ok(run.events.some(([name, request]) => name === "peer" && (request as any).action === "list"));
  });

  it("queues peer traffic until startup and delivers it through child IPC", async () => {
    const ipcLog = join(root, "queued-ipc.log");
    const run = launch("settle", { type: "peer", from: "sender-A", text: "queued note" }, { FAKE_PI_IPC_LOG: ipcLog });
    const result = await waitFor(run.outcome);
    assert.deepEqual(result, { kind: "settled", text: "peer:sender-A:queued note" });
    const records = readFileSync(ipcLog, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.ok(records.some((record) => record.type === "pisquad_peer_delivery" && record.from === "sender-A" && record.text === "queued note"));
  });

  it("freezes, resumes, and kills the child process tree with cleanup", async () => {
    const pidFile = join(root, "tree.pid");
    const childPidFile = join(root, "tree-child.pid");
    const run = launch("silent", { type: "steer", text: "hold" }, { FAKE_PI_PID_FILE: pidFile, FAKE_PI_TREE_PID_FILE: childPidFile });
    const suspended = await new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("watchdog did not suspend child")), 3000);
      const poll = setInterval(() => {
        const entry = run.events.find(([name]) => name === "suspended");
        if (entry) { clearInterval(poll); clearTimeout(timer); resolve(entry[1]); }
      }, 20);
    });
    const childPid = Number(readFileSync(childPidFile, "utf8").trim());
    const stat = () => spawnSync("ps", ["-p", String(childPid), "-o", "stat="], { encoding: "utf8" }).stdout.trim();
    try {
      assert.match(stat(), /^T/, "descendant should be SIGSTOPed with its parent");
      assert.equal(run.handle.send({ type: "steer", text: "during freeze" }), false);
      run.handle.resume();
      await new Promise((resolve) => setTimeout(resolve, 80));
      assert.doesNotMatch(stat(), /^T/, "descendant should resume with its parent");
    } finally {
      run.handle.stop();
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.throws(() => process.kill(childPid, 0), /ESRCH/);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    assert.ok(Number.isInteger(pid) && pid > 0);
  });

  it("uses installed Pi 1.5.0 with a local provider, persisted session, tool call, and IPC peer delivery", async (t) => {
    const version = spawnSync("pi", ["--version"], { encoding: "utf8", env: { ...process.env, PATH: originalPath } });
    if (version.status !== 0 || version.stdout.trim() !== "1.5.0") {
      t.skip(`installed Pi 1.5.0 is unavailable (${version.stdout.trim() || version.stderr.trim()})`);
      return;
    }
    const cwd = join(root, "real-pi-workspace");
    const piHome = join(root, "pi-home");
    const piDir = join(root, "pi-coding-agent-dir");
    const extensionDir = join(piDir, "extensions");
    const dependencies = piPackageRoot();
    const sessionDir = join(cwd, "sessions");
    mkdirSync(extensionDir, { recursive: true });
    mkdirSync(piHome, { recursive: true });
    mkdirSync(piDir, { recursive: true });
    mkdirSync(sessionDir, { recursive: true });
    if (dependencies) {
      mkdirSync(join(root, "node_modules", "@earendil-works"), { recursive: true });
      symlinkSync(join(dependencies, "node_modules", "@earendil-works", "pi-ai"), join(root, "node_modules", "@earendil-works", "pi-ai"));
      symlinkSync(join(dependencies, "node_modules", "typebox"), join(root, "node_modules", "typebox"));
    }
    const fixture = fileURLToPath(new URL("./_rpc/pi-fixture.mjs", import.meta.url));
    const extensionPath = join(extensionDir, "rpc-fixture.js");
    copyFileSync(fixture, extensionPath);
    const saved = new Map<string, string | undefined>();
    const scopedEnv: Record<string, string | undefined> = {
      PATH: originalPath,
      HOME: piHome,
      PI_CODING_AGENT_DIR: piDir,
      PI_OFFLINE: "1",
    };
    for (const key of Object.keys(process.env)) {
      if (/(?:API_KEY|ACCESS_KEY|SECRET|TOKEN|ENTIRE)/i.test(key)) scopedEnv[key] = undefined;
    }
    for (const [key, value] of Object.entries(scopedEnv)) {
      saved.set(key, process.env[key]);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    const sessionPath = join(sessionDir, "fixture-session.jsonl");
    try {
      const firstEvents: Array<[string, ...unknown[]]> = [];
      let resolveFirst!: (value: { kind: string; text?: string; error?: string }) => void;
      const firstOutcome = new Promise<{ kind: string; text?: string; error?: string }>((resolve) => { resolveFirst = resolve; });
      let firstHandle: ReturnType<typeof startRun> | undefined;
      firstHandle = startRun({
        agent: { id: "pi-first", systemPrompt: "Use the fixture tool when requested." } as any,
        cwd,
        sessionPath,
        skillPaths: [],
        initial: { type: "steer", text: "context-alpha tool-check" },
      }, {
        onSettled: (text: string) => { firstEvents.push(["settled", text]); resolveFirst({ kind: "settled", text }); },
        onError: (error: string) => { const detail = `${error}\n${firstHandle?.tail() ?? ""}`; firstEvents.push(["error", detail]); resolveFirst({ kind: "error", error: detail }); },
        onSuspended: (snapshot: unknown) => firstEvents.push(["suspended", snapshot]),
        onTurn: (context: string) => firstEvents.push(["turn", context]),
        onPeer: async () => "unused",
      });
      activeRuns.set(firstHandle, []);
      let result1: { kind: string; text?: string; error?: string };
      try {
        result1 = await waitFor(firstOutcome, 10_000);
      } catch (error) {
        throw new Error(`${String(error)}\\n${firstHandle?.tail() ?? ""}`);
      } finally {
        firstHandle.stop();
      }
      assert.equal(result1.kind, "settled", JSON.stringify(result1));
      assert.match(result1.text ?? "", /fixture-final:.*context-alpha/);
      assert.ok(firstEvents.some(([name, context]) => name === "turn" && /^\d+%\/8k$/.test(String(context))));
      assert.ok(readFileSync(sessionPath, "utf8").includes("context-alpha"));
      assert.ok(readFileSync(sessionPath, "utf8").includes("fixture-tool:rpc-ok"));

      const secondEvents: Array<[string, ...unknown[]]> = [];
      let resolveSecond!: (value: { kind: string; text?: string; error?: string }) => void;
      const secondOutcome = new Promise<{ kind: string; text?: string; error?: string }>((resolve) => { resolveSecond = resolve; });
      const second = startRun({
        agent: { id: "pi-reopen", systemPrompt: "Use the fixture tool when requested." } as any,
        cwd,
        sessionPath,
        skillPaths: [],
        initial: { type: "peer", from: "peer-origin", text: "context-beta" },
      }, {
        onSettled: (text: string) => { secondEvents.push(["settled", text]); resolveSecond({ kind: "settled", text }); },
        onError: (error: string) => { secondEvents.push(["error", error]); resolveSecond({ kind: "error", error }); },
        onSuspended: (snapshot: unknown) => secondEvents.push(["suspended", snapshot]),
        onTurn: (context: string) => secondEvents.push(["turn", context]),
        onPeer: async () => "unused",
      });
      activeRuns.set(second, []);
      try {
        const result2 = await waitFor(secondOutcome, 20_000);
        assert.equal(result2.kind, "settled", JSON.stringify(result2));
        assert.match(result2.text ?? "", /context-alpha/);
        assert.match(result2.text ?? "", /context-beta/);
        assert.ok(readFileSync(sessionPath, "utf8").includes("context-beta"));
        assert.equal(secondEvents.filter(([name]) => name === "settled").length, 1);
      } finally {
        second.stop();
      }
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });
});
