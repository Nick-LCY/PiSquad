/**
 * Full-screen read-only viewer for one sub-agent.
 *
 * The viewer is a *view*, never a second runtime:
 *
 *   - it never starts a pi process and never talks to a model,
 *   - it only reads the snapshots that the caller hands over (`view(id)`),
 *   - every key it handles is a local view concern (scroll, expand, switch).
 *
 * It lives in a native Pi overlay (`ctx.ui.custom({ overlay: true })`) that
 * covers the whole terminal (width 100%, maxHeight 100%, margin 0) and
 * renders exactly as many lines as the terminal has rows, so the editor
 * below is hidden while the viewer is open. The editor keeps its draft and
 * its focus is taken over by the overlay - nothing of the editor is touched.
 *
 * Layout (top to bottom)
 *
 *   header     identity of the viewed agent: id, template, status, model
 *   separator  a full width rule that separates the identity bar from the
 *              body (it is chrome, it never scrolls with the body)
 *   body       the rendered history (native Pi message components)
 *   separator  a full width rule between the body and the footer
 *   footer     usage (in / out / cache read / cache write), turns, context
 *   hints      key hints plus the "new messages" hint while scrolled up
 *
 * The separators are drawn with the theme's border color and span the whole
 * width of the overlay. On very short terminals the chrome degrades in a
 * fixed order (extra hint lines, the bottom separator, the top separator,
 * the usage footer, the last hint line) so that the body always keeps at
 * least one row and the overlay never overflows the terminal.
 *
 * The body behaves like a chat log: it follows the newest entry until the
 * user scrolls away and then keeps its position while new entries arrive
 * (a hint tells the user how many messages are waiting below).
 */

import type { ExtensionCommandContext, Theme } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import type { ViewerSnapshot } from "./viewer-data.js";
import { createViewerRenderer, type ViewerRenderer } from "./viewer-render.js";

/* -------------------------------------------------------------------------- */
/*                                 Constants                                  */
/* -------------------------------------------------------------------------- */

/** How often the snapshot of the viewed agent is polled (ms). */
export const VIEWER_POLL_INTERVAL_MS = 200;

/** Smallest terminal height that still shows the hint line. */
const MIN_HEIGHT_WITH_HINTS = 4;

/** Smallest terminal height that still shows the usage footer. */
const MIN_HEIGHT_WITH_FOOTER = 3;

/** The character the horizontal rules are drawn with. */
const SEPARATOR_CHAR = "─";

/** Separator between two hints of the same group. */
const HINT_SEPARATOR = " · ";

/** Pi's own app keybindings the viewer honours. */
const THINKING_TOGGLE_BINDING = "app.thinking.toggle";
const TOOLS_EXPAND_BINDING = "app.tools.expand";

/* -------------------------------------------------------------------------- */
/*                                  Types                                     */
/* -------------------------------------------------------------------------- */

