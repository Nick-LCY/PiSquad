/**
 * Read-only renderer for the sub-agent viewer.
 *
 * The viewer shows the history of one sub-agent inside the running main
 * session. It is strictly read-only:
 *
 *   - no tool is ever executed (only the *renderers* of Pi's public tool
 *     definitions are used),
 *   - no file is read to recompute a preview (Pi's `edit` renderer would
 *     re-read the file from disk; the viewer shows the diff that was saved
 *     with the tool result instead),
 *   - nothing private is ever rendered: system prompts, redacted reasoning
 *     and provider signatures never reach the screen.
 *
 * Everything that is shown comes from Pi's own public components
 * (`UserMessageComponent`, `AssistantMessageComponent`,
 * `CustomMessageComponent`, `ToolExecutionComponent`, ...), so the viewer
 * looks like the agent's own chat.
 *
 * Incremental rendering
 * ---------------------
 * A running agent streams: every delta produces a new snapshot whose
 * `revision` changed, but whose history is the same except for the tail.
 * The renderer therefore keeps one *segment* per entry and reuses the
 * segments that did not change - only the streaming tail is rebuilt, and
 * the components nobody uses any more are released.
 *
 * The renderer is a pure function of its input: it rebuilds only when the
 * data changed (`revision`), and it caches the rendered lines so that a
 * redraw at the same width costs nothing.
 */

import {
	AssistantMessageComponent,
	BashExecutionComponent,
	BranchSummaryMessageComponent,
	CompactionSummaryMessageComponent,
	CustomMessageComponent,
	ToolExecutionComponent,
	UserMessageComponent,
	createBashToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createPowerShellToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	getMarkdownTheme,
	renderDiff,
	type Theme,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import { Container, Text, truncateToWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import type { ViewerEntry, ViewerSnapshot } from "./viewer-data.js";

/* -------------------------------------------------------------------------- */
/*                                  Types                                    */
/* -------------------------------------------------------------------------- */

/** The public surface of the viewer renderer. */
export interface ViewerRenderer {
	/**
	 * Render the history of one sub-agent.
	 *
	 * @param snapshot      Latest data of the viewed sub-agent.
	 * @param width         Available width in terminal cells.
	 * @param expanded      Whether tool output is expanded (Pi's Ctrl+O).
	 * @param showThinking  Whether provider reasoning is shown.
	 */
	render: (snapshot: ViewerSnapshot, width: number, expanded: boolean, showThinking: boolean) => string[];
	/** Release every cached component and timer. */
	dispose: () => void;
}

/** Optional knobs of the renderer. */
export interface ViewerRendererOptions {
	/**
	 * Working directory the tool paths are resolved against.
	 * Defaults to `process.cwd()`.
	 */
	cwd?: string;
}

/** How much work a renderer did. */
export interface ViewerRenderDiagnostics {
	/** Native components that were created. */
	built: number;
	/** Segments that were reused without a rebuild. */
	reused: number;
}

/** The diagnostics of the renderers, by renderer. */
const rendererDiagnostics = new WeakMap<object, ViewerRenderDiagnostics>();

/**
 * The diagnostics of one renderer.
 *
 * The numbers show how much of the history a rebuild had to build again: a
 * streaming agent only touches its tail, so the numbers stay flat while the
 * agent answers.
 */
export function viewerRenderDiagnostics(renderer: ViewerRenderer): ViewerRenderDiagnostics {
	const stats = rendererDiagnostics.get(renderer);
	return { built: stats?.built ?? 0, reused: stats?.reused ?? 0 };
}

/** One rendered piece of the history. */
interface RenderBlock {
	render(width: number): string[];
	setExpanded?(expanded: boolean): void;
	setThinkingVisible?(visible: boolean): void;
}

/** The kind of an entry - it decides how the entry can be updated. */
type SegmentKind = "user" | "assistant" | "toolResult" | "custom" | "compaction" | "branch" | "bash" | "other";

/**
 * One entry of the history with the components that render it.
 *
 * A segment is reused as long as its entry did not change, so a streaming
 * agent only ever rebuilds the tail of its history.
 */
interface Segment {
	/** What kind of entry the segment was built from. */
	kind: SegmentKind;
	/** The blocks of the segment, in render order. */
	blocks: RenderBlock[];
	/** The tool rows the segment owns (an assistant message owns its calls). */
	tools: ToolExecutionComponent[];
	/** The tool call ids the segment owns. */
	toolIds: string[];
	/** The tool call id a tool result belongs to. */
	resultId?: string;
	/** The assistant component of an assistant segment. */
	assistant?: AssistantMessageComponent;
	/** The content the segment was built from (compared on every rebuild). */
	content?: unknown;
	/** What an assistant message ended with (part of what it shows). */
	stopKey?: string;
}

/* -------------------------------------------------------------------------- */
/*                                Constants                                  */
/* -------------------------------------------------------------------------- */

/** Horizontal padding of the native components (Pi's default). */
const OUTPUT_PAD = 1;

/** Width of inline images inside tool results (Pi's default). */
const IMAGE_WIDTH_CELLS = 60;

/** Label Pi shows for hidden reasoning. */
const HIDDEN_THINKING_LABEL = "Thinking...";

/** Prefix Pi's peer runtime writes into a peer message. */
const PEER_SENDER_PREFIX = /^\[from agent ([^\]\r\n]+)\]\s*/;

/** Custom type Pi's peer runtime uses for peer messages. */
const PEER_CUSTOM_TYPE = "pisquad_peer";

/** Maximum number of argument pairs shown by the fallback tool renderer. */
const FALLBACK_ARG_PAIRS = 3;

/** Maximum length of a single fallback argument value. */
const FALLBACK_ARG_CHARS = 60;

/** Number of output lines the fallback tool renderer previews. */
const FALLBACK_RESULT_LINES = 10;

/* -------------------------------------------------------------------------- */
/*                                 Helpers                                   */
/* -------------------------------------------------------------------------- */

type PlainObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is PlainObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
	return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

/** Concatenate the text blocks of a message content. */
function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!isPlainObject(block)) continue;
		if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return parts.join("");
}

