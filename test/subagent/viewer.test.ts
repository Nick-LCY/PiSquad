/**
 * Tests of the full-screen read-only sub-agent viewer.
 *
 * The viewer is tested on two levels:
 *
 *   - the controller (pure state machine: scroll, follow, agent cycling),
 *   - the Pi integration (`openAgentViewer`: overlay options, polling,
 *     keyboard, cleanup).
 *
 * No real session data is used: every snapshot is built in the test.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, visibleWidth } from "@earendil-works/pi-tui";
import {
	createViewerController,
	openAgentViewer,
	VIEWER_POLL_INTERVAL_MS,
	type ViewerController,
} from "../../.pi/extensions/subagent/viewer.js";
import type { ViewerSnapshot } from "../../.pi/extensions/subagent/viewer-data.js";

/* -------------------------------------------------------------------------- */
/*                                  Helpers                                   */
/* -------------------------------------------------------------------------- */

const stripAnsi = (text: string) => text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");

const keys = {
	up: "\x1b[A",
	down: "\x1b[B",
	pageUp: "\x1b[5~",
	pageDown: "\x1b[6~",
	home: "\x1b[H",
	end: "\x1b[F",
	tab: "\t",
	shiftTab: "\x1b[Z",
	escape: "\x1b",
	ctrlO: "\x0f",
	ctrlT: "\x14",
};

/** A theme stub that keeps the styling visible but harmless. */
function createTheme(): Theme {
	return {
		colors: { accent: "#00ff00", text: "#ffffff", muted: "#888888", dim: "#666666" },
		fg: (_color: string, text: string) => text,
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		italic: (text: string) => text,
		underline: (text: string) => text,
		style: (text: string) => text,
	} as unknown as Theme;
}

/**
 * A theme stub that records every color it was asked for.
 *
 * It is used to prove that the rules follow the theme of Pi instead of
 * using hard coded escape sequences.
 */
function createRecordingTheme(used: string[]): Theme {
	return {
		colors: { accent: "#00ff00", text: "#ffffff", muted: "#888888", dim: "#666666", borderAccent: "#444444" },
		fg: (color: string, text: string) => {
			used.push(color);
			return text;
		},
		bg: (_color: string, text: string) => text,
		bold: (text: string) => text,
		italic: (text: string) => text,
		underline: (text: string) => text,
		style: (text: string) => text,
	} as unknown as Theme;
}

/** A snapshot with `count` plain assistant messages. */
function createSnapshot(
	id: string,
	options: {
		entries?: number;
		revision?: number;
		status?: ViewerSnapshot["status"];
		agent?: string;
		model?: string;
		turns?: number;
		context?: string;
		usage?: Partial<ViewerSnapshot["usage"]>;
	} = {},
): ViewerSnapshot {
	const count = options.entries ?? 3;
	const entries = Array.from({ length: count }, (_unused, index) => ({
		type: "message",
		message: { role: "assistant", content: [{ type: "text", text: `message ${index + 1}` }] },
	}));
	return {
		id,
		agent: options.agent ?? `${id}-agent`,
		model: options.model ?? "anthropic/test-model",
		status: options.status ?? "running",
		turns: options.turns ?? 4,
		context: options.context ?? "20%/1M",
		usage: {
			input: 1200,
			output: 340,
			cacheRead: 80,
			cacheWrite: 16,
			...options.usage,
		},
		entries,
		revision: options.revision ?? 1,
	};
}

interface ControllerHarness {
	controller: ViewerController;
	/** Ids of the agents the viewer may cycle through. */
	setIds: (ids: string[]) => void;
	/** Snapshots the viewer may read. */
	setSnapshot: (id: string, snapshot: ViewerSnapshot | undefined) => void;
	/** How often the snapshot provider was asked. */
	viewCalls: () => number;
	/** How often a redraw was requested. */
	renders: () => number;
	/** The lines the viewer currently shows. */
	lines: (width?: number) => string[];
	/** The plain text of the current screen. */
	text: (width?: number) => string;
	closed: () => string | undefined;
}

