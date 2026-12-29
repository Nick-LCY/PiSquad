/**
 * Mock provider fixture for the real Pi child process.
 *
 * The child is a genuine `pi --mode rpc` process; the only fake part is
 * the model. Every model request is counted and logged, so a test can
 * tell "the tool ended the turn" (one request) from "the tool left a
 * follow-up request behind" (two requests).
 *
 * The response of a request is decided by the conversation state:
 *
 *   - no tool result in the context yet -> the scripted tool call
 *     (`agent_send` by default), which is the interesting step;
 *   - a tool result in the context     -> a plain text answer, which is
 *     the follow-up request the test wants to detect (or to allow).
 *
 * The script is selected by the child id (`PISQUAD_CHILD_ID`), so one
 * environment can drive several children with different behaviour:
 *
 *   PI_FIXTURE_SCRIPT={"sender":{"tool":{"name":"agent_send","arguments":{...}},
 *                                   "followUpText":"after-tool"}}
 *
 * PI_FIXTURE_CALL_LOG points to the JSONL file that receives one record
 * per model request.
 */
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import fs from "node:fs";

const CALL_LOG = process.env.PI_FIXTURE_CALL_LOG;
const SCRIPT = JSON.parse(process.env.PI_FIXTURE_SCRIPT ?? "{}");
const CHILD_ID = process.env.PISQUAD_CHILD_ID ?? "";

function log(record) {
	if (!CALL_LOG) return;
	try {
		fs.appendFileSync(CALL_LOG, `${JSON.stringify(record)}\n`);
	} catch {
		/* the log is a test aid; a missing line is reported by the test */
	}
}

export default function (pi) {
	let calls = 0;

	pi.on("session_start", async () => {
		await pi.setModel({
			id: "endturn-fixture",
			name: "EndTurn Fixture",
			api: "openai-completions",
			provider: "pisquad-local",
			baseUrl: "http://127.0.0.1:1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 512,
		});
	});

	pi.registerProvider("pisquad-local", {
		name: "PiSquad Local Fixture",
		api: "openai-completions",
		baseUrl: "http://127.0.0.1:1",
		apiKey: "fixture-only",
		models: [
			{
				id: "endturn-fixture",
				name: "EndTurn Fixture",
				api: "openai-completions",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 8192,
				maxTokens: 512,
			},
		],
		streamSimple(model, context) {
			const call = calls++;
			const messages = context.messages ?? [];
			const hasToolResult = messages.some((message) => message.role === "toolResult");
			const entry = SCRIPT[CHILD_ID] ?? SCRIPT._default ?? {};
			const step =
				!hasToolResult && entry.tool
					? entry.tool
					: { text: entry.followUpText ?? `after-tool:${CHILD_ID}` };

			log({ pid: process.pid, childId: CHILD_ID, call, hasToolResult, step });

			const stream = createAssistantMessageEventStream();
			const base = {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 7,
					output: 3,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 10,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			};
			let message;
			if (step.name || Array.isArray(step)) {
				// One assistant message may carry several tool calls; they
				// all run in the same batch.
				const steps = Array.isArray(step) ? step : [step];
				const toolCalls = steps.map((entry, index) => ({
					type: "toolCall",
					id: `fixture-call-${call}-${index}`,
					name: entry.name,
					arguments: entry.arguments ?? {},
				}));
				message = { ...base, content: toolCalls, stopReason: "toolUse" };
				stream.push({ type: "start", partial: base });
				for (const [index, toolCall] of toolCalls.entries()) {
					stream.push({
						type: "toolcall_start",
						contentIndex: index,
						partial: { ...base, content: toolCalls },
					});
					stream.push({
						type: "toolcall_end",
						contentIndex: index,
						toolCall,
						partial: { ...base, content: toolCalls },
					});
				}
				stream.push({ type: "done", reason: "toolUse", message });
			} else {
				const text = step.text ?? "";
				message = { ...base, content: [{ type: "text", text }], stopReason: "stop" };
				stream.push({ type: "start", partial: base });
				stream.push({
					type: "text_start",
					contentIndex: 0,
					partial: { ...base, content: [{ type: "text", text: "" }] },
				});
				stream.push({
					type: "text_delta",
					contentIndex: 0,
					delta: text,
					partial: { ...base, content: [{ type: "text", text }] },
				});
				stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
				stream.push({ type: "done", reason: "stop", message });
			}
			stream.end(message);
			return stream;
		},
	});
}
