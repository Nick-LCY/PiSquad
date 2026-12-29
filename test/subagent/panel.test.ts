import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	formatTokens,
	openSubagentPanel,
	type PanelRow,
	type PanelViewerOpener,
} from "../../.pi/extensions/subagent/panel.js";
import { openAgentViewer } from "../../.pi/extensions/subagent/viewer.js";
import type { ViewerSnapshot } from "../../.pi/extensions/subagent/viewer-data.js";

type View = { render: (width: number) => string[]; invalidate: () => void; dispose: () => void };
type InputHandler = (data: string) => { consume?: boolean; data?: string } | undefined;
const key = { up: "\x1b[A", down: "\x1b[B", left: "\x1b[D", right: "\x1b[C", enter: "\r", escape: "\x1b", tab: "\t" };

type ViewerCall = { initialId: string; ids: string[]; signal?: AbortSignal };

function createHarness(
	rows: PanelRow[],
	terminalRows = 18,
	initialDraft = "draft",
	options?: {
		withViewer?: boolean;
		openViewer?: PanelViewerOpener;
		sessionId?: string;
		signal?: AbortSignal;
		liveness?: () => boolean;
	},
) {
	let view: View | undefined;
	let listener: InputHandler | undefined;
	let listenerRemoved = false;
	let draft = initialDraft;
	let widgetKey: string | undefined;
	let placement: string | undefined;
	let customCalls = 0;
	let listCalls = 0;
	let sessionId = options?.sessionId;
	let failWidgetInstall = false;
	const killed: string[] = [];
	const deleted: string[] = [];
	const colors: string[] = [];
	const widgetHistory: boolean[] = [];
	const viewerCalls: ViewerCall[] = [];
	let resolveViewer: ((id: string) => void) | undefined;
	const tui = { requestRender() {}, terminal: { rows: terminalRows } };
	const theme = {
		colors: { selectedBg: "default-bg", text: "terminal-fg", accent: "accent-color" },
		fg: (color: string, text: string) => { colors.push(color); return `\x1b[38;5;33m${text}\x1b[39m`; },
		bg: (color: string, text: string) => color === "selectedBg" ? `\x1b[49m${text}\x1b[49m` : `\x1b[48;5;196m${text}\x1b[49m`,
		bold: (text: string) => text,
		style: (text: string, options: { fg?: string; bg?: string; bold?: boolean }) => {
			colors.push(String(options.bg ?? ""));
			const backgroundCode = options.bg === "accent-color" ? 196 : 236;
			return `\x1b[48;5;${backgroundCode}m${options.fg ? "\x1b[38;5;33m" : ""}${text}\x1b[0m`;
		},
	};
	const ctx = {
		mode: "tui",
		ui: {
			setWidget: (name: string, content: ((tui: never, theme: never) => View) | undefined, options?: { placement?: string }) => {
				if (failWidgetInstall && content) throw new Error("host is gone");
				widgetKey = content ? name : undefined;
				placement = content ? options?.placement : placement;
				widgetHistory.push(!!content);
				if (!content) {
					view?.dispose();
					view = undefined;
					return;
				}
				view = content(tui as never, theme as never);
			},
			onTerminalInput: (handler: InputHandler) => {
				listener = handler;
				return () => { listener = undefined; listenerRemoved = true; };
			},
			getEditorText: () => draft,
			custom: () => { customCalls++; return Promise.resolve(undefined); },
		},
		sessionManager: { getSessionId: () => sessionId },
	} as unknown as ExtensionCommandContext;

	const snapshot = (id: string): ViewerSnapshot => ({
		id,
		agent: "builder",
		model: "test/model",
		status: "running",
		turns: 1,
		context: "0%/1M",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		entries: [],
		revision: 1,
	});

	const defaultViewer: PanelViewerOpener = async (_ctx, initialId, ids, _view, viewerOptions) => {
		viewerCalls.push({ initialId, ids: ids(), signal: viewerOptions?.signal });
		return new Promise<string>((resolve) => { resolveViewer = resolve; });
	};

	const pending = openSubagentPanel(ctx, {
		list: () => { listCalls++; return rows; },
		kill: (id) => { killed.push(id); },
		delete: (id) => { deleted.push(id); },
		view: options?.withViewer ? (id) => snapshot(id) : undefined,
		liveness: options?.liveness,
	}, { openViewer: options?.openViewer ?? defaultViewer, signal: options?.signal });
	// An already aborted signal means that no panel is opened at all.
	assert.ok(view || options?.signal?.aborted === true);
	return {
		get view() { return view!; },
		get widgetKey() { return widgetKey; },
		get placement() { return placement; },
		get listenerRemoved() { return listenerRemoved; },
		get customCalls() { return customCalls; },
		get draft() { return draft; },
		get widgetHistory() { return widgetHistory; },
		get viewerCalls() { return viewerCalls; },
		get listCalls() { return listCalls; },
		killed,
		deleted,
		colors,
		input(data: string) {
			const result = listener?.(data);
			if (!result?.consume) draft += data;
			return !!result?.consume;
		},
		resolveViewer(id: string) { resolveViewer?.(id); },
		setSessionId(id: string) { sessionId = id; },
		failWidgetInstall() { failWidgetInstall = true; },
		close: async () => { listener?.(key.escape); await pending; },
	};
}