/** Normalize a tool result content into the shape the native component expects. */
function normalizeResultContent(content: unknown): Array<{ type: string; text?: string; data?: string; mimeType?: string }> {
	if (!Array.isArray(content)) return [];
	const blocks: Array<{ type: string; text?: string; data?: string; mimeType?: string }> = [];
	for (const block of content) {
		if (!isPlainObject(block)) continue;
		const type = asString(block.type, "text");
		if (type === "text") {
			blocks.push({ type: "text", text: asString(block.text) });
		} else if (type === "image") {
			blocks.push({ type: "image", data: asString(block.data), mimeType: asString(block.mimeType) });
		}
	}
	return blocks;
}

/** One sanitized content block of an assistant message. */
type SanitizedBlock =
	| { type: "text"; text: string }
	| { type: "thinking"; thinking: string }
	| { type: "toolCall"; id: string; name: string; arguments: PlainObject };

/** The message an assistant component renders. */
type AssistantPayload = NonNullable<ConstructorParameters<typeof AssistantMessageComponent>[0]>;

/** An assistant message that may be handed to the native component. */
interface SanitizedAssistantMessage extends Record<string, unknown> {
	content: SanitizedBlock[];
}

/**
 * Strip an assistant message down to what may be shown.
 *
 * Redacted reasoning is dropped (it is an opaque provider payload), every
 * signature field is dropped (Pi never renders it), and the text is kept as
 * it was written.
 */
function sanitizeAssistantMessage(message: PlainObject): SanitizedAssistantMessage {
	const source = Array.isArray(message.content) ? message.content : [];
	const content: SanitizedBlock[] = [];
	for (const block of source) {
		if (!isPlainObject(block)) continue;
		const type = asString(block.type);
		if (type === "text") {
			const text = asString(block.text);
			if (!text.trim()) continue;
			content.push({ type: "text", text });
			continue;
		}
		if (type === "thinking") {
			// Redacted reasoning carries an encrypted payload, not text.
			if (block.redacted === true) continue;
			const thinking = asString(block.thinking);
			if (!thinking.trim()) continue;
			content.push({ type: "thinking", thinking });
			continue;
		}
		if (type === "toolCall") {
			content.push({
				type: "toolCall",
				id: asString(block.id),
				name: asString(block.name, "tool"),
				arguments: isPlainObject(block.arguments) ? block.arguments : {},
			});
		}
	}
	return { ...message, content };
}

/**
 * Compare the content of two assistant messages without building a copy.
 *
 * The comparison is what decides whether the components of a message can be
 * reused, so it has to be cheap: unchanged messages are compared block by
 * block, and only the arguments of a tool call are serialized.
 */