/** Usage counters of one snapshot. */
interface UsageView {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

/**
 * The chrome of the overlay (everything but the body).
 *
 * The two rules belong to the chrome: they are always drawn at the same
 * place and they never scroll with the history.
 */
interface ViewerLayout {
	/** Whether the rule under the identity bar is drawn. */
	topSeparator: boolean;
	/** Whether the rule above the footer and the hints is drawn. */
	bottomSeparator: boolean;
	/** Whether the usage footer is drawn. */
	footer: boolean;
	/** The hint lines that are shown (the most important one is the last). */
	hints: string[];
	/** How many body rows fit between the two rules. */
	bodyHeight: number;
}

/**
 * Everything the viewer needs from its host.
 *
 * The host is injected so the controller can be tested without a terminal
 * and so that `openAgentViewer` stays a thin adapter around Pi's overlay.
 */
export interface ViewerControllerDeps {
	/** Theme used for the header, the footer and the hints. */
	theme: Theme;
	/** Ids of the agents that can be cycled through (Tab / Shift+Tab). */
	ids: () => string[];
	/** Read-only snapshot provider. Must never wake the agent. */
	view: (id: string) => ViewerSnapshot | undefined;
	/** Renders the history of one snapshot into terminal lines. */
	renderBody: (
		snapshot: ViewerSnapshot,
		width: number,
		expanded: boolean,
		showThinking: boolean,
	) => string[];
	/** Asks the host for a redraw. */
	requestRender: () => void;
	/** Closes the viewer with the id that was shown last. */
	close: (id: string) => void;
	/** Number of terminal rows the overlay may use. */
	rows: () => number;
	/** Matches Pi's "app.thinking.toggle" (Ctrl+T by default). */
	isThinkingToggle?: (data: string) => boolean;
	/** Matches Pi's "app.tools.expand" (Ctrl+O by default). */
	isToolsExpand?: (data: string) => boolean;
}

/** The public surface of the viewer controller. */
export interface ViewerController {
	/** Id of the agent that is currently shown. */
	currentId: () => string;
	/** Snapshot that is currently shown (undefined when the agent is gone). */
	currentSnapshot: () => ViewerSnapshot | undefined;
	/** Handles one key press. */
	handleInput: (data: string) => void;
	/** Polls the snapshot provider once and refreshes when something changed. */
	tick: () => void;
	/** Renders the whole overlay for the given width. */
	render: (width: number) => string[];
	/** Drops cached renderings (theme change, resize, ...). */
	invalidate: () => void;
	/** Releases every resource held by the controller. */
	dispose: () => void;
}

/** Optional knobs of `openAgentViewer` (used by the tests). */
export interface ViewerOpenOptions {
	/** Builds the history renderer; defaults to Pi's native components. */
	createRenderer?: (tui: TUI, theme: Theme) => ViewerRenderer;
	/** Poll interval of the snapshot provider. */
	pollIntervalMs?: number;
	/**
	 * Ends the viewer.
	 *
	 * When the signal aborts (session shutdown, session switch, extension
	 * reload) the overlay is closed, the poll timer is cleared and the
	 * promise resolves with the id that was shown last.
	 */
	signal?: AbortSignal;
}

/* -------------------------------------------------------------------------- */
/*                                 Helpers                                    */
/* -------------------------------------------------------------------------- */

/** Compact token counter (`812`, `12.3k`, `1.5M`). */
function formatCount(value: number | undefined): string {
	if (value === undefined || !Number.isFinite(value)) return "-";
	const total = Math.max(0, Math.round(value));
	if (total < 1000) return String(total);
	if (total < 1_000_000) {
		const thousands = Math.round((total / 1000) * 10) / 10;
		return `${thousands >= 1000 ? Math.round(thousands / 1000) : thousands}k`;
	}
	return `${Math.round((total / 1_000_000) * 10) / 10}M`;
}

/** Status label with the same spelling the panel uses. */
function statusLabel(status: ViewerSnapshot["status"] | undefined): string {
	if (!status) return "Unknown";
	return status.charAt(0).toUpperCase() + status.slice(1);
}

/** Theme color of a status. */
function statusColor(status: ViewerSnapshot["status"] | undefined): "success" | "warning" | "muted" {
	if (status === "running") return "success";
	if (status === "suspended") return "warning";
	return "muted";
}

/**
 * Joins the parts of one hint line.
 *
 * The parts are already styled, so they are only joined here.
 */
function joinHints(parts: string[]): string {
	return parts.join(HINT_SEPARATOR);
}

/**
 * Signature of everything a snapshot contributes to the screen.
 *
 * Two snapshots with the same signature look identical, so the viewer can
 * skip the (expensive) re-render of the history.
 */
function snapshotSignature(snapshot: ViewerSnapshot | undefined): string {
	if (!snapshot) return "none";
	const usage = snapshot.usage;
	return [
		snapshot.id,
		snapshot.revision,
		snapshot.entries.length,
		snapshot.status,
		snapshot.turns,
		snapshot.context,
		snapshot.model,
		usage?.input,
		usage?.output,
		usage?.cacheRead,
		usage?.cacheWrite,
	].join("|");
}

/* -------------------------------------------------------------------------- */
/*                                Controller                                  */
/* -------------------------------------------------------------------------- */

/**
 * Create the controller of the viewer.
 *
 * The controller owns the *state* of the viewer (current agent, scroll
 * position, expansion flags) and the pure rendering of the overlay. It
 * never touches the terminal directly - that is the host's job.
 *
 * @param deps       Host services (see `ViewerControllerDeps`).
 * @param initialId  Agent that is shown first.
 */
export function createViewerController(deps: ViewerControllerDeps, initialId: string): ViewerController {
	const theme = deps.theme;

	let currentId = "";
	let snapshot: ViewerSnapshot | undefined;
	let signature = snapshotSignature(undefined);
	let newEntries = 0;

	let expanded = false;
	let showThinking = true;
	let follow = true;
	let scrollTop = 0;
	let lastWidth = 0;
	let bodyCache: { key: string; lines: string[] } | undefined;
	let closed = false;

	/** Read a snapshot without ever letting an error escape. */
	function safeView(id: string): ViewerSnapshot | undefined {
		try {
			return deps.view(id);
		} catch {
			return undefined;
		}
	}

	/** Load an agent (its snapshot and its scroll position). */
	function load(id: string): void {
		currentId = id;
		const next = safeView(id);
		snapshot = next;
		signature = snapshotSignature(next);
		newEntries = 0;
		follow = true;
		scrollTop = 0;
		bodyCache = undefined;
	}

	/**
	 * The chrome of the overlay for the given width.
	 *
	 * The two rules are chrome: they never scroll with the body, they only
	 * shrink the viewport. When the terminal is too short for the full
	 * chrome, the rows are dropped in a fixed order (extra hint lines, the
	 * bottom rule, the top rule, the usage footer, the last hint line) so
	 * that the body always keeps at least one row and the overlay never
	 * overflows the terminal.
	 */
	function layoutFor(width: number): ViewerLayout {
		const rows = Math.max(1, Math.floor(deps.rows()));
		const allHints = hintLines(width);
		let hintCount = rows >= MIN_HEIGHT_WITH_HINTS ? allHints.length : 0;
		let footer = rows >= MIN_HEIGHT_WITH_FOOTER;
		let top = true;
		let bottom = true;
		const chrome = (): number =>
			1 + (top ? 1 : 0) + (bottom ? 1 : 0) + (footer ? 1 : 0) + hintCount;
		while (rows - chrome() < 1) {
			if (hintCount > 1) hintCount--;
			else if (bottom) bottom = false;
			else if (top) top = false;
			else if (footer) footer = false;
			else if (hintCount > 0) hintCount = 0;
			else break;
		}
		return {
			topSeparator: top,
			bottomSeparator: bottom,
			footer,
			// The last hint line carries the navigation and the exit hint, so
			// the lines are dropped from the front when there is no room.
			hints: hintCount > 0 ? allHints.slice(allHints.length - hintCount) : [],
			bodyHeight: Math.max(0, rows - chrome()),
		};
	}

	/** The rendered body of the current snapshot (cached per revision). */
	function bodyLines(width: number): string[] {
		if (!snapshot) return [theme.fg("muted", "This agent is no longer available.")];
		if (snapshot.entries.length === 0) return [theme.fg("muted", "No messages yet.")];
		const key = `${snapshot.id}|${snapshot.revision}|${width}|${expanded}|${showThinking}`;
		if (bodyCache?.key === key) return bodyCache.lines;
		let lines: string[];
		try {
			lines = deps.renderBody(snapshot, width, expanded, showThinking);
		} catch {
			lines = [theme.fg("muted", "This history could not be rendered.")];
		}
		bodyCache = { key, lines };
		return lines;
	}
	/** Highest scroll position that still shows the newest entry. */
	function maxScroll(width: number): number {
		return Math.max(0, bodyLines(width).length - layoutFor(width).bodyHeight);
	}

	/* ------------------------------ rendering ----------------------------- */

	function headerLine(width: number): string {
		const parts: string[] = [theme.bold(theme.fg("accent", currentId || "-"))];
		const agent = snapshot?.agent?.trim();
		if (agent) parts.push(theme.fg("text", agent));
		parts.push(theme.fg(statusColor(snapshot?.status), statusLabel(snapshot?.status)));
		const model = snapshot?.model?.trim();
		if (model) parts.push(theme.fg("dim", model));
		return truncateToWidth(parts.join(" "), width, "…");
	}

	function footerLine(width: number): string {
		const usage: UsageView = snapshot?.usage ?? {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
		};
		const parts: string[] = [
			`${theme.fg("dim", "↑")}${formatCount(usage.input)}`,
			`${theme.fg("dim", "↓")}${formatCount(usage.output)}`,
			`${theme.fg("dim", "R")}${formatCount(usage.cacheRead)}`,
			`${theme.fg("dim", "W")}${formatCount(usage.cacheWrite)}`,
			theme.fg("dim", "·"),
			`${snapshot?.turns ?? 0} turns`,
			theme.fg("dim", "·"),
			snapshot?.context?.trim() || "-",
		];
		return truncateToWidth(parts.join(" "), width, "…");
	}

	/** A full width rule that follows the theme of the viewer. */
	function separatorLine(width: number): string {
		return theme.fg("borderAccent", SEPARATOR_CHAR.repeat(Math.max(0, width)));
	}

	/**
	 * The key hints of the viewer, wrapped into as many lines as needed.
	 *
	 * The hints are grouped: the navigation hints ("Tab next agent" and
	 * "Shift+Tab previous agent") stay together, so they are never cut in
	 * half - on a narrow terminal the hints are wrapped by group instead.
	 * The status ("↓ 3 new", "paused") shares the line with the navigation
	 * hints, so it stays visible when the first hint line is dropped.
	 */
	function hintLines(width: number): string[] {
		const status: string[] = [];
		if (newEntries > 0) status.push(theme.fg("accent", `↓ ${newEntries} new`));
		if (!follow) status.push(theme.fg("muted", "paused"));
		const controls = [
			theme.fg("dim", "Ctrl+O tools"),
			theme.fg("dim", "Ctrl+T thinking"),
			theme.fg("dim", "↑↓ scroll"),
		];
		const navigation = [
			theme.fg("dim", "Tab next agent"),
			theme.fg("dim", "Shift+Tab previous agent"),
		];
		const exit = theme.fg("dim", "Esc back");

		// Everything fits on one line on a wide terminal.
		const single = joinHints([...status, ...controls, ...navigation, exit]);
		if (visibleWidth(single) <= width) return [single];

		// Otherwise the hints are wrapped by group: the navigation hints get
		// their own line so that both of them stay fully visible.
		const controlLine = joinHints(controls);
		const navigationLine = joinHints([...status, ...navigation, exit]);
		if (visibleWidth(controlLine) <= width && visibleWidth(navigationLine) <= width) {
			return [controlLine, navigationLine];
		}

		// Narrow terminals: every hint is packed on its own line and a hint
		// is only cut when it does not fit on a line at all. The status sits
		// in front of the exit hint, so that it survives the first line.
		const atoms: string[] = [...controls];
		const navigationGroup = joinHints(navigation);
		if (visibleWidth(navigationGroup) <= width) atoms.push(navigationGroup);
		else atoms.push(...navigation);
		atoms.push(...status, exit);
		const lines: string[] = [];
		let current: string[] = [];
		for (const atom of atoms) {
			const candidate = current.length === 0 ? atom : joinHints([...current, atom]);
			if (current.length === 0 || visibleWidth(candidate) <= width) current.push(atom);
			else {
				lines.push(joinHints(current));
				current = [atom];
			}
		}
		if (current.length > 0) lines.push(joinHints(current));
		return lines.map((line) => (visibleWidth(line) > width ? truncateToWidth(line, width, "…") : line));
	}

	function render(width: number): string[] {
		if (width <= 0) return [];
		lastWidth = width;
		const rows = Math.max(1, Math.floor(deps.rows()));
		const layout = layoutFor(width);
		const body = bodyLines(width);
		const limit = Math.max(0, body.length - layout.bodyHeight);
		if (follow) scrollTop = limit;
		else if (scrollTop > limit) scrollTop = limit;
		const start = Math.max(0, Math.min(scrollTop, limit));

		const lines: string[] = [headerLine(width)];
		if (layout.topSeparator) lines.push(separatorLine(width));
		for (const line of body.slice(start, start + layout.bodyHeight)) lines.push(line);
		if (layout.bottomSeparator) lines.push(separatorLine(width));
		// The footer and the hints always sit at the bottom of the overlay.
		if (layout.footer) lines.push(footerLine(width));
		for (const line of layout.hints) lines.push(line);
		while (lines.length < rows) lines.push("");
		if (lines.length > rows) lines.length = rows;

		return lines.map((line) => (visibleWidth(line) > width ? truncateToWidth(line, width, "…") : line));
	}

	/* ------------------------------- input ------------------------------- */

	/** Scroll by `delta` lines; any manual scroll stops the auto-follow. */
	function scrollBy(delta: number): void {
		const limit = maxScroll(lastWidth || 80);
		const base = follow ? limit : scrollTop;
		const next = Math.max(0, Math.min(limit, base + delta));
		scrollTop = next;
		follow = next >= limit;
		if (follow) newEntries = 0;
	}

	function scrollToTop(): void {
		scrollTop = 0;
		follow = maxScroll(lastWidth || 80) === 0;
	}

	function scrollToBottom(): void {
		follow = true;
		newEntries = 0;
		scrollTop = maxScroll(lastWidth || 80);
	}

	/** Cycle through the known agents (Tab / Shift+Tab). */
	function cycleAgent(direction: 1 | -1): void {
		const list = deps.ids();
		if (list.length === 0) return;
		const index = list.indexOf(currentId);
		const next = index === -1
			? (direction === 1 ? list[0] : list[list.length - 1])
			: list[(index + direction + list.length) % list.length];
		if (!next || next === currentId) return;
		load(next);
	}

	function handleInput(data: string): void {
		if (closed) return;
		if (matchesKey(data, Key.escape)) {
			close(currentId);
			return;
		}
		const toolsExpand = deps.isToolsExpand ? deps.isToolsExpand(data) : matchesKey(data, Key.ctrl("o"));
		if (toolsExpand) {
			expanded = !expanded;
			deps.requestRender();
			return;
		}
		const thinkingToggle = deps.isThinkingToggle ? deps.isThinkingToggle(data) : matchesKey(data, Key.ctrl("t"));
		if (thinkingToggle) {
			showThinking = !showThinking;
			deps.requestRender();
			return;
		}
		if (matchesKey(data, Key.tab)) {
			cycleAgent(1);
			deps.requestRender();
			return;
		}
		if (matchesKey(data, Key.shift("tab"))) {
			cycleAgent(-1);
			deps.requestRender();
			return;
		}
		if (matchesKey(data, Key.up)) {
			scrollBy(-1);
			deps.requestRender();
			return;
		}
		if (matchesKey(data, Key.down)) {
			scrollBy(1);
			deps.requestRender();
			return;
		}
		if (matchesKey(data, Key.pageUp)) {
			scrollBy(-layoutFor(lastWidth || 80).bodyHeight);
			deps.requestRender();
			return;
		}
		if (matchesKey(data, Key.pageDown)) {
			scrollBy(layoutFor(lastWidth || 80).bodyHeight);
			deps.requestRender();
			return;
		}
		if (matchesKey(data, Key.home)) {
			scrollToTop();
			deps.requestRender();
			return;
		}
		if (matchesKey(data, Key.end)) {
			scrollToBottom();
			deps.requestRender();
			return;
		}
	}

	/* -------------------------------- poll ------------------------------- */

	function tick(): void {
		if (closed) return;
		const next = safeView(currentId);
		const nextSignature = snapshotSignature(next);
		if (nextSignature === signature) return;
		const previousEntries = snapshot?.entries.length ?? 0;
		snapshot = next;
		signature = nextSignature;
		const entries = next?.entries.length ?? 0;
		if (!follow && entries > previousEntries) newEntries += entries - previousEntries;
		else if (follow) newEntries = 0;
		// The body cache is keyed by id/revision/width/flags, so it invalidates
		// itself when the history changed - a status change must not force a
		// re-render of the (expensive) native components.
		deps.requestRender();
	}

	/* ------------------------------ lifecycle ---------------------------- */

	function close(id: string): void {
		if (closed) return;
		closed = true;
		deps.close(id);
	}

	function invalidate(): void {
		bodyCache = undefined;
	}

	function dispose(): void {
		closed = true;
		bodyCache = undefined;
	}

	load(initialId);

	return {
		currentId: () => currentId,
		currentSnapshot: () => snapshot,
		handleInput,
		tick,
		render,
		invalidate,
		dispose,
	};
}

/* -------------------------------------------------------------------------- */
/*                              Pi integration                                */
/* -------------------------------------------------------------------------- */

/**
 * Open the full-screen read-only viewer of one sub-agent.
 *
 * The viewer owns the screen while it is open: the caller should release
 * its own overlay (e.g. the management panel) before calling this function,
 * because Pi gives the keyboard to the focused overlay.
 *
 * @param ctx        The command context of the calling extension.
 * @param initialId  The agent that is shown first.
 * @param ids        The agents that can be cycled through with Tab.
 * @param view       Read-only snapshot provider.
 * @param options    Optional knobs (used by the tests).
 * @returns The id that was shown last, so the caller can restore its
 *          selection.
 */
export async function openAgentViewer(
	ctx: ExtensionCommandContext,
	initialId: string,
	ids: () => string[],
	view: (id: string) => ViewerSnapshot | undefined,
	options?: ViewerOpenOptions,
): Promise<string> {
	if (ctx.mode && ctx.mode !== "tui") return initialId;
	if (typeof ctx.ui?.custom !== "function") return initialId;
	const signal = options?.signal;
	// A session that already ended must not open an overlay at all.
	if (signal?.aborted) return initialId;

	const pollIntervalMs = options?.pollIntervalMs ?? VIEWER_POLL_INTERVAL_MS;
	const createRenderer = options?.createRenderer ?? ((tui: TUI, theme: Theme) => createViewerRenderer(tui, theme));

	const result = await ctx.ui.custom<string>(
		(tui, theme, keybindings, done) => {
			// The renderer is replaced on a theme change: it caches its lines,
			// and a theme change must not keep the colors of the old theme.
			let renderer = createRenderer(tui, theme);
			let poll: ReturnType<typeof setInterval> | undefined;
			let finished = false;

			/** Stop the poll timer. */
			const stopPolling = (): void => {
				if (poll) clearInterval(poll);
				poll = undefined;
			};

			/** Close the overlay exactly once. */
			const finish = (id: string): void => {
				if (finished) return;
				finished = true;
				// The timer is stopped here as well: Pi disposes the component
				// after `done`, but the abort path may never reach it.
				stopPolling();
				done(id);
			};

			/** Match one of Pi's own app keybindings. */
			const matchesAppBinding = (data: string, binding: "app.thinking.toggle" | "app.tools.expand"): boolean => {
				try {
					return keybindings.matches(data, binding) === true;
				} catch {
					return false;
				}
			};

			const controller = createViewerController(
				{
					theme,
					ids,
					view,
					renderBody: (snapshot, width, expanded, showThinking) =>
						renderer.render(snapshot, width, expanded, showThinking),
					requestRender: () => tui.requestRender(),
					close: (id) => finish(id),
					rows: () => tui.terminal.rows,
					isThinkingToggle: (data) =>
						matchesAppBinding(data, THINKING_TOGGLE_BINDING) || matchesKey(data, Key.ctrl("t")),
					isToolsExpand: (data) =>
						matchesAppBinding(data, TOOLS_EXPAND_BINDING) || matchesKey(data, Key.ctrl("o")),
				},
				initialId,
			);

			poll = setInterval(() => controller.tick(), pollIntervalMs);
			poll.unref?.();

			// The session may end while the viewer is open (shutdown, switch,
			// reload): the overlay has to leave the screen on its own.
			const onAbort = (): void => {
				try {
					finish(controller.currentId());
				} catch {
					// The overlay is already gone - nothing to close.
				}
			};
			if (signal) signal.addEventListener("abort", onAbort, { once: true });

			return {
				render(width: number): string[] {
					return controller.render(width);
				},
				handleInput(data: string): void {
					controller.handleInput(data);
				},
				invalidate(): void {
					// Pi invalidates the overlay when the theme changes. The
					// renderer caches the rendered lines, so it is rebuilt to
					// pick up the new colors.
					const previous = renderer;
					renderer = createRenderer(tui, theme);
					previous.dispose();
					controller.invalidate();
				},
				dispose(): void {
					signal?.removeEventListener("abort", onAbort);
					stopPolling();
					controller.dispose();
					renderer.dispose();
				},
			};
		},
		{
			overlay: true,
			overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 },
		},
	);
	return typeof result === "string" && result ? result : initialId;
}
