/** RPC-backed child process runner for durable subagent sessions. */
import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentRecord } from "./store.js";
import {
	collectDescendantPids,
	freezeProcessGroup,
	killProcessGroup,
	signalPids,
	thawProcessGroup,
} from "./suspensions.js";

export type Delivery = { type: "steer" | "follow_up" | "peer"; text: string; from?: string };
export interface RunHooks {
	onSettled: (text: string) => void;
	onError: (error: string) => void;
	onSuspended: (snapshot: unknown) => void;
	onTurn: (context: string) => void;
	onPeer: (request: { action: "list" | "send"; id?: string; message?: string }) => Promise<string>;
}
export interface RunHandle {
	send: (msg: Delivery) => boolean;
	resume: () => void;
	stop: () => void;
	tail: () => string;
}
export interface RunOptions {
	agent: AgentRecord;
	cwd: string;
	sessionPath: string;
	skillPaths: string[];
	initial: Delivery;
}

const DEFAULT_IDLE_TIMEOUT_MS = 600_000;
const MAX_TAIL_CHARS = 12_000;
const STARTUP_TIMEOUT_MS = 30_000;
const RESPONSE_TIMEOUT_MS = 30_000;
const SETTLE_EXIT_TIMEOUT_MS = 5_000;
const envTimeout = Number(process.env.SUBAGENT_IDLE_TIMEOUT_MS);
const IDLE_TIMEOUT_MS = Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : DEFAULT_IDLE_TIMEOUT_MS;

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
function contextString(tokens: number, window: number): string {
	if (!(window > 0) || !(tokens >= 0)) return "";
	const percent = Math.min(100, Math.round((tokens / window) * 100));
	const size = window >= 1_000_000 ? `${Number((window / 1_000_000).toFixed(1))}M` : window >= 1000 ? `${Math.round(window / 1000)}k` : String(window);
	return `${percent}%/${size}`;
}
function textOf(message: any): string {
	if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return "";
	return message.content.filter((part: any) => part?.type === "text" && typeof part.text === "string").map((part: any) => part.text).join("");
}
function removeTemp(dir: string | undefined): void {
	if (!dir) return;
	try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
}

