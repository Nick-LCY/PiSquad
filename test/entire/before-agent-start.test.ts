/**
 * Regression test for the `entire` extension's `before_agent_start` hook.
 *
 * Pi fires `before_agent_start` for two kinds of run: a user prompt
 * (`messageType: "user"`, carries `prompt`) and an extension-triggered custom
 * run (`messageType: "custom"`, carries `message` and no `prompt`). The hook
 * payload must forward `prompt` only when the event carries one — never send
 * `undefined` for a custom run.
 *
 * The test stubs the `entire` CLI with a throwaway script on PATH so no real
 * Entire install or auth is involved; it only records the JSON the extension
 * pipes to `entire hooks pi before_agent_start`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import entireExtension from "../../assets/.pi/extensions/entire/index.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;

function makeMockPi(): { pi: ExtensionAPI; handlers: Map<string, Handler[]> } {
	const handlers = new Map<string, Handler[]>();
	const mock = {
		on(event: string, handler: Handler): () => void {
			const bucket = handlers.get(event) ?? [];
			bucket.push(handler);
			handlers.set(event, bucket);
			return () => {};
		},
	};
	return { pi: mock as unknown as ExtensionAPI, handlers };
}

const ctx = {
	cwd: "/tmp/pisquad-entire-test-project",
	sessionManager: { getSessionFile: () => "/tmp/pisquad-entire-test-project/session.jsonl" },
};

describe("entire extension · before_agent_start hook payload", () => {
	it(
		"forwards prompt for user runs and omits it for custom runs",
		{ skip: process.platform === "win32" },
		async () => {
			const workDir = mkdtempSync(join(tmpdir(), "pisquad-entire-hook-"));
			const binDir = join(workDir, "bin");
			const capturePath = join(workDir, "payload.json");
			const originalPath = process.env.PATH;
			const originalCapture = process.env.ENTIRE_CAPTURE;

			try {
				mkdirSync(binDir);
				const stub = join(binDir, "entire");
				writeFileSync(stub, "#!/bin/sh\ncat > \"$ENTIRE_CAPTURE\"\nexit 0\n");
				chmodSync(stub, 0o755);

				process.env.PATH = `${binDir}:${originalPath ?? ""}`;
				process.env.ENTIRE_CAPTURE = capturePath;

				const { pi, handlers } = makeMockPi();
				entireExtension(pi);
				const hook = handlers.get("before_agent_start")?.[0];
				assert.ok(hook, "extension must register a before_agent_start handler");

				// User prompt: prompt is forwarded verbatim.
				await hook(
					{
						type: "before_agent_start",
						messageType: "user",
						prompt: "hello prompt",
					},
					ctx,
				);
				const userPayload = JSON.parse(readFileSync(capturePath, "utf-8")) as Record<string, unknown>;
				assert.equal(userPayload.type, "before_agent_start");
				assert.equal(userPayload.prompt, "hello prompt");
				assert.deepEqual(userPayload.skill_events, []);

				// Custom run (e.g. an extension's sendMessage with triggerTurn):
				// no prompt field at all, not even `prompt: undefined`.
				await hook(
					{
						type: "before_agent_start",
						messageType: "custom",
						message: { role: "custom", customType: "subagent", content: "done" },
					},
					ctx,
				);
				const customPayload = JSON.parse(readFileSync(capturePath, "utf-8")) as Record<string, unknown>;
				assert.equal(customPayload.type, "before_agent_start");
				assert.equal(
					Object.prototype.hasOwnProperty.call(customPayload, "prompt"),
					false,
					"custom runs must not carry a prompt field",
				);
				assert.deepEqual(customPayload.skill_events, []);

				// Hosts predating the `messageType` union still send `prompt` only:
				// the prompt must keep flowing through there too.
				await hook({ type: "before_agent_start", prompt: "legacy prompt" }, ctx);
				const legacyPayload = JSON.parse(readFileSync(capturePath, "utf-8")) as Record<string, unknown>;
				assert.equal(legacyPayload.prompt, "legacy prompt");
			} finally {
				if (originalPath === undefined) delete process.env.PATH;
				else process.env.PATH = originalPath;
				if (originalCapture === undefined) delete process.env.ENTIRE_CAPTURE;
				else process.env.ENTIRE_CAPTURE = originalCapture;
				rmSync(workDir, { recursive: true, force: true });
			}
		},
	);
});