function createControllerHarness(
	initialId: string,
	snapshots: Map<string, ViewerSnapshot | undefined>,
	ids: string[],
	rows = 12,
): ControllerHarness {
	let agentIds = ids;
	const store = new Map(snapshots);
	let viewCalls = 0;
	let renders = 0;
	let closedId: string | undefined;
	const theme = createTheme();
	const controller = createViewerController(
		{
			theme,
			ids: () => agentIds,
			view: (id) => {
				viewCalls++;
				return store.get(id);
			},
			renderBody: (snapshot, width, _expanded, _showThinking) =>
				snapshot.entries.map((_entry, index) => `line ${index + 1}`).slice(0, Math.max(1, width)),
			requestRender: () => {
				renders++;
			},
			close: (id) => {
				closedId = id;
			},
			rows: () => rows,
		},
		initialId,
	);
	return {
		controller,
		setIds: (next) => {
			agentIds = next;
		},
		setSnapshot: (id, snapshot) => {
			store.set(id, snapshot);
		},
		viewCalls: () => viewCalls,
		renders: () => renders,
		lines: (width = 80) => controller.render(width),
		text: (width = 80) => controller.render(width).map(stripAnsi).join("\n"),
		closed: () => closedId,
	};
}

/* -------------------------------------------------------------------------- */
/*                             Controller behaviour                            */
/* -------------------------------------------------------------------------- */

describe("subagent viewer controller", () => {
	it("shows identity, status, model and usage of the viewed agent", () => {
		const h = createControllerHarness(
			"7",
			new Map([["7", createSnapshot("7", { agent: "reviewer", status: "suspended" })]]),
			["7"],
		);
		const text = h.text();
		assert.match(text, /^7 reviewer Suspended anthropic\/test-model/m);
		assert.match(text, /↑1\.2k ↓340 R80 W16/);
		assert.match(text, /4 turns/);
		assert.match(text, /20%\/1M/);
		assert.match(text, /Esc back/);
	});

	it("keeps every rendered line inside the terminal width", () => {
		const h = createControllerHarness(
			"1",
			new Map([["1", createSnapshot("1", { agent: "a-very-long-agent-template-name" })]]),
			["1"],
		);
		for (const width of [120, 80, 40, 12, 4]) {
			for (const line of h.lines(width)) {
				assert.ok(visibleWidth(line) <= width, `line too wide at ${width}: ${JSON.stringify(line)}`);
			}
		}
	});

	it("fills the whole terminal height so the editor stays hidden", () => {
		const h = createControllerHarness(
			"1",
			new Map([["1", createSnapshot("1", { entries: 1 })]]),
			["1"],
			20,
		);
		assert.equal(h.lines(80).length, 20);
	});

	it("degrades gracefully on very short terminals", () => {
		for (const rows of [1, 2, 3, 4, 5]) {
			const h = createControllerHarness(
				"1",
				new Map([["1", createSnapshot("1", { entries: 3 })]]),
				["1"],
				rows,
			);
			const lines = h.lines(60);
			assert.equal(lines.length, rows, `wrong number of lines at ${rows} rows`);
			for (const line of lines) assert.ok(visibleWidth(line) <= 60);
		}
	});

	it("follows the newest entry until the user scrolls up", () => {
		const h = createControllerHarness(
			"1",
			new Map([["1", createSnapshot("1", { entries: 40 })]]),
			["1"],
			10,
		);
		// The body is at the bottom: the newest rendered line is visible.
		assert.match(h.text(), /line 40/);
		assert.doesNotMatch(h.text(), /line 1\n/);

		h.controller.handleInput(keys.up);
		assert.match(h.text(), /line 39/);
		assert.doesNotMatch(h.text(), /line 40/);
		assert.match(h.text(), /paused/);
	});

	it("scrolls with page up/down, home and end", () => {
		const h = createControllerHarness(
			"1",
			new Map([["1", createSnapshot("1", { entries: 60 })]]),
			["1"],
			10,
		);
		h.controller.handleInput(keys.home);
		assert.match(h.text(), /line 1/);
		h.controller.handleInput(keys.pageDown);
		assert.match(h.text(), /line 8/);
		h.controller.handleInput(keys.pageUp);
		assert.match(h.text(), /line 1/);
		h.controller.handleInput(keys.end);
		assert.match(h.text(), /line 60/);
		assert.doesNotMatch(h.text(), /paused/);
	});

	it("hints at new messages while the view is scrolled up", () => {
		const h = createControllerHarness(
			"1",
			new Map([["1", createSnapshot("1", { entries: 40, revision: 1 })]]),
			["1"],
			10,
		);
		h.controller.handleInput(keys.up);
		assert.doesNotMatch(h.text(), /new/);

		h.setSnapshot("1", createSnapshot("1", { entries: 43, revision: 2 }));
		h.controller.tick();
		assert.match(h.text(), /↓ 3 new/);

		// Scrolling back to the bottom clears the hint and resumes the follow.
		h.controller.handleInput(keys.end);
		assert.doesNotMatch(h.text(), /new/);
		assert.match(h.text(), /line 43/);
	});

	it("cycles through the agents with Tab and Shift+Tab", () => {
		const h = createControllerHarness(
			"1",
			new Map([
				["1", createSnapshot("1", { agent: "one" })],
				["2", createSnapshot("2", { agent: "two" })],
				["3", createSnapshot("3", { agent: "three" })],
			]),
			["1", "2", "3"],
		);
		h.controller.handleInput(keys.tab);
		assert.equal(h.controller.currentId(), "2");
		assert.match(h.text(), /^2 two/m);
		h.controller.handleInput(keys.tab);
		assert.equal(h.controller.currentId(), "3");
		h.controller.handleInput(keys.tab);
		assert.equal(h.controller.currentId(), "1");
		h.controller.handleInput(keys.shiftTab);
		assert.equal(h.controller.currentId(), "3");
	});

	it("toggles the thinking blocks and the tool output", () => {
		const h = createControllerHarness(
			"1",
			new Map([["1", createSnapshot("1")]]),
			["1"],
		);
		// The controller asks the renderer for the expanded/thinking state.
		let lastExpanded: boolean | undefined;
		let lastThinking: boolean | undefined;
		const controller = createViewerController(
			{
				theme: createTheme(),
				ids: () => ["1"],
				view: () => createSnapshot("1"),
				renderBody: (_snapshot, _width, expanded, showThinking) => {
					lastExpanded = expanded;
					lastThinking = showThinking;
					return ["body"];
				},
				requestRender: () => {},
				close: () => {},
				rows: () => 10,
			},
			"1",
		);
		controller.render(80);
		assert.equal(lastExpanded, false);
		// Thinking is shown by default.
		assert.equal(lastThinking, true);

		controller.handleInput(keys.ctrlT);
		controller.render(80);
		assert.equal(lastThinking, false);

		controller.handleInput(keys.ctrlO);
		controller.render(80);
		assert.equal(lastExpanded, true);
		assert.equal(h.controller.currentId(), "1");
	});

	it("closes with the id that was shown last", () => {
		const h = createControllerHarness(
			"1",
			new Map([
				["1", createSnapshot("1")],
				["2", createSnapshot("2")],
			]),
			["1", "2"],
		);
		h.controller.handleInput(keys.tab);
		h.controller.handleInput(keys.escape);
		assert.equal(h.closed(), "2");
		// A second escape does not close twice.
		h.controller.handleInput(keys.escape);
		assert.equal(h.closed(), "2");
	});

	it("survives a deleted or empty agent", () => {
		const h = createControllerHarness(
			"1",
			new Map([["1", undefined]]),
			["1"],
		);
		assert.match(h.text(), /no longer available/);

		h.setSnapshot("1", createSnapshot("1", { entries: 0 }));
		h.controller.tick();
		assert.match(h.text(), /No messages yet/);
	});

	it("does not redraw when nothing changed", () => {
		const h = createControllerHarness(
			"1",
			new Map([["1", createSnapshot("1")]]),
			["1"],
		);
		const before = h.renders();
		h.controller.tick();
		h.controller.tick();
		assert.equal(h.renders(), before);
	});
});