function sameAssistantContent(first: unknown, second: unknown): boolean {
	if (first === second) return true;
	if (!Array.isArray(first) || !Array.isArray(second)) return false;
	if (first.length !== second.length) return false;
	for (let index = 0; index < first.length; index++) {
		const a = first[index];
		const b = second[index];
		if (a === b) continue;
		if (!isPlainObject(a) || !isPlainObject(b)) return false;
		if (a.type !== b.type) return false;
		if (a.type === "text") {
			if (a.text !== b.text) return false;
			continue;
		}
		if (a.type === "thinking") {
			if (a.thinking !== b.thinking || a.redacted !== b.redacted) return false;
			continue;
		}
		if (a.type === "toolCall") {
			if (a.id !== b.id || a.name !== b.name) return false;
			if (JSON.stringify(a.arguments ?? {}) !== JSON.stringify(b.arguments ?? {})) return false;
			continue;
		}
		// A block type the viewer does not know: compare it as it is.
		if (JSON.stringify(a) !== JSON.stringify(b)) return false;
	}
	return true;
}

/* -------------------------------------------------------------------------- */
/*                              Tool renderers                               */
/* -------------------------------------------------------------------------- */

/**
 * Pi's `edit` renderer recomputes a preview by reading the file from disk.
 *
 * A read-only viewer must not do that (the file changed since the call, so
 * the preview would lie). The viewer therefore renders the diff that was
 * saved with the tool result and falls back to the plain result text.
 */
const editToolRenderers: ToolRenderers = {
	renderCall(args, theme, context) {
		const text = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
		const path = isPlainObject(args) ? asString(args.path ?? args.file_path) : "";
		const header = `${theme.fg("toolTitle", theme.bold("edit"))}${path ? ` ${theme.fg("accent", path)}` : ""}`;
		text.setText(header);
		return text;
	},
	renderResult(result, _options, theme, context) {
		const component = context.lastComponent instanceof Container ? context.lastComponent : new Container();
		component.clear();
		const details = isPlainObject(result.details) ? result.details : undefined;
		const diff = typeof details?.diff === "string" ? details.diff : "";
		if (result.isError) {
			const message = result.content
				.filter((block) => block.type === "text")
				.map((block) => block.text ?? "")
				.join("\n")
				.trim();
			if (message) component.addChild(new Text(`\n${theme.fg("error", message)}`, 0, 0));
			return component;
		}
		if (diff) {
			// The saved diff of the tool result - never recomputed from disk.
			component.addChild(new Text(`\n${renderDiff(diff)}`, 0, 0));
			return component;
		}
		const message = result.content
			.filter((block) => block.type === "text")
			.map((block) => block.text ?? "")
			.join("\n")
			.trim();
		if (message) component.addChild(new Text(`\n${theme.fg("toolOutput", message)}`, 0, 0));
		return component;
	},
};

/**
 * Concise fallback for tools Pi has no renderer for (the orchestration
 * tools of this extension, MCP tools, ...).
 */
function genericToolRenderers(name: string): ToolRenderers {
	return {
		renderCall(args, theme, context) {
			const text = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
			text.setText(`${theme.fg("toolTitle", theme.bold(name))}${previewArgs(args, theme)}`);
			return text;
		},
		renderResult(result, options, theme, context) {
			const component = context.lastComponent instanceof Container ? context.lastComponent : new Container();
			component.clear();
			const output = result.content
				.filter((block) => block.type === "text")
				.map((block) => block.text ?? "")
				.join("\n")
				.trim();
			if (!output) return component;
			const lines = output.split("\n");
			const shown = options.expanded ? lines : lines.slice(0, FALLBACK_RESULT_LINES);
			const rest = lines.length - shown.length;
			const body = shown.join("\n");
			const hint = rest > 0 ? `\n${theme.fg("muted", `... (${rest} more lines)`)}` : "";
			component.addChild(new Text(`\n${theme.fg("toolOutput", body)}${hint}`, 0, 0));
			return component;
		},
	};
}

/** Short, single line preview of the arguments of an unknown tool. */
function previewArgs(args: unknown, theme: Theme): string {
	if (!isPlainObject(args)) return "";
	const parts: string[] = [];
	for (const [key, value] of Object.entries(args)) {
		if (parts.length >= FALLBACK_ARG_PAIRS) break;
		const rendered = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
		const clipped = rendered.length > FALLBACK_ARG_CHARS ? `${rendered.slice(0, FALLBACK_ARG_CHARS - 1)}…` : rendered;
		parts.push(`${key}=${clipped}`);
	}
	return parts.length ? ` ${theme.fg("muted", parts.join(" "))}` : "";
}