const stripAnsi = (text: string) => text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
const sampleRows = (): PanelRow[] => [
	{ id: "idle-1", agent: "builder", status: "idle", turns: 0, context: "0%/1M" },
	{ id: "run-2", agent: "researcher", status: "running", turns: 3, context: "20%/1M", runKey: "epoch-2" },
	{ id: "wait-3", agent: "reviewer", status: "suspended", turns: 4, context: "67%/200k", runKey: "epoch-3" },
];

const tokenRows = (): PanelRow[] => [
	{ id: "a", agent: "Builder", status: "running", turns: 2, context: "0%/8k", tokens: 1200 },
	{ id: "long-agent-id", agent: "Review-group", status: "suspended", turns: 128, context: "92%/200k", tokens: 12_345_678 },
	{ id: "3", agent: "研究组", status: "idle", turns: 11, context: "100%/1M", tokens: 0 },
];

/** Header column labels and their visible start offsets. */
function headerColumns(header: string): { label: string; start: number }[] {
	const labels = ["ID", "Agent", "Status", "Turns", "Tokens", "Context"];
	const found: { label: string; start: number }[] = [];
	for (const label of labels) {
		const index = header.indexOf(label);
		if (index >= 0) found.push({ label, start: visibleWidth(header.slice(0, index)) });
	}
	return found;
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("subagent panel", () => {
	it("renders a full-width table above the editor and preserves its draft and focus", async () => {
		const h = createHarness(sampleRows(), 25, "unsubmitted draft");
		assert.equal(h.placement, "aboveEditor");
		assert.equal(h.customCalls, 0);
		assert.ok(h.widgetKey);
		const lines = h.view.render(90).map(stripAnsi);
		assert.ok(lines.every((line) => visibleWidth(line) === 90));
		assert.ok(lines[0]!.startsWith("╭") && lines[0]!.endsWith("╮"));
		assert.match(lines.join("\n"), /Context/);
		assert.equal(h.input("x"), false);
		assert.equal(h.draft, "unsubmitted draftx");
		await h.close();
		assert.equal(h.widgetKey, undefined);
		assert.equal(h.listenerRemoved, true);
		assert.equal(h.draft, "unsubmitted draftx");
	});

	it("keeps the longest IDs complete when space allows and truncates only at narrower widths", async () => {
		const rows: PanelRow[] = [
			{ id: "frontend-auth-worker-2026", agent: "Frontend authentication worker", status: "running", turns: 2, context: "0%/8k", runKey: 1 },
			{ id: "b", agent: "reviewer", status: "suspended", turns: 128, context: "92%/200k", runKey: 2 },
		];
		const h = createHarness(rows, 25);
		const wide = h.view.render(140).map(stripAnsi).join("\n");
		assert.match(wide, /frontend-auth-worker-2026/);
		assert.match(wide, /Frontend authentication worker/);
		const fitWidth = h.view.render(90).map(stripAnsi).join("\n");
		assert.match(fitWidth, /frontend-auth-worker-2026/);
		const narrow = h.view.render(36).map(stripAnsi).join("\n");
		assert.ok(narrow.includes("frontend-auth"));
		assert.ok(!narrow.includes("frontend-auth-worker-2026"));
		assert.ok(h.view.render(36).every((line) => visibleWidth(line) === 36));
		await h.close();
	});

	it("uses actual resized width without a centered maximum and keeps the right border", async () => {
		const h = createHarness(sampleRows(), 20);
		for (const width of [140, 90, 50, 32]) {
			const lines = h.view.render(width).map(stripAnsi);
			assert.ok(lines.every((line) => visibleWidth(line) === width));
			assert.ok(lines[0]!.startsWith("╭") && lines[0]!.endsWith("╮"));
			assert.ok(lines.at(-1)!.startsWith("╰") && lines.at(-1)!.endsWith("╯"));
		}
		await h.close();
	});

	it("keeps short and long values aligned under each header", async () => {
		const h = createHarness(tokenRows(), 25);
		h.input(key.tab);
		for (const width of [140, 90, 50]) {
			const lines = h.view.render(width).map(stripAnsi);
			const header = lines.find((line) => line.includes("ID") && line.includes("Agent"));
			assert.ok(header);
			const columns = headerColumns(header!);
			const rows: { finder: string; values: Record<string, string> }[] = [
				{ finder: "› a", values: { ID: "a", Agent: "Builder", Status: "Running", Turns: "2", Tokens: "1.2k", Context: "0%/8k" } },
				{ finder: "long-", values: { ID: "long-agent-id", Agent: "Review-group", Status: "Suspended", Turns: "128", Tokens: "12.3M", Context: "92%/200k" } },
				{ finder: "研究", values: { ID: "3", Agent: "研究组", Status: "Idle", Turns: "11", Tokens: "0", Context: "100%/1M" } },
			];
			for (const row of rows) {
				const line = lines.find((candidate) => candidate.includes(row.finder));
				assert.ok(line, `missing ${row.finder} row at ${width}`);
				let cursor = 0;
				for (const column of columns) {
					const value = row.values[column.label]!;
					const index = line!.indexOf(value, cursor);
					assert.ok(index >= 0, `missing ${column.label} value ${value} at ${width}`);
					const valueStart = visibleWidth(line!.slice(0, index));
					const valueEnd = visibleWidth(line!.slice(0, index + value.length));
					if (column.label === "Turns" || column.label === "Tokens") {
						assert.equal(valueEnd, column.start + column.label.length, `${row.finder} ${column.label} at ${width}`);
					} else {
						assert.equal(valueStart, column.start, `${row.finder} ${column.label} at ${width}`);
					}
					cursor = index + value.length;
				}
			}
		}
		await h.close();
	});

	it("folds secondary headers at 50 columns while preserving ID and Status", async () => {
		const longId = "x".repeat(55);
		const h = createHarness([
			{ id: longId, agent: "worker", status: "running", turns: 0, context: "0%/8k", runKey: "long" },
		]);
		const lines = h.view.render(50).map(stripAnsi);
		const header = lines.find((line) => line.includes("ID"));
		const row = lines.find((line) => line.includes("› "));
		assert.ok(header);
		assert.ok(header.includes("ID") && header.includes("Status"));
		assert.ok(!header.includes("Agent") && !header.includes("Turns") && !header.includes("Context"));
		assert.ok(row?.includes("…"));
		assert.ok(lines.every((line) => visibleWidth(line) === 50));
		await h.close();
	});

	it("keeps the selected background continuous through a 55-character ID ellipsis and right padding", async () => {
		const longId = "x".repeat(55);
		const h = createHarness([
			{ id: longId, agent: "worker", status: "running", turns: 0, context: "0%/8k", runKey: "long" },
		], 25);
		const selectedLine = h.view.render(50).find((line) => stripAnsi(line).includes("› "));
		assert.ok(selectedLine && stripAnsi(selectedLine).includes("…"));
		assert.ok(selectedLine);
		const cells: boolean[] = [];
		let background = false;
		for (let index = 0; index < selectedLine!.length;) {
			if (selectedLine![index] === "\x1b" && selectedLine![index + 1] === "[") {
				const end = selectedLine!.indexOf("m", index);
				const code = selectedLine!.slice(index + 2, end);
				if (code === "0") background = false;
				if (code.includes("48;5;236") || code.includes("48;5;196")) background = true;
				index = end + 1;
				continue;
			}
			const codePoint = String.fromCodePoint(selectedLine!.codePointAt(index)!);
			const width = visibleWidth(codePoint);
			for (let column = 0; column < width; column++) cells.push(background);
			index += codePoint.length;
		}
		const leftBorder = cells.indexOf(false);
		const rightBorder = cells.lastIndexOf(false);
		assert.ok(leftBorder >= 0 && rightBorder > leftBorder);
		assert.ok(cells.slice(leftBorder + 1, rightBorder).every(Boolean), "selected background must cover all cells through the right padding");
		await h.close();
	});

	it("retains confirmations, selection, actions and stale-run guards through the widget listener", async () => {
		const h = createHarness(sampleRows(), 25);
		assert.equal(h.input("K"), true);
		assert.match(h.view.render(90).map(stripAnsi).join("\n"), /› Cancel/);
		assert.equal(h.input(key.enter), true);
		assert.deepEqual(h.killed, []);
		assert.equal(h.input("K"), true);
		assert.equal(h.input(key.tab), true);
		assert.equal(h.input(key.enter), true);
		await Promise.resolve();
		assert.deepEqual(h.killed, ["run-2"]);
		await h.close();

		const rows = sampleRows();
		const stale = createHarness(rows, 25);
		stale.input("K");
		rows[1]!.runKey = "new-run";
		stale.input(key.right);
		stale.input(key.enter);
		assert.deepEqual(stale.killed, []);
		assert.match(stale.view.render(90).map(stripAnsi).join("\n"), /Selection changed; action cancelled/);
		await stale.close();
	});

	it("keeps the rounded border and widget within short terminal/editor space", async () => {
		for (const [width, height] of [[42, 20], [12, 9], [8, 6], [6, 5]] as const) {
			const h = createHarness(sampleRows(), height, "draft");
			const lines = h.view.render(width).map(stripAnsi);
			assert.ok(lines.every((line) => visibleWidth(line) <= width));
			assert.ok(lines.length <= Math.max(0, height - 3 - (height > 6 ? 1 : 0)));
			if (lines.length >= 3) {
				assert.ok(lines[0]!.startsWith("╭") && lines[0]!.endsWith("╮"));
				assert.ok(lines.at(-1)!.startsWith("╰") && lines.at(-1)!.endsWith("╯"));
			}
			await h.close();
		}
	});
});

describe("subagent panel token column", () => {
	it("formats cumulative tokens with a compact k/M notation", () => {
		assert.equal(formatTokens(undefined), "-");
		assert.equal(formatTokens(0), "0");
		assert.equal(formatTokens(7), "7");
		assert.equal(formatTokens(999), "999");
		assert.equal(formatTokens(1000), "1k");
		assert.equal(formatTokens(1200), "1.2k");
		assert.equal(formatTokens(1500), "1.5k");
		assert.equal(formatTokens(12_345), "12.3k");
		assert.equal(formatTokens(999_999), "1M");
		assert.equal(formatTokens(1_000_000), "1M");
		assert.equal(formatTokens(1_500_000), "1.5M");
		assert.equal(formatTokens(12_345_678), "12.3M");
	});

	it("places the Tokens column between Turns and Context", async () => {
		const h = createHarness(tokenRows(), 25);
		const lines = h.view.render(120).map(stripAnsi);
		const header = lines.find((line) => line.includes("ID") && line.includes("Agent"));
		assert.ok(header);
		const order = ["Turns", "Tokens", "Context"].map((label) => header!.indexOf(label));
		assert.ok(order.every((index) => index >= 0));
		assert.ok(order[0]! < order[1]! && order[1]! < order[2]!);
		const row = lines.find((line) => line.includes("long-agent-id"));
		assert.ok(row?.includes("12.3M"));
		await h.close();
	});

	it("shows a dash when a row carries no token total", async () => {
		const h = createHarness(sampleRows(), 25);
		const lines = h.view.render(120).map(stripAnsi);
		const header = lines.find((line) => line.includes("ID") && line.includes("Agent"));
		assert.ok(header?.includes("Tokens"));
		const tokensColumn = headerColumns(header!).find((column) => column.label === "Tokens");
		assert.ok(tokensColumn);
		const row = lines.find((line) => line.includes("run-2"));
		assert.ok(row);
		const cell = row!.slice(tokensColumn!.start, tokensColumn!.start + 6);
		assert.equal(cell.trim(), "-");
		await h.close();
	});

	it("drops the Tokens column on narrow layouts and keeps the previous column set", async () => {
		const h = createHarness(tokenRows(), 25);
		h.input(key.tab);
		const wide = h.view.render(90).map(stripAnsi);
		const wideHeader = wide.find((line) => line.includes("ID") && line.includes("Agent"));
		assert.ok(wideHeader?.includes("Tokens") && wideHeader.includes("Turns"));
		const narrow = h.view.render(50).map(stripAnsi);
		const narrowHeader = narrow.find((line) => line.includes("ID") && line.includes("Agent"));
		assert.ok(narrowHeader);
		assert.ok(!narrowHeader!.includes("Tokens"));
		assert.ok(narrowHeader!.includes("Turns"));
		assert.ok(narrow.every((line) => visibleWidth(line) === 50));
		await h.close();
	});
});

describe("subagent panel viewer navigation", () => {
	it("opens the read-only viewer on Enter and restores the list afterwards", async () => {
		const h = createHarness(sampleRows(), 25, "draft", { withViewer: true });
		h.input(key.tab);
		h.input(key.down);
		assert.equal(h.input(key.enter), true);
		await tick();
		assert.equal(h.viewerCalls.length, 1);
		assert.equal(h.viewerCalls[0]!.initialId, "wait-3");
		assert.deepEqual(h.viewerCalls[0]!.ids, ["run-2", "wait-3", "idle-1"]);
		// 查看器打开期间面板浮层被摘掉，键盘也交给查看器。
		assert.deepEqual(h.widgetHistory, [true, false]);
		h.resolveViewer("run-2");
		await tick();
		await tick();
		assert.deepEqual(h.widgetHistory, [true, false, true]);
		const restored = h.view.render(90).map(stripAnsi);
		assert.match(restored.join("\n"), /› run-2/);
		// 过滤状态保留：idle 实例仍然可见。
		assert.match(restored.join("\n"), /idle-1/);
		await h.close();
	});

	it("passes only the visible rows to the viewer and keeps the filter afterwards", async () => {
		const h = createHarness(sampleRows(), 25, "draft", { withViewer: true });
		assert.equal(h.input(key.enter), true);
		await tick();
		assert.deepEqual(h.viewerCalls[0]!.ids, ["run-2", "wait-3"]);
		h.resolveViewer("run-2");
		await tick();
		await tick();
		const restored = h.view.render(90).map(stripAnsi).join("\n");
		assert.ok(!restored.includes("idle-1"));
		await h.close();
	});

	it("does not open the viewer while a kill or delete confirmation is pending", async () => {
		const h = createHarness(sampleRows(), 25, "draft", { withViewer: true });
		assert.equal(h.input("K"), true);
		assert.equal(h.input(key.enter), true);
		await tick();
		assert.equal(h.viewerCalls.length, 0);
		assert.deepEqual(h.killed, []);
		await h.close();
	});

	it("does not open the viewer when no snapshot source is wired", async () => {
		const h = createHarness(sampleRows(), 25, "draft");
		assert.equal(h.input(key.enter), false);
		await tick();
		assert.equal(h.viewerCalls.length, 0);
		await h.close();
	});

	it("mentions the viewer in the English hint only when a snapshot source exists", async () => {
		const withViewer = createHarness(sampleRows(), 25, "draft", { withViewer: true });
		const hinted = withViewer.view.render(120).map(stripAnsi).join("\n");
		assert.match(hinted, /Enter open/);
		await withViewer.close();

		const without = createHarness(sampleRows(), 25, "draft");
		const plain = without.view.render(120).map(stripAnsi).join("\n");
		assert.ok(!plain.includes("Enter open"));
		await without.close();
	});
});

describe("subagent panel viewer lifecycle", () => {
	it("does not read the list on every keypress", async () => {
		const h = createHarness(sampleRows(), 25);
		const before = h.listCalls;
		h.input(key.down);
		h.input(key.up);
		h.input(key.tab);
		h.input(key.tab);
		h.input("j");
		h.input("k");
		assert.equal(h.listCalls, before, "movement keys must not re-read the list");
		await h.close();
	});

	it("re-reads the list exactly at the run capture and at the confirmation decision", async () => {
		const h = createHarness(sampleRows(), 25);
		const before = h.listCalls;
		h.input("K");
		assert.equal(h.listCalls, before + 1, "capturing a run key re-reads the list");
		h.input(key.right);
		assert.equal(h.listCalls, before + 1, "choosing the confirmation does not re-read the list");
		h.input(key.enter);
		assert.equal(h.listCalls, before + 2, "the confirmation decision re-reads the list");
		await h.close();
	});

	it("pauses the list refresh while the viewer is open", async () => {
		const h = createHarness(sampleRows(), 25, "draft", { withViewer: true });
		h.input(key.enter);
		await tick();
		assert.equal(h.viewerCalls.length, 1);
		const during = h.listCalls;
		await new Promise((resolve) => setTimeout(resolve, 1200));
		assert.equal(h.listCalls, during, "the list refresh must be paused while the viewer is open");
		h.resolveViewer("run-2");
		await tick();
		await tick();
		const after = h.listCalls;
		await new Promise((resolve) => setTimeout(resolve, 1200));
		assert.ok(h.listCalls > after, "the list refresh resumes after the viewer closes");
		await h.close();
	});

	it("does not re-mount the list after the session changed", async () => {
		const h = createHarness(sampleRows(), 25, "draft", { withViewer: true, sessionId: "session-a" });
		h.input(key.enter);
		await tick();
		assert.equal(h.viewerCalls.length, 1);
		h.setSessionId("session-b");
		h.resolveViewer("run-2");
		await tick();
		await tick();
		assert.equal(h.widgetHistory.filter(Boolean).length, 1, "the list must not be mounted into the new session");
		assert.equal(h.widgetHistory.at(-1), false);
		await h.close();
		assert.equal(h.listenerRemoved, true, "the input subscription must be released");
	});

	it("closes the panel when the host refuses to re-mount the widget", async () => {
		const h = createHarness(sampleRows(), 25, "draft", { withViewer: true });
		h.input(key.enter);
		await tick();
		h.failWidgetInstall();
		h.resolveViewer("run-2");
		await tick();
		await tick();
		assert.equal(h.widgetHistory.filter(Boolean).length, 1, "no list may be mounted after the host failed");
		await h.close();
		assert.equal(h.listenerRemoved, true, "the input subscription must be released");
	});

	it("keeps the filter, the selection and the keyboard after the viewer returns", async () => {
		const h = createHarness(sampleRows(), 25, "unsubmitted", { withViewer: true });
		h.input(key.tab);
		h.input(key.down);
		h.input(key.enter);
		await tick();
		assert.equal(h.viewerCalls[0]!.initialId, "wait-3");
		h.resolveViewer("idle-1");
		await tick();
		await tick();
		const restored = h.view.render(90).map(stripAnsi).join("\n");
		assert.match(restored, /› idle-1/, "the last viewed id becomes the selection");
		h.input(key.down);
		const moved = h.view.render(90).map(stripAnsi).join("\n");
		assert.notEqual(moved, restored, "the keyboard still drives the list");
		assert.equal(h.draft, "unsubmitted", "the editor draft must stay untouched");
		await h.close();
	});
});

describe("subagent panel shutdown protection", () => {
	it("hands the abort signal to the viewer", async () => {
		const controller = new AbortController();
		const h = createHarness(sampleRows(), 25, "draft", { withViewer: true, signal: controller.signal });
		h.input(key.enter);
		await tick();
		assert.equal(h.viewerCalls[0]!.signal, controller.signal);
		h.resolveViewer("run-2");
		await tick();
		await tick();
		await h.close();
	});

	it("closes the panel when the abort signal fires", async () => {
		const controller = new AbortController();
		const h = createHarness(sampleRows(), 25, "draft", { signal: controller.signal });
		controller.abort();
		await tick();
		assert.equal(h.widgetHistory.at(-1), false, "the panel widget must be removed");
		assert.equal(h.listenerRemoved, true, "the input subscription must be released");
		await h.close();
	});

	it("does not re-mount the list when the signal aborted while the viewer was open", async () => {
		const controller = new AbortController();
		const h = createHarness(sampleRows(), 25, "draft", { withViewer: true, signal: controller.signal });
		h.input(key.enter);
		await tick();
		assert.equal(h.viewerCalls.length, 1);
		controller.abort();
		await tick();
		h.resolveViewer("run-2");
		await tick();
		await tick();
		assert.equal(h.widgetHistory.filter(Boolean).length, 1, "the old list must not be mounted again");
		assert.equal(h.listenerRemoved, true, "the input subscription must be released");
		await h.close();
	});

	it("stops the list refresh when the liveness probe reports a dead session", async () => {
		let alive = true;
		const h = createHarness(sampleRows(), 25, "draft", { liveness: () => alive });
		alive = false;
		await new Promise((resolve) => setTimeout(resolve, 1200));
		assert.equal(h.widgetHistory.at(-1), false, "the panel must close itself");
		assert.equal(h.listenerRemoved, true, "the input subscription must be released");
		await h.close();
	});

	it("does not re-mount the list when the liveness probe fails while the viewer was open", async () => {
		let alive = true;
		const h = createHarness(sampleRows(), 25, "draft", { withViewer: true, liveness: () => alive });
		h.input(key.enter);
		await tick();
		alive = false;
		h.resolveViewer("run-2");
		await tick();
		await tick();
		assert.equal(h.widgetHistory.filter(Boolean).length, 1, "the old list must not be mounted again");
		await h.close();
	});

	it("does not open a panel when the signal is already aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		const h = createHarness(sampleRows(), 25, "draft", { signal: controller.signal });
		assert.equal(h.widgetHistory.length, 0, "no panel may be mounted");
		await h.close();
	});
});