/* -------------------------------------------------------------------------- */
/*                          Layout, rules and hints                           */
/* -------------------------------------------------------------------------- */

/** The character the horizontal rules are drawn with. */
const RULE = "─";

/** The body of the test harness is rendered as `line <n>`. */
const BODY_LINE = /^line \d+$/;

/** The index of the usage footer inside a rendered screen. */
function footerIndex(lines: string[]): number {
	return lines.findIndex((line) => line.includes("turns"));
}

/** The body lines of a rendered screen. */
function bodyRows(lines: string[]): string[] {
	return lines.filter((line) => BODY_LINE.test(line));
}

describe("subagent viewer layout", () => {
	it("draws a full width rule between the identity bar and the body", () => {
		const h = createControllerHarness(
			"1",
			new Map([["1", createSnapshot("1", { entries: 20 })]]),
			["1"],
			12,
		);
		const lines = h.lines(80).map(stripAnsi);
		assert.equal(lines[1], RULE.repeat(80));
		assert.equal(visibleWidth(lines[1]), 80);
	});

	it("draws a full width rule between the body and the footer", () => {
		const h = createControllerHarness(
			"1",
			new Map([["1", createSnapshot("1", { entries: 20 })]]),
			["1"],
			12,
		);
		const lines = h.lines(80).map(stripAnsi);
		const footer = footerIndex(lines);
		assert.ok(footer > 0, "the usage footer must be visible");
		assert.equal(lines[footer - 1], RULE.repeat(80));
	});

	it("draws the rules with a theme color of Pi", () => {
		const used: string[] = [];
		const controller = createViewerController(
			{
				theme: createRecordingTheme(used),
				ids: () => ["1"],
				view: () => createSnapshot("1", { entries: 20 }),
				renderBody: (_snapshot, _width, _expanded, _showThinking) => ["body"],
				requestRender: () => {},
				close: () => {},
				rows: () => 12,
			},
			"1",
		);
		const lines = controller.render(80).map(stripAnsi);
		assert.ok(used.includes("borderAccent"), "the rules must use a theme color");
		assert.ok(lines.some((line) => line === RULE.repeat(80)), "the rule must span the whole width");
	});

	it("keeps the rules in place while the body scrolls", () => {
		const h = createControllerHarness(
			"1",
			new Map([["1", createSnapshot("1", { entries: 40 })]]),
			["1"],
			12,
		);
		h.controller.handleInput(keys.home);
		const lines = h.lines(80).map(stripAnsi);
		assert.equal(lines[1], RULE.repeat(80), "the upper rule must not scroll away");
		assert.equal(lines[footerIndex(lines) - 1], RULE.repeat(80), "the lower rule must not scroll away");
		assert.match(lines.join("\n"), /line 1/);
	});

	it("takes the two rules off the viewport of the body", () => {
		const h = createControllerHarness(
			"1",
			new Map([["1", createSnapshot("1", { entries: 40 })]]),
			["1"],
			12,
		);
		const lines = h.lines(80).map(stripAnsi);
		// header + two rules + usage footer + two hint lines
		assert.equal(bodyRows(lines).length, 12 - 6);
		assert.equal(lines.length, 12);
	});

	it("pages by the visible body and not by the whole screen", () => {
		const h = createControllerHarness(
			"1",
			new Map([["1", createSnapshot("1", { entries: 40 })]]),
			["1"],
			12,
		);
		h.controller.handleInput(keys.home);
		assert.equal(bodyRows(h.lines(80).map(stripAnsi))[0], "line 1");
		h.controller.handleInput(keys.pageDown);
		assert.equal(bodyRows(h.lines(80).map(stripAnsi))[0], "line 7");
		h.controller.handleInput(keys.end);
		assert.match(h.text(), /line 40/);
	});

	it("keeps the new message hint while the rules are drawn", () => {
		const h = createControllerHarness(
			"1",
			new Map([["1", createSnapshot("1", { entries: 40, revision: 1 })]]),
			["1"],
			12,
		);
		h.controller.handleInput(keys.up);
		h.setSnapshot("1", createSnapshot("1", { entries: 43, revision: 2 }));
		h.controller.tick();
		const lines = h.lines(80).map(stripAnsi);
		assert.match(lines.join("\n"), /↓ 3 new/);
		assert.equal(lines[1], RULE.repeat(80));
	});
});

