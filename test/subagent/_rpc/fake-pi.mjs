#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";
import { spawn } from "node:child_process";

const mode = process.env.FAKE_PI_MODE ?? "settle";
const write = (record) => process.stdout.write(`${JSON.stringify(record)}\n`);
write({ type: "session", version: 3, id: "fake-session", cwd: process.cwd() });

const ipcLog = process.env.FAKE_PI_IPC_LOG;
const commandLog = process.env.FAKE_PI_COMMAND_LOG;
const logCommand = (record) => {
  if (commandLog) fs.appendFileSync(commandLog, `${JSON.stringify(record)}\n`);
};
if (process.env.FAKE_PI_PID_FILE) {
  fs.writeFileSync(process.env.FAKE_PI_PID_FILE, String(process.pid));
  process.on("exit", () => { try { fs.rmSync(process.env.FAKE_PI_PID_FILE, { force: true }); } catch { /* best effort */ } });
}
if (process.env.FAKE_PI_TREE_PID_FILE) {
  const sleeper = spawn("sleep", ["999"], { stdio: "ignore", detached: true });
  fs.writeFileSync(process.env.FAKE_PI_TREE_PID_FILE, String(sleeper.pid));
}
// The runtime hands the composed child system prompt to pi as a file
// (`--append-system-prompt <file>`). Tests that assert on the prompt
// ask for a copy of that file.
const promptDump = process.env.FAKE_PI_PROMPT_DUMP;
if (promptDump) {
  const promptIndex = process.argv.indexOf("--append-system-prompt");
  if (promptIndex >= 0) {
    try { fs.copyFileSync(process.argv[promptIndex + 1], promptDump); } catch { /* best effort */ }
  }
}
process.on("message", (message) => {
  if (ipcLog) fs.appendFileSync(ipcLog, `${JSON.stringify(message)}\n`);
  if (message?.type === "pisquad_peer_delivery") {
    if (typeof message.deliveryId === "string") process.send?.({ type: "pisquad_peer_delivery_ack", deliveryId: message.deliveryId });
    write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `peer:${message.from}:${message.text}` }], stopReason: "stop" } });
    write({ type: "agent_settled" });
  }
});
if (process.connected) setImmediate(() => process.send?.({ type: "pisquad_peer_ready", from: process.env.PISQUAD_CHILD_ID }));

const rl = readline.createInterface({ input: process.stdin });
process.stdin.on("end", () => {
  const delay = Number(process.env.FAKE_PI_STAY_AFTER_SETTLE_MS) || 0;
  setTimeout(() => { if (process.connected) process.disconnect(); }, delay);
});
rl.on("line", (line) => {
  let command;
  try { command = JSON.parse(line); } catch { return; }
  logCommand({ kind: "command", ...command });
  if (command.type === "get_state") {
    write({ type: "response", id: command.id, command: command.type, success: true, data: { model: { contextWindow: 1000 } } });
    return;
  }
  if (command.type !== "prompt") return;
  if (mode === "silent") return;
  if (mode === "reject") {
    write({ type: "response", id: command.id, command: command.type, success: false, error: "fake rejection" });
    return;
  }
  write({ type: "response", id: command.id, command: command.type, success: true });
  if (mode === "slow_settle") {
    // Answer only after a delay: the idle watchdog freezes the child
    // in between, so a resume has to thaw it before the answer lands.
    const delay = Number(process.env.FAKE_PI_SETTLE_DELAY_MS) || 600;
    setTimeout(() => {
      write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `slow answer:${command.message}` }], usage: { totalTokens: 250 }, stopReason: "stop" } });
      write({ type: "turn_end", message: { usage: { totalTokens: 250 } } });
      write({ type: "agent_settled" });
      logCommand({ kind: "event", type: "agent_settled" });
    }, delay);
    return;
  }
  if (mode === "extension_error") {
    write({ type: "extension_error", error: "fake extension blew up" });
    return;
  }
  if (mode === "steer" && command.message === "first") {
    write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "prior response" }], stopReason: "stop" } });
    return;
  }
  if (mode === "peer_tool") {
    process.send?.({ type: "pisquad_peer_request", requestId: "req-1", action: "list" });
  }
  const text = mode === "steer" ? "final response" : `answer:${command.message}`;
  write({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], usage: { totalTokens: 250 }, stopReason: "stop" } });
  write({ type: "turn_end", message: { usage: { totalTokens: 250 } } });
  write({ type: "agent_settled" });
  logCommand({ kind: "event", type: "agent_settled" });
});
