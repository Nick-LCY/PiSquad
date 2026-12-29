/** Peer tools available inside subagent child processes. */
import type { ExtensionAPI, AgentToolResult } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const CHILD_ID_ENV = "PISQUAD_CHILD_ID";
const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Prefix of a successful peer answer.
 *
 * The parent answers a peer request with "ok: ..." when the message
 * was queued and with "error: ..." when it was not. Only the "ok"
 * form means the message really left the sender, so only that form
 * may end a turn.
 */
const OK_PREFIX = "ok:";
const END_TURN_ENTRY = "pisquad_end_turn";

/**
 * Note appended to the result of a send that ends the turn.
 *
 * The result of the tool is never empty: the "ok" line of the parent
 * stays in it, so the history keeps showing what was delivered. The
 * note only explains what happens to the turn.
 */
const END_TURN_NOTE =
	"The turn ends now: no further model call runs and none of your text reaches the main session.";

/**
 * Description of the peer send tool.
 *
 * The old wording told the model to end its turn after *every*
 * successful send and to answer with nothing. That is now a choice:
 * `endTurn` decides whether the turn ends, and a turn that only hands
 * work over still ends without a word of its own.
 */
const SEND_DESCRIPTION = [
	"Send a message to another subagent. The recipient can reply by sending a message back to you.",
	"endTurn is optional and defaults to false: the message is only delivered and you keep this turn, so keep working when you have more to do.",
	"With endTurn true the message is a hand-over and the turn ends right after this call is recorded, when the whole tool batch succeeds and no message is queued: no further model call runs and none of your text reaches the main session.",
	"A failed send, a failed sibling tool, or a queued message keeps the turn alive so you can handle the result or message.",
	"A turn that only hands work over ends with no text at all - no confirmation, no summary, no silent marker - because every non-empty final text is reported to the main session.",
	"If the send fails, handle the failure and carry on; it must not affect your later turns.",
].join(" ");

function response(text: string, isError = false): AgentToolResult<Record<string, unknown>> {
	return { content: [{ type: "text", text }], details: {}, ...(isError ? { isError: true } : {}) };
}

/**
 * Tool calls of an assistant message.
 *
 * Only the ids matter: the turn boundary uses them to find out which
 * tool calls of the finished turn asked for the end of the turn.
 */
function toolCallsOf(message: unknown): string[] {
	if (!message || typeof message !== "object") return [];
	const content = (message as { content?: unknown }).content;
	if (!Array.isArray(content)) return [];
	const ids: string[] = [];
	for (const part of content) {
		if (!part || typeof part !== "object") continue;
		const block = part as { type?: unknown; id?: unknown };
		if (block.type === "toolCall" && typeof block.id === "string") ids.push(block.id);
	}
	return ids;
}

export function registerPeerTools(pi: ExtensionAPI): void {
	const childId = process.env[CHILD_ID_ENV];
	if (!childId) return;
	let nextId = 0;
	const pending = new Map<string, { resolve: (value: string) => void; timer: NodeJS.Timeout }>();
	let disconnected = false;

	/**
	 * Tool calls of the running turn that asked for the end of the turn.
	 *
	 * `agent_send` adds its call id here when a send with
	 * `endTurn: true` succeeded. The `turn_end` handler reads the set
	 * to find out whether the finished turn asked for the end and
	 * clears it for the next turn.
	 */
	const endTurnCalls = new Set<string>();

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
		description: SEND_DESCRIPTION,
		parameters: Type.Object(
			{
				id: Type.String({ description: "Id of the subagent to message." }),
				message: Type.String({ description: "Message to deliver to the subagent." }),
				endTurn: Type.Optional(
					Type.Boolean({
						description:
							"End the current turn right after this call. Default false: the message is only delivered and the turn continues.",
					}),
				),
			},
			{ additionalProperties: false },
		),
		async execute(toolCallId, params) {
			try {
				const result = await sendRequest({ action: "send", id: params.id, message: params.message });
				// A failed send keeps the error text of the parent untouched
				// and never ends the turn: the failure must not affect the
				// later turns of the sender.
				if (params.endTurn !== true || !result.startsWith(OK_PREFIX)) {
					return response(result, !result.startsWith(OK_PREFIX));
				}
				endTurnCalls.add(toolCallId);
				return {
					content: [{ type: "text", text: `${result}\n${END_TURN_NOTE}` }],
					// The parent reads this marker to tell an intentional
					// end of a turn from a failed run.
					details: { endTurn: true },
					// Pi ends the run right after this tool batch: the model
					// is not called again and the turn produces no text.
					terminate: true,
				};
			} catch (error) {
				return response(`error: ${error instanceof Error ? error.message : String(error)}`, true);
			}
		},
	});
	/**
	 * `terminate` ends the run only when *every* tool result of the
	 * batch asks for it. A batch that shares the turn with another
		 * tool would continue with another model call, so the run ends
		 * here after every tool result is recorded. A failed sibling tool
		 * or queued message keeps the turn alive so the model can handle
		 * it. The extension records a custom session entry immediately
		 * before aborting. The runner reads that entry from the RPC stream,
		 * so an external abort cannot be mistaken for the hand-over.
	 */
	pi.on("turn_end", (event, ctx) => {
		if (endTurnCalls.size === 0) return;
		const calls = toolCallsOf(event.message);
		const asked = calls.filter((call) => endTurnCalls.has(call));
		endTurnCalls.clear();
		if (asked.length === 0 || asked.length === calls.length) return;
		const hasToolError = event.toolResults.some((result) => result.isError);
		if (hasToolError || ctx.signal?.aborted || ctx.hasPendingMessages()) return;
		pi.appendEntry(END_TURN_ENTRY, { toolCallIds: asked });
		ctx.abort();
	});
}