describe("subagent viewer hints", () => {
	it("names the Tab hints explicitly", () => {
		const h = createControllerHarness(
			"1",
			new Map([["1", createSnapshot("1")]]),
			["1"],
			12,
		);
		for (const width of [80, 90]) {
			const text = h.text(width);
			assert.match(text, /Tab next agent/, `the Tab hint is missing at ${width} columns`);
			assert.match(text, /Shift\+Tab previous agent/, `the Shift+Tab hint is missing at ${width} columns`);
			assert.match(text, /Esc back/);
			assert.doesNotMatch(text, /Tab agent/, "the vague Tab hint must be gone");
		}
	});

	it("keeps the other hints next to the navigation hints", () => {
		const h = createControllerHarness(
			"1",
			new Map([["1", createSnapshot("1")]]),
			["1"],
			12,
		);
		const text = h.text(90);
		assert.match(text, /Ctrl\+O tools/);
		assert.match(text, /Ctrl\+T thinking/);
		assert.match(text, /↑↓ scroll/);
	});

	it("wraps the hints by group instead of cutting them", () => {
		const h = createControllerHarness(
			"1",
			new Map([["1", createSnapshot("1")]]),
			["1"],
			20,
		);
		for (const width of [40, 50, 60]) {
			const lines = h.lines(width).map(stripAnsi);
			const navigation = lines.filter(
				(line) => line.includes("Tab next agent") || line.includes("Shift+Tab previous agent"),
			);
			assert.ok(navigation.length > 0, `the navigation hints are missing at ${width} columns`);
			assert.match(navigation.join("\n"), /Tab next agent/);
			assert.match(navigation.join("\n"), /Shift\+Tab previous agent/);
			for (const line of navigation) {
				assert.doesNotMatch(line, /…/, `a hint was cut in half at ${width} columns`);
			}
			assert.match(lines.join("\n"), /Esc back/, `the exit hint is missing at ${width} columns`);
		}
	});

	it("keeps the navigation hints whole on a very narrow terminal", () => {
		const h = createControllerHarness(
			"1",
			new Map([["1", createSnapshot("1")]]),
			["1"],
			20,
		);
		const lines = h.lines(24).map(stripAnsi);
		assert.match(lines.join("\n"), /Tab next agent/);
		assert.match(lines.join("\n"), /Shift\+Tab previous agent/);
		assert.match(lines.join("\n"), /Esc back/);
	});

	it("never overflows on short or narrow terminals", () => {
		for (const rows of [1, 2, 3, 4, 5, 6, 7, 8, 10]) {
			for (const width of [12, 20, 40, 80, 120]) {
				const h = createControllerHarness(
					"1",
					new Map([["1", createSnapshot("1", { entries: 30 })]]),
					["1"],
					rows,
				);
				const lines = h.lines(width);
				assert.equal(lines.length, rows, `wrong number of lines at ${rows} rows / ${width} columns`);
				for (const line of lines) {
					assert.ok(visibleWidth(line) <= width, `line too wide at ${rows} rows / ${width} columns`);
				}
			}
		}
	});

	it("keeps at least one body row on a short terminal", () => {
		for (const rows of [2, 3, 4, 5, 6, 7]) {
			const h = createControllerHarness(
				"1",
				new Map([["1", createSnapshot("1", { entries: 30 })]]),
				["1"],
				rows,
			);
			assert.ok(bodyRows(h.lines(80).map(stripAnsi)).length >= 1, `no body row at ${rows} rows`);
		}
	});
});