export function startRun(options: RunOptions, hooks: RunHooks): RunHandle {
	const childId = options.agent.id;
	const promptDir = fs.mkdtempSync(path.join(os.tmpdir(), "pisquad-run-"));
	const promptPath = path.join(promptDir, "system.md");
	const runtimeNote = `Runtime note: bash uses a default timeout of ${resolveDefaultTimeout()} seconds when no timeout is supplied. Pass an explicit timeout for long commands.`;
	const fullPrompt = [options.agent.systemPrompt.trim(), runtimeNote].filter(Boolean).join("\n\n");
	fs.writeFileSync(promptPath, fullPrompt, { encoding: "utf8", mode: 0o600 });

	const args = ["--mode", "rpc", "--session", path.resolve(options.sessionPath), "--no-skills"];
	if (options.agent.model) args.push("--model", options.agent.model);
	for (const skill of options.skillPaths) args.push("--skill", path.resolve(skill));
	args.push("--append-system-prompt", promptPath);

	let proc: ChildProcess;
	try {
		proc = spawn("pi", args, {
			cwd: options.cwd,
			shell: false,
			detached: true,
			stdio: ["pipe", "pipe", "pipe", "ipc"],
			env: { ...process.env, PISQUAD_CHILD_ID: childId },
		});
	} catch (error) {
		removeTemp(promptDir);
		queueMicrotask(() => hooks.onError(`failed to start pi: ${errorText(error)}`));
		return inertHandle();
	}

	let closed = false;
	let intentionalStop = false;
	let suspended = false;
	let settling = false;
	let startupReady = false;
	let initialStarted = false;
	let failurePending: string | undefined;
	const deliveryQueue: Array<{ delivery: Delivery; initial: boolean }> = [];
	const peerDeliveryWaiters = new Map<string, { resolve: () => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
	let deliverySeq = 0;
	let deliveryBusy = false;
	let settleRequested = false;
	let assistantMessageOpen = false;
	let ignoreAssistantMessage = false;
	let tailText = "";
	let lineBuffer = "";
	let idleTimer: NodeJS.Timeout | undefined;
	let startupTimer: NodeJS.Timeout | undefined;
	let settleTimer: NodeJS.Timeout | undefined;
	let settleStarted = false;
	let activePrompts = 0;
	let modelTurns = 0;
	let context = "";
	let modelWindow = 0;
	let currentAssistantText = "";
	let waitingText = "";
	let latestAssistantError = "";
	let latestAssistantStopReason = "";
	let pendingFinal = false;
	const responseWaiters = new Map<string, { resolve: (record: any) => void; timer: NodeJS.Timeout }>();
	let requestSeq = 0;
	const ipc = proc as ChildProcess & { send?: (message: unknown, callback?: (error: Error | null) => void) => boolean };

	const appendTail = (value: string) => {
		tailText = (tailText + value).slice(-MAX_TAIL_CHARS);
	};
	const disarmWatchdog = () => {
		if (idleTimer) clearTimeout(idleTimer);
		idleTimer = undefined;
	};
	const armWatchdog = () => {
		if (closed || suspended || activePrompts === 0 || settling) return;
		disarmWatchdog();
		idleTimer = setTimeout(() => {
			try {
				if (closed || suspended || activePrompts === 0 || proc.exitCode !== null) return;
				if (freezeProcessGroup(proc)) {
					suspended = true;
					const snapshot = { status: "idle_suspended", id: childId, idleMs: IDLE_TIMEOUT_MS, tail: tailText };
					safeCallback(() => hooks.onSuspended(snapshot));
				} else {
					killProcessGroup(proc);
					finalizeError(`subagent ${childId} became idle and could not be suspended`);
				}
			} catch (error) {
				console.error("[subagent runner] watchdog failed", error);
				finalizeError(`subagent watchdog failed: ${errorText(error)}`);
			}
		}, IDLE_TIMEOUT_MS);
	};
	const safeCallback = (fn: () => void) => {
		try { fn(); } catch (error) { console.error("[subagent runner] callback failed", error); }
	};
	const cleanup = () => {
		disarmWatchdog();
		if (startupTimer) clearTimeout(startupTimer);
		startupTimer = undefined;
		if (settleTimer) clearTimeout(settleTimer);
		settleTimer = undefined;
		for (const waiter of responseWaiters.values()) {
			clearTimeout(waiter.timer);
			waiter.resolve(undefined);
		}
		responseWaiters.clear();
		for (const waiter of peerDeliveryWaiters.values()) {
			clearTimeout(waiter.timer);
			waiter.resolve();
		}
		peerDeliveryWaiters.clear();
		removeTemp(promptDir);
	};
	const finalizeError = (message: string) => {
		if (closed || intentionalStop || failurePending) return;
		failurePending = message;
		settling = true;
		cleanup();
		killProcessGroup(proc);
		if (proc.exitCode !== null || proc.signalCode !== null || proc.pid === undefined) {
			closed = true;
			cleanup();
			safeCallback(() => hooks.onError(message));
		}
	};
	const finishSettled = () => {
		if (closed || intentionalStop) return;
		closed = true;
		settling = true;
		cleanup();
		const finalText = pendingFinal ? waitingText.trim() : "";
		safeCallback(() => hooks.onSettled(finalText));
	};
	const rpcSend = (command: Record<string, unknown>): Promise<any> => {
		if (closed || proc.exitCode !== null || !proc.stdin?.writable) return Promise.reject(new Error("child RPC process is not writable"));
		const id = `pisquad-${++requestSeq}`;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				responseWaiters.delete(id);
				reject(new Error(`RPC ${String(command.type)} request timed out`));
			}, RESPONSE_TIMEOUT_MS);
			timer.unref?.();
			responseWaiters.set(id, { resolve, timer });
			const wire = `${JSON.stringify({ ...command, id })}\n`;
			proc.stdin!.write(wire, (error) => {
				if (!error) return;
				const waiter = responseWaiters.get(id);
				if (!waiter) return;
				clearTimeout(waiter.timer);
				responseWaiters.delete(id);
				reject(error);
			});
		});
	};
	const maybeFinishSettled = () => {
		if (!settleRequested || settleStarted || deliveryBusy || deliveryQueue.length > 0 || closed) return;
		settling = true;
		if (proc.exitCode !== null || proc.signalCode !== null) {
			finishSettled();
			return;
		}
		settleStarted = true;
		proc.stdin?.end();
		settleTimer = setTimeout(() => {
			if (closed || intentionalStop) return;
			killProcessGroup(proc);
		}, SETTLE_EXIT_TIMEOUT_MS);
	};
	const sendPeerDelivery = (delivery: Delivery): Promise<void> => {
		if (closed || !ipc.send || !proc.connected) return Promise.reject(new Error("child IPC connection is unavailable"));
		const deliveryId = `pisquad-delivery-${++deliverySeq}`;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				peerDeliveryWaiters.delete(deliveryId);
				reject(new Error("peer delivery acknowledgement timed out"));
			}, RESPONSE_TIMEOUT_MS);
			timer.unref?.();
			peerDeliveryWaiters.set(deliveryId, { resolve, reject, timer });
			try {
				ipc.send!({ type: "pisquad_peer_delivery", deliveryId, from: delivery.from ?? "unknown", text: delivery.text }, (error) => {
					const waiter = peerDeliveryWaiters.get(deliveryId);
					if (!waiter) return;
					clearTimeout(waiter.timer);
					peerDeliveryWaiters.delete(deliveryId);
					if (error) waiter.reject(error);
					else waiter.resolve();
				});
			} catch (error) {
				clearTimeout(timer);
				peerDeliveryWaiters.delete(deliveryId);
				reject(error);
			}
		});
	};
	const pumpDeliveries = async () => {
		if (deliveryBusy || closed || suspended) return;
		deliveryBusy = true;
		try {
			while (deliveryQueue.length && !closed && !suspended) {
				const queued = deliveryQueue.shift()!;
				const { delivery } = queued;
				activePrompts++;
				armWatchdog();
				try {
					if (delivery.type === "peer") await sendPeerDelivery(delivery);
					else {
						const safeText = delivery.text.startsWith("/") ? `\n${delivery.text}` : delivery.text;
						const command = queued.initial
							? { type: "prompt", message: safeText }
							: { type: "prompt", message: safeText, streamingBehavior: delivery.type === "follow_up" ? "followUp" : "steer" };
						const record = await rpcSend(command);
						if (!record?.success) throw new Error(record?.error ?? "RPC prompt was rejected");
					}
				} catch (error) {
					finalizeError(`failed to deliver message: ${errorText(error)}`);
					return;
				}
			}
		} finally {
			deliveryBusy = false;
			maybeFinishSettled();
		}
	};
	const enqueueDelivery = (delivery: Delivery, initial = false) => {
		if (initial) deliveryQueue.unshift({ delivery, initial });
		else deliveryQueue.push({ delivery, initial });
		pendingFinal = false;
		waitingText = "";
		currentAssistantText = "";
		latestAssistantStopReason = "";
		latestAssistantError = "";
		ignoreAssistantMessage = assistantMessageOpen;
		if (startupReady) void pumpDeliveries();
	};
	const startInitial = () => {
		if (initialStarted || closed) return;
		initialStarted = true;
		enqueueDelivery(options.initial, true);
	};
	const markStartupReady = () => {
		if (startupReady) return;
		startupReady = true;
		if (startupTimer) clearTimeout(startupTimer);
		startupTimer = undefined;
		startInitial();
	};
	const dispatchPeer = async (message: any) => {
		const requestId = typeof message.requestId === "string" ? message.requestId : "";
		try {
			const result = await hooks.onPeer({ action: message.action, id: message.id, message: message.message });
			if (!closed && proc.connected && ipc.send) ipc.send({ type: "pisquad_peer_response", requestId, result });
		} catch (error) {
			if (!closed && proc.connected && ipc.send) ipc.send({ type: "pisquad_peer_response", requestId, result: `error: ${errorText(error)}` });
		}
	};
	const processRecord = (record: any) => {
		if (!record || typeof record !== "object") return;
		if (record.type === "pisquad_peer_delivery_ack" && typeof record.deliveryId === "string") {
			const waiter = peerDeliveryWaiters.get(record.deliveryId);
			if (waiter) {
				clearTimeout(waiter.timer);
				peerDeliveryWaiters.delete(record.deliveryId);
				if (typeof record.error === "string" && record.error) waiter.reject(new Error(record.error));
				else waiter.resolve();
			}
			return;
		}
		if (record.type === "response" && typeof record.id === "string") {
			if (record.command === "get_state" && record.data?.model?.contextWindow) {
				modelWindow = Number(record.data.model.contextWindow) || modelWindow;
			}
			const waiter = responseWaiters.get(record.id);
			if (waiter) {
				clearTimeout(waiter.timer);
				responseWaiters.delete(record.id);
				waiter.resolve(record);
			}
			return;
		}
		if (record.type === "extension_ui_request") return;
		appendTail(`${JSON.stringify(record)}\n`);
		if (record.type === "extension_error") {
			finalizeError(`child extension error: ${record.error ?? "unknown extension error"}`);
			return;
		}
		if (record.type === "message_start" && record.message?.role === "assistant") assistantMessageOpen = true;
		if (record.type === "message_end" && record.message?.role === "assistant") {
			assistantMessageOpen = false;
			const stopReason = typeof record.message.stopReason === "string" ? record.message.stopReason : "";
			const errorMessage = typeof record.message.errorMessage === "string" ? record.message.errorMessage : "";
			if (ignoreAssistantMessage) {
				ignoreAssistantMessage = false;
				if (stopReason === "error") {
					latestAssistantStopReason = stopReason;
					latestAssistantError = errorMessage;
				}
				return;
			}
			currentAssistantText = textOf(record.message);
			latestAssistantStopReason = stopReason;
			latestAssistantError = errorMessage;
			waitingText = stopReason === "toolUse" || stopReason === "tool_use" ? "" : currentAssistantText;
		}
		if (record.type === "turn_end" && record.message?.usage) {
			const usage = record.message.usage;
			const tokens = Number(usage.totalTokens) || Number(usage.input || 0) + Number(usage.output || 0) + Number(usage.cacheRead || 0) + Number(usage.cacheWrite || 0);
			context = contextString(tokens, modelWindow) || context;
			safeCallback(() => hooks.onTurn(context));
		}
		if (record.type === "agent_settled") {
			if (record.aborted) finalizeError("subagent run aborted");
			else if (latestAssistantStopReason === "error") finalizeError(latestAssistantError || "subagent model turn failed");
			else {
				activePrompts = 0;
				pendingFinal = true;
				settleRequested = true;
				settling = deliveryQueue.length === 0 && !deliveryBusy;
				maybeFinishSettled();
			}
		}
	};

	proc.stdout?.on("data", (chunk: Buffer | string) => {
		try {
			lineBuffer += chunk.toString();
			let newline: number;
			while ((newline = lineBuffer.indexOf("\n")) >= 0) {
				let line = lineBuffer.slice(0, newline);
				lineBuffer = lineBuffer.slice(newline + 1);
				if (line.endsWith("\r")) line = line.slice(0, -1);
				if (!line.trim()) continue;
				let record: any;
				try { record = JSON.parse(line); } catch { appendTail(line + "\n"); continue; }
				if (record.type === "session") {
					markStartupReady();
					continue;
				}
				processRecord(record);
			}
		} catch (error) {
			console.error("[subagent runner] stdout handler failed", error);
			finalizeError(`failed to parse child RPC output: ${errorText(error)}`);
		}
		armWatchdog();
	});
	proc.stderr?.on("data", (chunk: Buffer | string) => {
		appendTail(chunk.toString());
		armWatchdog();
	});
	proc.on("message", (message: unknown) => {
		try {
			if (!message || typeof message !== "object") return;
			if ((message as any).type === "pisquad_peer_delivery_ack") {
				processRecord(message);
				return;
			}
			if ((message as any).type === "pisquad_peer_ready") {
				markStartupReady();
				return;
			}
			if ((message as any).type === "pisquad_peer_request") void dispatchPeer(message);
		} catch (error) {
			console.error("[subagent runner] IPC handler failed", error);
		}
	});
	proc.on("disconnect", () => {
		if (!closed && !intentionalStop && !pendingFinal) finalizeError("child IPC connection disconnected");
	});
	proc.on("error", (error) => {
		finalizeError(`child process error: ${error.message}`);
	});
	proc.on("close", (code, signal) => {
		if (closed || intentionalStop) { cleanup(); return; }
		if (failurePending) {
			closed = true;
			cleanup();
			safeCallback(() => hooks.onError(failurePending!));
		} else if (pendingFinal) finishSettled();
		else finalizeError(`child process exited before agent_settled (code ${code ?? "null"}, signal ${signal ?? "none"})`);
	});
	startupTimer = setTimeout(() => {
		if (!startupReady && !closed) finalizeError("child RPC startup timed out before readiness");
	}, STARTUP_TIMEOUT_MS);
	startupTimer.unref?.();
	// RPC get_state is issued immediately; prompts and peer deliveries start once
	// get_state succeeds or the extension confirms session_start over IPC.
	void rpcSend({ type: "get_state" }).then((record) => {
		if (!record?.success) throw new Error(record?.error ?? "get_state failed");
		modelWindow = Number(record.data?.model?.contextWindow) || modelWindow;
		markStartupReady();
	}).catch((error) => {
		if (!startupReady) finalizeError(`child RPC startup failed: ${errorText(error)}`);
	});
	const handle: RunHandle = {
		send(message) {
			if (closed || settling || suspended || settleRequested) return false;
			enqueueDelivery(message);
			return true;
		},
		resume() {
			if (closed || !suspended) return;
			if (!thawProcessGroup(proc)) {
				finalizeError("failed to resume suspended child process");
				killProcessGroup(proc);
				return;
			}
			suspended = false;
			armWatchdog();
		},
		stop() {
			if (closed) return;
			intentionalStop = true;
			closed = true;
			settling = true;
			cleanup();
			killProcessGroup(proc);
		},
		tail() { return tailText; },
	};
	return handle;
}

function inertHandle(): RunHandle {
	return { send: () => false, resume: () => undefined, stop: () => undefined, tail: () => "" };
}
function resolveDefaultTimeout(): number {
	const raw = process.env.BASH_GUARD_DEFAULT_TIMEOUT_S;
	const value = raw === undefined || raw === "" ? 300 : Number(raw);
	return Number.isFinite(value) && value > 0 ? value : 300;
}
