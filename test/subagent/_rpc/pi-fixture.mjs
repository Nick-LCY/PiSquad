import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { Type } from "typebox";

export default function fixture(pi) {
  pi.on("session_start", async () => {
    await pi.setModel({
      id: "rpc-fixture",
      name: "RPC Fixture",
      api: "openai-completions",
      provider: "pisquad-local",
      baseUrl: "http://127.0.0.1:1",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 512,
    });
    if (process.connected) process.send?.({ type: "pisquad_peer_ready", from: process.env.PISQUAD_CHILD_ID });
  });
  process.on("message", (message) => {
    if (message?.type !== "pisquad_peer_delivery" || typeof message.text !== "string") return;
    pi.sendMessage({
      customType: "pisquad_peer",
      content: `[from agent ${message.from ?? "unknown"}] ${message.text}`,
      display: true,
      details: { from: message.from ?? "unknown" },
    }, { deliverAs: "steer", triggerTurn: true });
  });
  pi.registerTool({

    name: "fixture_echo",
    label: "Fixture Echo",
    description: "Return a fixed local test value.",
    parameters: Type.Object({ value: Type.String() }, { additionalProperties: false }),
    async execute(_id, params) {
      return { content: [{ type: "text", text: `fixture-tool:${params.value}` }] };
    },
  });

  pi.registerProvider("pisquad-local", {
    name: "PiSquad Local Fixture",
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:1",
    apiKey: "fixture-only",
    models: [{
      id: "rpc-fixture",
      name: "RPC Fixture",
      api: "openai-completions",
      reasoning: false,
      input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192,
      maxTokens: 512,
    }],
    streamSimple(model, context) {
      const stream = createAssistantMessageEventStream();
      const messages = context.messages ?? [];
      const hasToolResult = messages.some((message) => message.role === "toolResult");
      const userText = messages.filter((message) => message.role === "user")
        .flatMap((message) => Array.isArray(message.content) ? message.content : [])
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join(" | ");
      const base = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 10, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: hasToolResult ? "stop" : "toolUse",
        timestamp: Date.now(),
      };
      let message;
      if (!hasToolResult) {
        const toolCall = { type: "toolCall", id: "fixture-call-1", name: "fixture_echo", arguments: { value: "rpc-ok" } };
        message = { ...base, content: [toolCall], stopReason: "toolUse" };
        stream.push({ type: "start", partial: base });
        stream.push({ type: "toolcall_start", contentIndex: 0, partial: { ...base, content: [toolCall] } });
        stream.push({ type: "toolcall_end", contentIndex: 0, toolCall, partial: { ...base, content: [toolCall] } });
        stream.push({ type: "done", reason: "toolUse", message });
      } else {
        const text = `fixture-final:${userText}`;
        message = { ...base, content: [{ type: "text", text }], stopReason: "stop" };
        stream.push({ type: "start", partial: base });
        stream.push({ type: "text_start", contentIndex: 0, partial: { ...base, content: [{ type: "text", text: "" }] } });
        stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: { ...base, content: [{ type: "text", text }] } });
        stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
        stream.push({ type: "done", reason: "stop", message });
      }
      stream.end(message);
      return stream;
    },
  });
}