/* -------------------------------------------------------------------------- */
/*                              Pi integration                                 */
/* -------------------------------------------------------------------------- */

interface ViewerHarness {
	/** The component the overlay renders. */
	component: { render: (width: number) => string[]; handleInput: (data: string) => void; invalidate: () => void; dispose: () => void };
	/** Options the overlay was created with. */
	overlayOptions: unknown;
	/** How often the snapshot provider was asked. */
	viewCalls: () => number;
	/** How often a redraw was requested. */
	renders: () => number;
	/** Whether the renderer was disposed. */
	rendererDisposed: () => boolean;
	/** Resolves once the viewer closed. */
	result: Promise<string>;
}

function createViewerHarness(
	initialId: string,
	snapshots: Map<string, ViewerSnapshot | undefined>,
	ids: string[],
	options?: { signal?: AbortSignal },
): ViewerHarness {
	let component: ViewerHarness["component"] | undefined;
	let overlayOptions: unknown;
	let viewCalls = 0;
	let renders = 0;
	let rendererDisposed = false;

	const tui = {
		requestRender: () => {
			renders++;
		},
		terminal: { rows: 24, columns: 100 },
	};
	const keybindings = {
		matches: (data: string, binding: string) =>
			binding === "app.thinking.toggle"
				? matchesKey(data, Key.ctrl("t"))
				: binding === "app.tools.expand"
					? matchesKey(data, Key.ctrl("o"))
					: false,
	};
	const ctx = {
		mode: "tui",
		ui: {
			custom: (factory: (tui: unknown, theme: Theme, keybindings: unknown, done: (value: string) => void) => unknown, options?: unknown) =>
				new Promise<string>((resolve) => {
					overlayOptions = options;
					component = factory(tui, createTheme(), keybindings, (value) => {
						// Pi disposes the overlay component once it is done.
						resolve(value);
						component?.dispose?.();
					}) as ViewerHarness["component"];
				}),
		},
	} as unknown as ExtensionCommandContext;

	const result = openAgentViewer(
		ctx,
		initialId,
		() => ids,
		(id) => {
			viewCalls++;
			return snapshots.get(id);
		},
		{
			pollIntervalMs: 5,
			signal: options?.signal,
			createRenderer: () => ({
				render: (snapshot: ViewerSnapshot) => snapshot.entries.map((_entry, index) => `entry ${index + 1}`),
				dispose: () => {
					rendererDisposed = true;
				},
			}),
		},
	);

	assert.ok(component, "the overlay component must be created synchronously");
	return {
		component: component!,
		get overlayOptions() {
			return overlayOptions;
		},
		viewCalls: () => viewCalls,
		renders: () => renders,
		rendererDisposed: () => rendererDisposed,
		result,
	};
}

