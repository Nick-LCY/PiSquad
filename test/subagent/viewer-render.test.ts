/**
 * Unit tests for the read-only sub-agent viewer renderer.
 *
 * Covered surfaces
 * ----------------
 *   - `createViewerRenderer` (`.pi/extensions/subagent/viewer-render.ts`)
 *       - user, assistant and peer messages are rendered with Pi's own
 *         components
 *       - provider reasoning is shown only when it is asked for, and
 *         redacted reasoning, signatures and system prompts never appear
 *       - tool calls are rendered once, their result is attached to the
 *         call, a pending call stays pending and an orphan result is shown
 *         as such
 *       - unknown tools get a concise fallback, the `edit` tool shows the
 *         saved diff and never recomputes a preview from disk
 *       - no tool is ever executed
 *       - compaction and branch summaries are rendered
 *       - malformed data never breaks the viewer
 *       - every rendered line stays inside the requested width
 *       - `dispose()` releases the components and leaves no timer behind
 *
 * Style: `node:test` + `node:assert/strict`. Every fixture is synthetic and
 * lives in this file - the tests never open a session, never spawn `pi`,
 * never need credentials and never touch the real project.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { initTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { createViewerRenderer, viewerRenderDiagnostics } from "../../.pi/extensions/subagent/viewer-render.js";
import type { ViewerEntry, ViewerSnapshot } from "../../.pi/extensions/subagent/viewer-data.js";

/* -------------------------------------------------------------------------- */
/*                                  Harness                                  */
/* -------------------------------------------------------------------------- */

// The native components read Pi's global theme; install the system theme once.
initTheme();

/** A theme that only has to satisfy the renderer (the native parts use Pi's own). */
function createTheme(): Theme {
	return {
		colors: {},
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		italic: (text: string) => text,
		underline: (text: string) => text,
		strikethrough: (text: string) => text,
		inverse: (text: string) => text,
		style: (text: string) => text,
	} as unknown as Theme;
}

/** A TUI that only records the redraw requests of the native components. */
function createTui(): { tui: TUI; renders: number } {
	const state = { renders: 0 };
	const tui = {
		requestRender() {
			state.renders += 1;
		},
		terminal: { rows: 24 },
	} as unknown as TUI;
	return { tui, get renders() {
		return state.renders;
	} } as unknown as { tui: TUI; renders: number };
}

/** Remove every escape sequence, so assertions can look at the plain text. */
function strip(text: string): string {
	return text
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
}

/** The plain text of a rendered frame. */
function plain(lines: string[]): string {
	return strip(lines.join("\n"));
}

/** Build a snapshot around synthetic entries. */
function snapshot(entries: unknown[], revision = 1): ViewerSnapshot {
	return {
		id: "3",
		agent: "frontend-auth-worker",
		model: "anthropic/claude-sonnet",
		status: "running",
		turns: 2,
		context: "18%/1M",
		usage: { input: 120, output: 340, cacheRead: 0, cacheWrite: 0 },
		entries: entries as ViewerEntry[],
		revision,
	};
}

/** A user message entry. */
function userEntry(text: string): unknown {
	return { type: "message", message: { role: "user", content: [{ type: "text", text }], timestamp: 1730000000000 } };
}

/** An assistant message entry. */
function assistantEntry(content: unknown[], stopReason = "stop"): unknown {
	return {
		type: "message",
		message: {
			role: "assistant",
			content,
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet",
			usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30 },
			stopReason,
			timestamp: 1730000001000,
		},
	};
}

/** A tool result entry. */
function toolResultEntry(toolCallId: string, toolName: string, text: string, extra: Record<string, unknown> = {}): unknown {
	return {
		type: "message",
		message: {
			role: "toolResult",
			toolCallId,
			toolName,
			content: [{ type: "text", text }],
			isError: false,
			timestamp: 1730000002000,
			...extra,
		},
	};
}

/* -------------------------------------------------------------------------- */
/*                                   Tests                                    */
/* -------------------------------------------------------------------------- */

