/** Peer tools available inside subagent child processes. */
import type { ExtensionAPI, AgentToolResult } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const CHILD_ID_ENV = "PISQUAD_CHILD_ID";
const REQUEST_TIMEOUT_MS = 30_000;

function response(text: string, isError = false): AgentToolResult<Record<string, unknown>> {
	return { content: [{ type: "text", text }], details: {}, ...(isError ? { isError: true } : {}) };
}

export function registerPeerTools(pi: ExtensionAPI): void {
	const childId = process.env[CHILD_ID_ENV];
	if (!childId) return;
	let nextId = 0;
	const pending = new Map<string, { resolve: (value: string) => void; timer: NodeJS.Timeout }>();
	let disconnected = false;

	const ipc = process as NodeJS.Process & {
		send?: (message: unknown, callback?: (error: Error | null) => void) => boolean;
	};
	const sendRequest = (request: Record<string, unknown>): Promise<string> => {
		if (disconnected || typeof ipc.send !== "function" || !process.connected) {
			return Promise.resolve("error: parent connection is unavailable");
		}
		const requestId = `${process.pid}-${++nextId}`;
		return new Promise((resolve) => {
			const timer = setTimeout(() => {
				pending.delete(requestId);
				resolve("error: parent did not answer the peer request in time");
			}, REQUEST_TIMEOUT_MS);
			timer.unref?.();
			pending.set(requestId, { resolve, timer });
			try {
				ipc.send!({ type: "pisquad_peer_request", requestId, from: childId, ...request }, (error) => {
					if (!error) return;
					const entry = pending.get(requestId);
					if (!entry) return;
					clearTimeout(entry.timer);
					pending.delete(requestId);
					entry.resolve(`error: failed to send peer request: ${error.message}`);
				});
			} catch (error) {
				clearTimeout(timer);
				pending.delete(requestId);
				resolve(`error: failed to send peer request: ${error instanceof Error ? error.message : String(error)}`);
			}
		});
	};

	const failPending = (message: string) => {
		for (const [id, entry] of pending) {
			clearTimeout(entry.timer);
			pending.delete(id);
			entry.resolve(message);
		}
	};
	const onMessage = (message: unknown) => {
		if (!message || typeof message !== "object") return;
		const item = message as { type?: string; requestId?: string; deliveryId?: string; result?: string; from?: string; text?: string };
		if (item.type === "pisquad_peer_delivery" && typeof item.text === "string") {
			let errorText: string | undefined;
			try {
				pi.sendMessage(
					{
						customType: "pisquad_peer",
						content: `[from agent ${item.from ?? "unknown"}] ${item.text}`,
						display: true,
						details: { from: item.from ?? "unknown" },
					},
					{ deliverAs: "steer", triggerTurn: true },
				);
			} catch (error) {
				errorText = error instanceof Error ? error.message : String(error);
				console.error("[subagent peer] delivery failed", error);
			}
			if (typeof item.deliveryId === "string" && process.connected && ipc.send) {
				ipc.send({ type: "pisquad_peer_delivery_ack", deliveryId: item.deliveryId, ...(errorText ? { error: errorText } : {}) });
			}
			return;
		}
		if (item.type !== "pisquad_peer_response" || typeof item.requestId !== "string") return;
		const entry = pending.get(item.requestId);
		if (!entry) return;
		clearTimeout(entry.timer);
		pending.delete(item.requestId);
		entry.resolve(typeof item.result === "string" ? item.result : "error: invalid parent response");
	};
	const onDisconnect = () => {
		detach();
		disconnected = true;
		failPending("error: parent connection closed");
	};
	let attached = false;
	const attach = () => {
		if (attached) return;
		attached = true;
		disconnected = false;
		process.on("message", onMessage);
		process.on("disconnect", onDisconnect);
	};
	const detach = () => {
		if (!attached) return;
		attached = false;
		process.off("message", onMessage);
		process.off("disconnect", onDisconnect);
	};
	attach();
	pi.on("session_start", () => {
		attach();
		if (process.connected && ipc.send) ipc.send({ type: "pisquad_peer_ready", from: childId });
	});
	pi.on("session_shutdown", () => {
		detach();
		disconnected = true;
		failPending("error: session closed");
	});

	pi.registerTool({
		name: "agent_list",
		label: "Agent List",
		description: "List the other subagents in this parent session so you can identify who to coordinate with.",
		parameters: Type.Object({}, { additionalProperties: false }),
		async execute() {
			try {
				return response(await sendRequest({ action: "list" }));
			} catch (error) {
				return response(`error: ${error instanceof Error ? error.message : String(error)}`, true);
			}
		},
	});
	pi.registerTool({
		name: "agent_send",
		label: "Agent Send",
		description: "Send a message to another subagent. The recipient can reply by sending a message back to you.",
		parameters: Type.Object(
			{
				id: Type.String({ description: "Id of the subagent to message." }),
				message: Type.String({ description: "Message to deliver to the subagent." }),
			},
			{ additionalProperties: false },
		),
		async execute(_toolCallId, params) {
			try {
				return response(await sendRequest({ action: "send", id: params.id, message: params.message }));
			} catch (error) {
				return response(`error: ${error instanceof Error ? error.message : String(error)}`, true);
			}
		},
	});
}