describe("openAgentViewer", () => {
	it("opens a full-screen overlay and returns the last viewed id", async () => {
		const h = createViewerHarness(
			"2",
			new Map([
				["1", createSnapshot("1")],
				["2", createSnapshot("2")],
			]),
			["1", "2"],
		);
		assert.deepEqual(h.overlayOptions, {
			overlay: true,
			overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 },
		});

		h.component.handleInput(keys.tab);
		h.component.handleInput(keys.escape);
		assert.equal(await h.result, "1");
	});

	it("polls the snapshot provider while it is open and stops on close", async () => {
		const snapshots = new Map<string, ViewerSnapshot | undefined>([["1", createSnapshot("1")]]);
		const h = createViewerHarness("1", snapshots, ["1"]);
		const before = h.viewCalls();
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.ok(h.viewCalls() > before, "the viewer must poll the provider");

		h.component.handleInput(keys.escape);
		await h.result;
		const afterClose = h.viewCalls();
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal(h.viewCalls(), afterClose, "the viewer must stop polling after it closed");
		assert.equal(h.rendererDisposed(), true, "the renderer must be disposed");
	});

	it("rebuilds the history when the theme changes", async () => {
		let built = 0;
		let themed: ViewerHarness["component"] | undefined;
		const tui = { requestRender: () => {}, terminal: { rows: 24, columns: 100 } };
		const ctx = {
			mode: "tui",
			ui: {
				custom: (factory: (tui: unknown, theme: Theme, keybindings: unknown, done: (value: string) => void) => unknown) =>
					new Promise<string>((resolve) => {
						themed = factory(tui, createTheme(), { matches: () => false }, resolve) as ViewerHarness["component"];
					}),
			},
		} as unknown as ExtensionCommandContext;
		const pending = openAgentViewer(
			ctx,
			"1",
			() => ["1"],
			() => createSnapshot("1"),
			{
				createRenderer: () => {
					built++;
					return { render: () => ["body"], dispose: () => {} };
				},
			},
		);
		assert.equal(built, 1);
		// Pi invalidates the overlay when the theme changes: the renderer
		// caches the rendered lines, so it has to be rebuilt.
		themed?.invalidate();
		assert.equal(built, 2, "the renderer must be rebuilt after an invalidation");
		themed?.handleInput(keys.escape);
		await pending;
	});

	it("does nothing outside of the interactive mode", async () => {
		const ctx = { mode: "rpc", ui: { custom: () => { throw new Error("must not be called"); } } } as unknown as ExtensionCommandContext;
		assert.equal(await openAgentViewer(ctx, "1", () => ["1"], () => undefined), "1");
	});

	it("closes the viewer when the session ends", async () => {
		const controller = new AbortController();
		const h = createViewerHarness(
			"1",
			new Map([["1", createSnapshot("1")]]),
			["1"],
			{ signal: controller.signal },
		);
		controller.abort();
		assert.equal(await h.result, "1");
		const afterClose = h.viewCalls();
		await new Promise((resolve) => setTimeout(resolve, 30));
		assert.equal(h.viewCalls(), afterClose, "the viewer must stop polling after the session ended");
	});

	it("does not open an overlay when the session already ended", async () => {
		const controller = new AbortController();
		controller.abort();
		const ctx = {
			mode: "tui",
			ui: { custom: () => { throw new Error("must not be called"); } },
		} as unknown as ExtensionCommandContext;
		assert.equal(
			await openAgentViewer(ctx, "1", () => ["1"], () => undefined, { signal: controller.signal }),
			"1",
		);
	});

	it("uses a poll interval inside the documented range", () => {
		assert.ok(VIEWER_POLL_INTERVAL_MS >= 150 && VIEWER_POLL_INTERVAL_MS <= 250);
	});
});