describe("subagent viewer abort support", () => {
	it("closes the viewer overlay when the abort signal fires", async () => {
		const controller = new AbortController();
		let component: { dispose?(): void } | undefined;
		let rendererDisposed = false;
		const tui = { requestRender() {}, terminal: { rows: 24, columns: 100 } };
		const theme = {
			colors: { selectedBg: "default-bg", text: "terminal-fg", accent: "accent-color" },
			fg: (_color: string, text: string) => text,
			bg: (_color: string, text: string) => text,
			bold: (text: string) => text,
			style: (text: string) => text,
		};
		const keybindings = { matches: () => false };
		const ctx = {
			mode: "tui",
			ui: {
				custom: (factory: (...args: any[]) => unknown) =>
					new Promise<string>((resolve) => {
						component = factory(tui, theme, keybindings, (value: string) => {
							resolve(value);
							component?.dispose?.();
						}) as { dispose?(): void };
					}),
			},
		} as unknown as ExtensionCommandContext;

		const result = openAgentViewer(ctx, "run-2", () => ["run-2"], () => undefined, {
			createRenderer: () => ({
				render: () => [],
				dispose: () => { rendererDisposed = true; },
			}),
			signal: controller.signal,
		});
		assert.ok(component, "the overlay component must be created synchronously");
		controller.abort();
		assert.equal(await result, "run-2", "the viewer resolves with the id that was shown last");
		assert.equal(rendererDisposed, true, "the renderer must be released");
	});
});