/* -------------------------------------------------------------------------- */
/*                                  Renderer                                 */
/* -------------------------------------------------------------------------- */

/**
 * Create the renderer of the read-only sub-agent viewer.
 *
 * @param tui     The TUI of the viewer (used by the native components).
 * @param theme   The active Pi theme (used for the fallback lines).
 * @param options Optional knobs, e.g. the working directory of the agent.
 */
export function createViewerRenderer(tui: TUI, theme: Theme, options?: ViewerRendererOptions): ViewerRenderer {
	const cwd = options?.cwd && options.cwd.trim() ? options.cwd : process.cwd();
	const markdownTheme = getMarkdownTheme();

	/** Renderers of the known tools, created lazily and never executed. */
	const toolRenderers = new Map<string, ToolRenderers>();

	/** Every native tool row, so a stray clock can be stopped on dispose. */
	const allToolRows = new Set<ToolExecutionComponent>();

	/** The tool rows of the history, keyed by their tool call id. */
	const toolRows = new Map<string, ToolExecutionComponent>();

	/** The arguments a tool row was built with (to detect a change). */
	const toolArgs = new Map<string, string>();

	/** Every native bash row (its spinner is stopped on dispose as well). */
	const bashRows: BashExecutionComponent[] = [];

	/** How much work this renderer did (see {@link viewerRenderDiagnostics}). */
	const stats: ViewerRenderDiagnostics = { built: 0, reused: 0 };

	/** The segments of the history, one per entry. */
	let segments: Segment[] = [];

	/** The blocks of the history, in render order. */
	let blocks: RenderBlock[] = [];

	let builtId: string | undefined;
	let builtRevision: number | undefined;
	let appliedExpanded: boolean | undefined;
	let appliedThinking: boolean | undefined;
	let appliedWidth: number | undefined;
	let cachedLines: string[] | undefined;
	let disposed = false;

	/** The renderers of one tool name (never the tool itself). */
	function definitionFor(name: string): ToolRenderers {
		const cached = toolRenderers.get(name);
		if (cached) return cached;
		let definition: ToolRenderers;
		switch (name) {
			case "bash":
				definition = renderersOf(createBashToolDefinition(cwd));
				break;
			case "powershell":
				definition = renderersOf(createPowerShellToolDefinition(cwd));
				break;
			case "read":
				definition = renderersOf(createReadToolDefinition(cwd));
				break;
			case "grep":
				definition = renderersOf(createGrepToolDefinition(cwd));
				break;
			case "find":
				definition = renderersOf(createFindToolDefinition(cwd));
				break;
			case "ls":
				definition = renderersOf(createLsToolDefinition(cwd));
				break;
			case "write":
				definition = renderersOf(createWriteToolDefinition(cwd));
				break;
			case "edit":
				definition = editToolRenderers;
				break;
			default:
				definition = genericToolRenderers(name);
				break;
		}
		toolRenderers.set(name, definition);
		return definition;
	}

	/** A plain, dimmed line for data the viewer cannot show natively. */
	function fallbackBlock(text: string): RenderBlock {
		return {
			render(width: number): string[] {
				if (width <= 0) return [];
				const clipped = truncateToWidth(text, width, "…");
				return clipped ? [theme.fg("muted", clipped)] : [];
			},
		};
	}

	/**
	 * Stop a clock a native tool row may have started.
	 *
	 * The viewer never marks a call as running, so no row has a clock - the
	 * cleanup is a safety net for the rows that did.
	 */
	function stopToolClock(tool: ToolExecutionComponent): void {
		try {
			const state = (tool as unknown as { rendererState?: { interval?: ReturnType<typeof setInterval> } }).rendererState;
			if (state?.interval) {
				clearInterval(state.interval);
				state.interval = undefined;
			}
		} catch {
			// never let a teardown failure escape
		}
	}

	/** Stop the spinner of a native bash row. */
	function stopBashSpinner(bash: BashExecutionComponent): void {
		try {
			const loader = (bash as unknown as { loader?: { stop?: () => void } }).loader;
			loader?.stop?.();
		} catch {
			// never let a teardown failure escape
		}
	}

	/** Wrap a native component that knows the expanded state. */
	function expandableBlock(component: Component & { setExpanded?: (expanded: boolean) => void }): RenderBlock {
		return {
			render: (width: number) => component.render(width),
			setExpanded: (expanded: boolean) => component.setExpanded?.(expanded),
		};
	}

	/** Wrap an assistant message, which knows the thinking visibility. */
	function assistantBlock(component: AssistantMessageComponent): RenderBlock {
		return {
			render: (width: number) => component.render(width),
			setThinkingVisible: (visible: boolean) => component.setHideThinkingBlock(!visible),
		};
	}

	/* ------------------------------ building ------------------------------ */

	/** A segment for an entry the viewer cannot show. */
	function otherSegment(text: string): Segment {
		stats.built += 1;
		return { kind: "other", blocks: [fallbackBlock(text)], tools: [], toolIds: [] };
	}

	/** Keep the segment of an entry that did not change. */
	function reuse(previous: Segment): Segment {
		stats.reused += 1;
		return previous;
	}

	/**
	 * Rebuild the history.
	 *
	 * The segments of the entries that did not change are reused; only the
	 * changed tail is built again. The components nobody uses any more are
	 * released.
	 */
	function rebuild(entries: ViewerEntry[], expanded: boolean, showThinking: boolean): void {
		const next: Segment[] = [];
		for (let index = 0; index < entries.length; index++) {
			const entry = entries[index];
			if (entry === undefined) continue;
			// The previous segment of the same entry is the one that may be
			// reused - it comes from the history that was built before.
			next.push(buildSegment(entry, segments[index], expanded, showThinking));
		}
		segments = next;
		releaseUnusedToolRows();
		blocks = [];
		for (const segment of segments) blocks.push(...segment.blocks);
	}

	/** Release the tool rows that no entry uses any more. */
	function releaseUnusedToolRows(): void {
		const live = new Set<string>();
		for (const segment of segments) {
			for (const id of segment.toolIds) live.add(id);
			if (segment.resultId) live.add(segment.resultId);
		}
		for (const [id, row] of [...toolRows]) {
			if (live.has(id)) continue;
			toolRows.delete(id);
			toolArgs.delete(id);
			allToolRows.delete(row);
			stopToolClock(row);
		}
	}

	function buildSegment(
		entry: ViewerEntry,
		previous: Segment | undefined,
		expanded: boolean,
		showThinking: boolean,
	): Segment {
		if (!isPlainObject(entry)) return otherSegment("malformed entry (skipped)");
		const type = asString(entry.type);
		if (type === "message") {
			const message = entry.message;
			if (!isPlainObject(message)) return otherSegment("malformed message (skipped)");
			return messageSegment(message, previous, expanded, showThinking);
		}
		if (type === "custom_message") return customSegment(entry, previous);
		if (type === "compaction") return compactionSegment(entry, previous);
		if (type === "branch_summary") return branchSegment(entry, previous);
		// Session bookkeeping (header, labels, model changes, ...) is not
		// part of the conversation and is never shown.
		if (
			type === "session" ||
			type === "custom" ||
			type === "label" ||
			type === "session_info" ||
			type === "thinking_level_change" ||
			type === "model_change" ||
			type === "usage" ||
			type === "context_edit"
		) {
			return { kind: "other", blocks: [], tools: [], toolIds: [] };
		}
		return otherSegment(`unsupported entry "${type || "unknown"}"`);
	}

	function messageSegment(
		message: PlainObject,
		previous: Segment | undefined,
		expanded: boolean,
		showThinking: boolean,
	): Segment {
		const role = asString(message.role);
		switch (role) {
			case "user": {
				const text = contentText(message.content);
				if (previous?.kind === "user" && previous.content === text) return reuse(previous);
				try {
					stats.built += 1;
					const component = new UserMessageComponent(text, markdownTheme, OUTPUT_PAD);
					return { kind: "user", blocks: [{ render: (width: number) => component.render(width) }], tools: [], toolIds: [], content: text };
				} catch {
					// Pi cannot draw the message (a theme that is not set up) -
					// the rest of the history stays visible.
					return otherSegment("user message could not be rendered");
				}
			}
			case "assistant":
				return assistantSegment(message, previous, expanded, showThinking);
			case "toolResult":
				return toolResultSegment(message, previous);
			case "custom":
				return customSegment(message, previous);
			case "compactionSummary":
				return compactionSegment(
					{ summary: asString(message.summary), tokensBefore: asNumber(message.tokensBefore) },
					previous,
				);
			case "branchSummary":
				return branchSegment({ summary: asString(message.summary), fromId: asString(message.fromId) }, previous);
			case "bashExecution":
				return bashSegment(message, previous);
			case "system":
				// System prompts are private and are never shown.
				return { kind: "other", blocks: [], tools: [], toolIds: [] };
			default:
				return otherSegment(`unsupported message "${role || "unknown"}"`);
		}
	}

	/**
	 * An assistant message.
	 *
	 * An unchanged message keeps its component (the native component updates
	 * its content in place - the streaming path of Pi itself). A changed
	 * message reuses the tool rows of the calls that are still there, so a
	 * running tool keeps its output while its answer streams.
	 */
	function assistantSegment(
		message: PlainObject,
		previous: Segment | undefined,
		expanded: boolean,
		showThinking: boolean,
	): Segment {
		const raw = Array.isArray(message.content) ? message.content : [];
		const stopKey = `${asString(message.stopReason)}\u0000${asString(message.errorMessage)}`;
		if (
			previous?.kind === "assistant" &&
			previous.stopKey === stopKey &&
			sameAssistantContent(previous.content, raw)
		) {
			return reuse(previous);
		}

		const sanitized = sanitizeAssistantMessage(message);
		const tools: ToolExecutionComponent[] = [];
		const toolBlocks: RenderBlock[] = [];
		const toolIds: string[] = [];
		for (const block of sanitized.content) {
			if (block.type !== "toolCall") continue;
			const id = block.id;
			if (!id || toolIds.includes(id)) continue;
			toolIds.push(id);
			const argsKey = JSON.stringify(block.arguments ?? {});
			let row = toolRows.get(id);
			if (!row) {
				try {
					stats.built += 1;
					row = new ToolExecutionComponent(
						block.name,
						id,
						block.arguments,
						{ showImages: true, imageWidthCells: IMAGE_WIDTH_CELLS, outputPad: OUTPUT_PAD },
						definitionFor(block.name),
						tui,
						cwd,
					);
					// The arguments are complete - the call is not streaming.
					row.setArgsComplete();
					row.setExpanded(expanded);
					toolRows.set(id, row);
					toolArgs.set(id, argsKey);
					allToolRows.add(row);
				} catch {
					// Pi cannot draw the tool (a theme that is not set up) -
					// the rest of the history stays visible.
					row = undefined;
				}
			} else if (toolArgs.get(id) !== argsKey) {
				// The call is still streaming - update its arguments in place.
				row.updateArgs(block.arguments);
				toolArgs.set(id, argsKey);
			}
			if (row) {
				tools.push(row);
			} else {
				toolBlocks.push(fallbackBlock(`tool ${block.name} could not be rendered`));
			}
		}

		const existing = previous?.kind === "assistant" ? previous.assistant : undefined;
		let assistant: AssistantMessageComponent | undefined = existing;
		if (existing) {
			try {
				// The native streaming path: the component updates its content.
				existing.updateContent(sanitized as unknown as AssistantPayload);
			} catch {
				// The message keeps its last state.
			}
		} else {
			try {
				stats.built += 1;
				assistant = new AssistantMessageComponent(
					sanitized as unknown as AssistantPayload,
					!showThinking,
					markdownTheme,
					HIDDEN_THINKING_LABEL,
					OUTPUT_PAD,
				);
			} catch {
				// Pi cannot draw the message (a theme that is not set up) -
				// the rest of the history stays visible.
				assistant = undefined;
			}
		}
		const segmentBlocks: RenderBlock[] = [];
		if (assistant) segmentBlocks.push(assistantBlock(assistant));
		else segmentBlocks.push(fallbackBlock("assistant message could not be rendered"));
		for (const row of tools) segmentBlocks.push(expandableBlock(row));
		segmentBlocks.push(...toolBlocks);
		return { kind: "assistant", blocks: segmentBlocks, tools, toolIds, assistant, content: raw, stopKey };
	}

	/**
	 * The result of a tool call.
	 *
	 * The result belongs to the tool row of its call, so it updates that row
	 * instead of rendering a second time. A result without its call is shown
	 * as such.
	 */
	function toolResultSegment(message: PlainObject, previous: Segment | undefined): Segment {
		const id = asString(message.toolCallId);
		const name = asString(message.toolName, "tool");
		const body = contentText(message.content);
		const isError = message.isError === true;
		const pending = message.pending === true;
		const signature = `${id}\u0000${isError ? "1" : "0"}${pending ? "p" : ""}\u0000${body}`;
		if (previous?.kind === "toolResult" && previous.content === signature) return reuse(previous);

		const row = id ? toolRows.get(id) : undefined;
		if (row) {
			row.updateResult(
				{
					content: normalizeResultContent(message.content),
					details: message.details,
					isError,
					durationMs: typeof message.durationMs === "number" ? message.durationMs : undefined,
				},
				pending,
			);
			return { kind: "toolResult", blocks: [], tools: [], toolIds: [], resultId: id, content: signature };
		}
		// A result without its call: show it, but never as a second call.
		return {
			kind: "toolResult",
			blocks: [fallbackBlock(`${isError ? "error" : "result"} of ${name}${body ? `: ${firstLine(body)}` : ""}`)],
			tools: [],
			toolIds: [],
			resultId: id,
			content: signature,
		};
	}

	/** A peer or extension message. */
	function customSegment(entry: PlainObject, previous: Segment | undefined): Segment {
		if (entry.display === false) return { kind: "custom", blocks: [], tools: [], toolIds: [] };
		const custom = buildCustomMessage(entry);
		const signature = `${custom.customType}\u0000${contentText(custom.content)}`;
		if (previous?.kind === "custom" && previous.content === signature) return reuse(previous);
		try {
			stats.built += 1;
			const component = new CustomMessageComponent(custom, undefined, markdownTheme, OUTPUT_PAD);
			return { kind: "custom", blocks: [expandableBlock(component)], tools: [], toolIds: [], content: signature };
		} catch {
			return otherSegment("custom message could not be rendered");
		}
	}

	/** A compaction of the conversation. */
	function compactionSegment(source: PlainObject, previous: Segment | undefined): Segment {
		const summary = asString(source.summary);
		const tokensBefore = asNumber(source.tokensBefore);
		const signature = `${tokensBefore}\u0000${summary}`;
		if (previous?.kind === "compaction" && previous.content === signature) return reuse(previous);
		try {
			stats.built += 1;
			const component = new CompactionSummaryMessageComponent(
				{ role: "compactionSummary", summary, tokensBefore, timestamp: 0 },
				markdownTheme,
				OUTPUT_PAD,
			);
			return { kind: "compaction", blocks: [expandableBlock(component)], tools: [], toolIds: [], content: signature };
		} catch {
			return otherSegment("compaction could not be rendered");
		}
	}

	/** A summary of a branch of the conversation. */
	function branchSegment(source: PlainObject, previous: Segment | undefined): Segment {
		const summary = asString(source.summary);
		const fromId = asString(source.fromId);
		const signature = `${fromId}\u0000${summary}`;
		if (previous?.kind === "branch" && previous.content === signature) return reuse(previous);
		try {
			stats.built += 1;
			const component = new BranchSummaryMessageComponent(
				{ role: "branchSummary", summary, fromId: fromId || null, timestamp: 0 },
				markdownTheme,
				OUTPUT_PAD,
			);
			return { kind: "branch", blocks: [expandableBlock(component)], tools: [], toolIds: [], content: signature };
		} catch {
			return otherSegment("branch summary could not be rendered");
		}
	}

	/** A `!!` command of the agent. */
	function bashSegment(message: PlainObject, previous: Segment | undefined): Segment {
		const command = asString(message.command);
		const output = asString(message.output);
		const signature = `${command}\u0000${output}`;
		if (previous?.kind === "bash" && previous.content === signature) return reuse(previous);
		try {
			stats.built += 1;
			const component = new BashExecutionComponent(command, tui, message.excludeFromContext === true, OUTPUT_PAD);
			// The native component starts a spinner; completing it stops the
			// spinner again, so the viewer never leaves a timer behind.
			component.setComplete(
				typeof message.exitCode === "number" ? message.exitCode : undefined,
				message.cancelled === true,
				undefined,
				typeof message.fullOutputPath === "string" ? message.fullOutputPath : undefined,
			);
			if (output) component.appendOutput(output);
			bashRows.push(component);
			return { kind: "bash", blocks: [expandableBlock(component)], tools: [], toolIds: [], content: signature };
		} catch {
			return otherSegment("command could not be rendered");
		}
	}

	/**
	 * Build the message of a custom (peer) message.
	 *
	 * Peer messages carry their sender in the content prefix and in the
	 * details; the viewer shows the sender in the label of the message.
	 */
	function buildCustomMessage(source: PlainObject): ConstructorParameters<typeof CustomMessageComponent>[0] {
		const customType = asString(source.customType, "custom");
		const raw = source.content;
		const text = contentText(raw);
		const details = isPlainObject(source.details) ? source.details : undefined;
		const sender = asString(details?.from) || asString(details?.sender) || asString(details?.peerId);

		let label = customType;
		let body = text;
		const prefix = PEER_SENDER_PREFIX.exec(text);
		if (customType === PEER_CUSTOM_TYPE || prefix) {
			const from = sender || (prefix ? prefix[1]?.trim() : "") || "unknown";
			label = `peer ${from}`;
			body = prefix ? text.slice(prefix[0].length) : text;
		}
		// The sender prefix belongs to the label, not to the body.
		const content =
			typeof raw === "string"
				? body
				: Array.isArray(raw)
					? raw.map((block, index) => {
							if (index !== 0 || !isPlainObject(block) || block.type !== "text") return block;
							return { ...block, text: body };
						})
					: body;
		return {
			role: "custom",
			customType: label,
			content,
			display: source.display !== false,
			details,
			timestamp: 0,
		};
	}

	/* ------------------------------ rendering ----------------------------- */

	function render(snapshot: ViewerSnapshot, width: number, expanded: boolean, showThinking: boolean): string[] {
		if (disposed) return [];
		if (!snapshot || typeof width !== "number" || width <= 0) return [];

		// Rebuild the history only when the data changed. The segments that
		// did not change keep their components - a streaming agent only
		// rebuilds its tail.
		if (builtId !== snapshot.id || builtRevision !== snapshot.revision) {
			builtId = snapshot.id;
			builtRevision = snapshot.revision;
			rebuild(Array.isArray(snapshot.entries) ? snapshot.entries : [], expanded, showThinking);
			cachedLines = undefined;
			appliedWidth = undefined;
		}

		if (appliedExpanded !== expanded) {
			appliedExpanded = expanded;
			for (const block of blocks) block.setExpanded?.(expanded);
			cachedLines = undefined;
		}

		if (appliedThinking !== showThinking) {
			appliedThinking = showThinking;
			for (const block of blocks) block.setThinkingVisible?.(showThinking);
			cachedLines = undefined;
		}

		if (appliedWidth === width && cachedLines) return cachedLines.slice();

		const lines: string[] = [];
		for (const block of blocks) {
			try {
				lines.push(...block.render(width));
			} catch {
				lines.push(...fallbackBlock("could not render this entry").render(width));
			}
		}
		appliedWidth = width;
		cachedLines = lines;
		return lines.slice();
	}

	function dispose(): void {
		if (disposed) return;
		disposed = true;
		// The viewer never marks a call as running, so no native row has a
		// clock - the cleanup below is the safety net for the rows that did.
		for (const row of allToolRows) stopToolClock(row);
		for (const bash of bashRows) stopBashSpinner(bash);
		allToolRows.clear();
		toolRows.clear();
		toolArgs.clear();
		bashRows.length = 0;
		segments = [];
		blocks = [];
		builtId = undefined;
		builtRevision = undefined;
		appliedExpanded = undefined;
		appliedThinking = undefined;
		appliedWidth = undefined;
		cachedLines = undefined;
		toolRenderers.clear();
	}

	const renderer: ViewerRenderer = { render, dispose };
	rendererDiagnostics.set(renderer, stats);
	return renderer;
}

/**
 * Pick the renderers of a public Pi tool definition.
 *
 * Pi resolves the renderers of a tool dynamically (`ToolRenderers`), so the
 * generic parameter types of a concrete definition are not structurally
 * assignable to it - the runtime shape is identical, though.
 */
function renderersOf(definition: unknown): ToolRenderers {
	const source = definition as {
		renderShell?: "default" | "self";
		renderCall?: unknown;
		renderResult?: unknown;
	};
	return {
		renderShell: source.renderShell,
		renderCall: source.renderCall,
		renderResult: source.renderResult,
	} as unknown as ToolRenderers;
}

/** First line of a text, clipped for the fallback lines. */
function firstLine(text: string): string {
	const index = text.indexOf("\n");
	const line = index === -1 ? text : text.slice(0, index);
	return line.length > 120 ? `${line.slice(0, 119)}…` : line;
}