describe("viewer renderer", () => {
	it("renders user and assistant messages with Pi's own components", () => {
		const { tui } = createTui();
		const renderer = createViewerRenderer(tui, createTheme());
		const lines = renderer.render(
			snapshot([userEntry("please audit the auth module"), assistantEntry([{ type: "text", text: "I checked the sources" }])]),
			60,
			false,
			true,
		);
		const text = plain(lines);
		assert.match(text, /please audit the auth module/);
		assert.match(text, /I checked the sources/);
		renderer.dispose();
	});

	it("shows provider reasoning only when it is asked for", () => {
		const { tui } = createTui();
		const renderer = createViewerRenderer(tui, createTheme());
		const entries = [assistantEntry([{ type: "thinking", thinking: "let me think about the token bucket" }])];

		const shown = plain(renderer.render(snapshot(entries), 60, false, true));
		assert.match(shown, /let me think about the token bucket/);

		const hidden = plain(renderer.render(snapshot(entries, 2), 60, false, false));
		assert.doesNotMatch(hidden, /let me think about the token bucket/);
		// Pi's own placeholder is shown instead - nothing private leaks.
		assert.match(hidden, /Thinking\.\.\./);
		renderer.dispose();
	});

	it("never exposes redacted reasoning, signatures or system prompts", () => {
		const { tui } = createTui();
		const renderer = createViewerRenderer(tui, createTheme());
		const lines = renderer.render(
			snapshot([
				{
					type: "message",
					message: {
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "[Reasoning redacted]", redacted: true, thinkingSignature: "c2lnbmF0dXJlZA==" },
							{ type: "text", text: "visible answer", textSignature: "c2lnbmF0dXJlZA==" },
						],
						stopReason: "stop",
						timestamp: 1730000001000,
					},
				},
				{ type: "message", message: { role: "system", content: [{ type: "text", text: "SYSTEM PROMPT SECRET" }] } },
			]),
			60,
			false,
			true,
		);
		const text = plain(lines);
		assert.doesNotMatch(text, /Reasoning redacted/);
		assert.doesNotMatch(text, /c2lnbmF0dXJlZA/);
		assert.doesNotMatch(text, /SYSTEM PROMPT SECRET/);
		assert.match(text, /visible answer/);
		renderer.dispose();
	});

	it("renders a tool call once and attaches its result to the call", () => {
		const { tui } = createTui();
		const renderer = createViewerRenderer(tui, createTheme());
		const lines = renderer.render(
			snapshot([
				assistantEntry([
					{ type: "text", text: "running the tests" },
					{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "pnpm test" } },
					// A duplicated call block must not produce a second row.
					{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "pnpm test" } },
				]),
				toolResultEntry("call-1", "bash", "3 tests passed"),
			]),
			70,
			false,
			true,
		);
		const text = plain(lines);
		const calls = text.match(/pnpm test/g) ?? [];
		assert.equal(calls.length, 1, "the tool call is rendered exactly once");
		assert.match(text, /3 tests passed/);
		renderer.dispose();
	});

	it("keeps a running tool pending and shows a result without its call as such", () => {
		const { tui } = createTui();
		const renderer = createViewerRenderer(tui, createTheme());
		const lines = renderer.render(
			snapshot([
				assistantEntry([{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "sleep 60" } }]),
				toolResultEntry("call-1", "bash", "still working", { pending: true }),
				toolResultEntry("call-x", "grep", "orphan output"),
			]),
			70,
			false,
			true,
		);
		const text = plain(lines);
		assert.match(text, /still working/);
		assert.match(text, /orphan output/);
		assert.match(text, /result of grep/);
		renderer.dispose();
	});

	it("expands tool output on demand", () => {
		const { tui } = createTui();
		const renderer = createViewerRenderer(tui, createTheme());
		const entries = [
			assistantEntry([{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "seq 1 40" } }]),
			toolResultEntry("call-1", "bash", Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join("\n")),
		];
		const collapsed = plain(renderer.render(snapshot(entries), 70, false, true));
		const expanded = plain(renderer.render(snapshot(entries, 2), 70, true, true));
		assert.ok(expanded.length > collapsed.length, "the expanded frame shows more");
		assert.match(expanded, /line 40/);
		renderer.dispose();
	});

	it("falls back to a concise line for a tool Pi does not know", () => {
		const { tui } = createTui();
		const renderer = createViewerRenderer(tui, createTheme());
		const lines = renderer.render(
			snapshot([
				assistantEntry([
					{ type: "toolCall", id: "call-1", name: "subagent_create", arguments: { agent: "reviewer", id: "7" } },
				]),
				toolResultEntry("call-1", "subagent_create", "created instance 7"),
			]),
			80,
			false,
			true,
		);
		const text = plain(lines);
		assert.match(text, /subagent_create/);
		assert.match(text, /agent=reviewer/);
		assert.match(text, /created instance 7/);
		renderer.dispose();
	});

	it("shows the saved diff of an edit and never recomputes it from disk", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pisquad-viewer-"));
		const file = path.join(dir, "auth.ts");
		// The file changed after the edit ran: a preview that was recomputed
		// from disk would show "edited later" instead of the saved diff.
		fs.writeFileSync(file, "const current = 'edited later';\n", "utf-8");
		try {
			const { tui } = createTui();
			const renderer = createViewerRenderer(tui, createTheme());
			const lines = renderer.render(
				snapshot([
					assistantEntry([
						{
							type: "toolCall",
							id: "call-1",
							name: "edit",
							arguments: { path: file, edits: [{ oldText: "const current = 'on disk';", newText: "const current = 'saved';" }] },
						},
					]),
					{
						type: "message",
						message: {
							role: "toolResult",
							toolCallId: "call-1",
							toolName: "edit",
							content: [{ type: "text", text: "edited auth.ts" }],
							isError: false,
							details: {
								diff: "--- a/auth.ts\n+++ b/auth.ts\n@@ -1 +1 @@\n-const current = 'on disk';\n+const current = 'saved';\n",
								patch: "patch",
							},
							timestamp: 1730000002000,
						},
					},
				]),
				80,
				true,
				true,
			);
			const text = plain(lines);
			// The diff that was saved with the result is shown ...
			assert.match(text, /\+\s*const current = 'saved';/);
			// ... and the file was never read to build a preview.
			assert.doesNotMatch(text, /edited later/);
			renderer.dispose();
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("never executes a tool", () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pisquad-viewer-"));
		const marker = path.join(dir, "executed");
		try {
			const { tui } = createTui();
			const renderer = createViewerRenderer(tui, createTheme());
			renderer.render(
				snapshot([
					assistantEntry([
						{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: `echo executed > ${marker}` } },
					]),
					toolResultEntry("call-1", "bash", "done"),
				]),
				80,
				false,
				true,
			);
			assert.equal(fs.existsSync(marker), false, "the viewer never runs a tool");
			renderer.dispose();
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("renders peer messages with their sender", () => {
		const { tui } = createTui();
		const renderer = createViewerRenderer(tui, createTheme());
		const lines = renderer.render(
			snapshot([
				{
					type: "custom_message",
					customType: "pisquad_peer",
					content: "[from agent 4] please review the diff",
					details: { from: "4" },
					display: true,
					id: "entry-1",
					parentId: null,
					timestamp: "2026-12-29T00:00:00.000Z",
				},
			]),
			70,
			false,
			true,
		);
		const text = plain(lines);
		assert.match(text, /peer 4/);
		assert.match(text, /please review the diff/);
		assert.doesNotMatch(text, /\[from agent 4\]/);
		renderer.dispose();
	});

	it("renders compaction and branch summaries", () => {
		const { tui } = createTui();
		const renderer = createViewerRenderer(tui, createTheme());
		const entries = [
			{
				type: "compaction",
				summary: "the earlier turns were about the auth module",
				firstKeptEntryId: "entry-9",
				tokensBefore: 12345,
				id: "entry-8",
				parentId: null,
				timestamp: "2026-12-29T00:00:00.000Z",
			},
		];
		const collapsed = plain(renderer.render(snapshot(entries), 70, false, true));
		assert.match(collapsed, /Compacted from 12,345 tokens/);
		const expanded = plain(renderer.render(snapshot(entries, 2), 70, true, true));
		assert.match(expanded, /the earlier turns were about the auth module/);
		renderer.dispose();
	});

	it("survives malformed data", () => {
		const { tui } = createTui();
		const renderer = createViewerRenderer(tui, createTheme());
		const lines = renderer.render(
			snapshot([
				null,
				"not an entry",
				{ type: "message" },
				{ type: "message", message: { role: "assistant", content: "not an array" } },
				{ type: "message", message: { role: "user", content: [] } },
				{ type: "totally-unknown" },
				userEntry("still alive"),
			]),
			60,
			false,
			true,
		);
		const text = plain(lines);
		assert.match(text, /still alive/);
		renderer.dispose();
	});

	it("keeps every rendered line inside the requested width", () => {
		const { tui } = createTui();
		const renderer = createViewerRenderer(tui, createTheme());
		const lines = renderer.render(
			snapshot([
				userEntry("a very long user message that has to be wrapped by the native component ".repeat(4)),
				assistantEntry([
					{ type: "text", text: "a very long answer ".repeat(20) },
					{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "echo hi" } },
				]),
				toolResultEntry("call-1", "bash", "output line\n".repeat(30)),
			]),
			40,
			true,
			true,
		);
		assert.ok(lines.length > 0);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= 40, `line is wider than the viewport: ${visibleWidth(line)}`);
		}
		renderer.dispose();
	});

	it("does not rebuild anything when nothing changed", () => {
		const { tui } = createTui();
		const renderer = createViewerRenderer(tui, createTheme());
		const entries = [userEntry("hello"), assistantEntry([{ type: "text", text: "hi" }])];
		const first = renderer.render(snapshot(entries), 60, false, true);
		const second = renderer.render(snapshot(entries), 60, false, true);
		assert.deepEqual(second, first);
		// The caller cannot corrupt the cached frame.
		first.push("injected");
		const third = renderer.render(snapshot(entries), 60, false, true);
		assert.deepEqual(third, second);
		renderer.dispose();
	});

	it("reuses the stable history when only the tail of a run streams", () => {
		const harness = createTui();
		const renderer = createViewerRenderer(harness.tui, createTheme());
		const history = [userEntry("hello"), assistantEntry([{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "pnpm test" } }])];
		const streaming = assistantEntry([{ type: "text", text: "Hel" }]);

		renderer.render(snapshot([...history, streaming], 1), 70, false, true);
		const afterFirst = viewerRenderDiagnostics(renderer);
		assert.ok(afterFirst.built > 0, "the first frame builds the components of the history");

		// The next delta only changes the streamed answer - the history in
		// front of it is the same.
		const second = renderer.render(snapshot([...history, assistantEntry([{ type: "text", text: "Hello" }])], 2), 70, false, true);
		assert.match(plain(second), /Hello/);
		assert.match(plain(second), /hello/);
		assert.match(plain(second), /pnpm test/);

		const afterSecond = viewerRenderDiagnostics(renderer);
		// The stable part was not rebuilt: only the streamed answer was.
		assert.equal(afterSecond.built, afterFirst.built, "the stable history keeps its components");
		assert.ok(afterSecond.reused > afterFirst.reused, "the stable segments are reused");
		renderer.dispose();
	});

	it("keeps the result of a tool attached when the tail streams", () => {
		const harness = createTui();
		const renderer = createViewerRenderer(harness.tui, createTheme());
		const history = [
			assistantEntry([{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "pnpm test" } }]),
			toolResultEntry("call-1", "bash", "3 tests passed"),
		];
		const first = plain(renderer.render(snapshot(history, 1), 70, false, true));
		assert.match(first, /3 tests passed/);

		const second = plain(renderer.render(snapshot([...history, assistantEntry([{ type: "text", text: "done" }])], 2), 70, false, true));
		assert.match(second, /3 tests passed/);
		// The result is not rendered a second time as an orphan.
		assert.doesNotMatch(second, /result of bash/);
		renderer.dispose();
	});

	it("releases the components of entries that disappeared", () => {
		const harness = createTui();
		const renderer = createViewerRenderer(harness.tui, createTheme());
		const live = [assistantEntry([{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "pnpm test" } }])];
		renderer.render(snapshot(live, 1), 70, false, true);
		const afterFirst = viewerRenderDiagnostics(renderer);

		// The live entry is gone (the committed entry superseded it).
		renderer.render(snapshot([], 2), 70, false, true);
		assert.doesNotMatch(plain(renderer.render(snapshot([], 2), 70, false, true)), /pnpm test/);

		// The call comes back: a fresh row is built, because the old one was
		// released with the entry that owned it.
		renderer.render(snapshot(live, 3), 70, false, true);
		const afterThird = viewerRenderDiagnostics(renderer);
		assert.ok(afterThird.built > afterFirst.built, "the released row is not reused");
		renderer.dispose();
	});

	it("degrades gracefully when Pi's theme is not set up", () => {
		// Pi keeps its theme in a well known slot; removing it makes every
		// native component throw - the viewer must still deliver its history.
		const slot = Symbol.for("@earendil-works/pi-coding-agent:theme");
		const global = globalThis as unknown as Record<symbol, unknown>;
		const saved = global[slot];
		delete global[slot];
		try {
			const { tui } = createTui();
			const renderer = createViewerRenderer(tui, createTheme());
			const lines = renderer.render(
				snapshot([userEntry("hello"), assistantEntry([{ type: "text", text: "hi" }])]),
				60,
				false,
				true,
			);
			assert.ok(Array.isArray(lines));
			assert.ok(lines.length > 0, "the viewer still returns a frame");
			renderer.dispose();
		} finally {
			global[slot] = saved;
		}
	});

	it("releases its components and leaves no timer behind", () => {
		const { tui } = createTui();
		const renderer = createViewerRenderer(tui, createTheme());
		const before = process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;
		const lines = renderer.render(
			snapshot([
				{
					type: "message",
					message: { role: "bashExecution", command: "echo hi", output: "hi\n", exitCode: 0, cancelled: false },
				},
				assistantEntry([{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "echo hi" } }]),
				toolResultEntry("call-1", "bash", "hi"),
			]),
			60,
			false,
			true,
		);
		assert.ok(lines.length > 0);
		const after = process.getActiveResourcesInfo().filter((resource) => resource === "Timeout").length;
		assert.equal(after, before, "the viewer leaves no spinner or clock behind");
		renderer.dispose();
		assert.deepEqual(renderer.render(snapshot([]), 60, false, true), []);
	});
});
