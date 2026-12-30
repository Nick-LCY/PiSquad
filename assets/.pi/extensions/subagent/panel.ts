import type { ExtensionCommandContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";
import type { ViewerSnapshot } from "./viewer-data.js";
import { openAgentViewer } from "./viewer.js";

export interface PanelRow {
	id: string;
	agent: string;
	status: "idle" | "running" | "suspended";
	turns: number;
	context: string;
	/** 累计 token 原始值（input + output + cacheRead + cacheWrite），面板只做人类可读缩写。 */
	tokens?: number;
	runKey?: unknown;
}

/** 面板动作集合：view 为可选的只读快照入口，缺失时 Enter 不打开查看器。 */
export interface PanelActions {
	list: () => PanelRow[];
	kill: (id: string) => void | Promise<void>;
	delete: (id: string) => void | Promise<void>;
	view?: (id: string) => ViewerSnapshot | undefined;
	/**
	 * 存活探针：返回 false 表示背后的会话运行时已经消失
	 * （session shutdown、session 切换、扩展重载或 manager 被替换）。
	 * 面板会立即关闭，并且不会把旧列表挂到新宿主上。
	 */
	liveness?: () => boolean;
}

/**
 * 全屏只读查看器的打开方式。
 *
 * 与 viewer.js 的 openAgentViewer 保持同一签名；测试可用同签名替身替换，
 * 生产路径始终走真实实现。
 */
export type PanelViewerOpener = (
	ctx: ExtensionCommandContext,
	initialId: string,
	ids: () => string[],
	view: (id: string) => ViewerSnapshot | undefined,
	options?: { signal?: AbortSignal },
) => Promise<string>;

/** 面板打开选项：仅用于注入查看器替身与生命周期信号，默认使用真实查看器。 */
export interface PanelOptions {
	openViewer?: PanelViewerOpener;
	/**
	 * 结束信号：abort 后面板停止定时器、释放输入订阅并退出查看器，
	 * 不会把旧列表重新挂回宿主。
	 */
	signal?: AbortSignal;
}

type PanelAction = "kill" | "delete";
type Choice = "cancel" | "confirm";
type StatusColor = Extract<ThemeColor, "success" | "warning" | "muted">;
interface Snapshot { id: string; status: PanelRow["status"]; runKey: unknown }
interface Columns { id: number; agent?: number; status: number; turns?: number; tokens?: number; context?: number }
interface PanelLine {
	text: string;
	selected?: boolean;
}

const PANEL_WIDGET_KEY = "pisquad-subagent-panel";
const STATUS_COLORS: Record<PanelRow["status"], StatusColor> = {
	running: "success",
	suspended: "warning",
	idle: "muted",
};

/**
 * 把累计 token 数压成人类可读的紧凑写法。
 *
 * 1000 以下原样显示，之后使用一位小数的 k / M 后缀（1.2k、12k、1.5M）。
 * 缺失值显示 "-"，与 Context 列保持一致。
 */
export function formatTokens(value: number | undefined): string {
	if (value === undefined || !Number.isFinite(value)) return "-";
	const total = Math.max(0, Math.round(value));
	if (total < 1000) return String(total);
	if (total < 1_000_000) {
		const thousands = Math.round((total / 1000) * 10) / 10;
		if (thousands >= 1000) return `${Math.round((total / 1_000_000) * 10) / 10}M`;
		return `${thousands}k`;
	}
	return `${Math.round((total / 1_000_000) * 10) / 10}M`;
}

/** Open the local panel directly above the editor while leaving its draft and focus intact. */
export async function openSubagentPanel(
	ctx: ExtensionCommandContext,
	actions: PanelActions,
	options?: PanelOptions,
): Promise<void> {
	if (ctx.mode && ctx.mode !== "tui") return;
	// 会话已经结束时不再开面板。
	if (options?.signal?.aborted) return;
	const hasEditorWidgetApi = typeof ctx.ui.setWidget === "function" && typeof ctx.ui.onTerminalInput === "function" && typeof ctx.ui.getEditorText === "function";
	if (!hasEditorWidgetApi) return openCustomTestAdapter(ctx, actions, options);

	const openViewer = options?.openViewer ?? openAgentViewer;
	const canView = typeof actions.view === "function";
	const signal = options?.signal;

	return new Promise<void>((resolve) => {
		let closed = false;
		let viewerOpen = false;
		let refresh: ReturnType<typeof setInterval> | undefined;
		let unsubscribeInput: (() => void) | undefined;
		let handlePanelInput: ((data: string) => boolean) | undefined;
		let requestRender: (() => void) | undefined;
		// 浮层代次：被替换掉的旧浮层在 dispose 时必须被忽略。
		let widgetGeneration = 0;
		// 打开面板时的会话标识：会话切换后不得把列表挂回新会话。
		const openedSessionId = sessionIdOf(ctx);

		// 面板状态放在浮层之外，查看器往返后过滤、滚动与选中项都能保留。
		let allRows = sortRows(actions.list());
		let showAll = false;
		let selectedId = allRows[0]?.id;
		let pendingAction: PanelAction | undefined;
		let captured: Snapshot | undefined;
		let choice: Choice = "cancel";
		let message = "";

		const rows = () => (showAll ? allRows : allRows.filter((row) => row.status !== "idle"));
		const current = () => rows().find((row) => row.id === selectedId);
		const sync = () => {
			allRows = sortRows(actions.list());
			if (!rows().some((row) => row.id === selectedId)) selectedId = rows()[0]?.id;
			if (captured) {
				const row = allRows.find((item) => item.id === captured?.id);
				if (!row || row.status !== captured.status || !Object.is(row.runKey, captured.runKey)) {
					pendingAction = undefined;
					captured = undefined;
					choice = "cancel";
					message = "Selection changed; action cancelled.";
				}
			}
		};
		const invalidate = () => requestRender?.();

		/** 停止列表刷新（查看器打开期间必须完全暂停）。 */
		const stopRefresh = () => {
			if (!refresh) return;
			clearInterval(refresh);
			refresh = undefined;
		};
		/** 启动列表刷新；面板关闭后不再启动。 */
		const startRefresh = () => {
			if (refresh || closed) return;
			refresh = setInterval(() => {
				if (!isAlive()) {
					finish();
					return;
				}
				if (viewerOpen) return;
				sync();
				invalidate();
			}, 1000);
			refresh.unref?.();
		};
		/** 会话是否已经切换（宿主换了会话，列表不得挂回去）。 */
		const sessionChanged = (): boolean => {
			const current = sessionIdOf(ctx);
			return !!openedSessionId && !!current && current !== openedSessionId;
		};
		/**
		 * 面板背后的会话是否还活着。
		 *
		 * 信号 abort（shutdown / 切换 / 重载）、面板已关闭、存活探针失败
		 * 或者会话已经切换，都意味着旧列表不得再挂回宿主。
		 */
		const isAlive = (): boolean => {
			if (closed) return false;
			if (signal?.aborted) return false;
			if (sessionChanged()) return false;
			try {
				return actions.liveness?.() !== false;
			} catch {
				return false;
			}
		};

		const createWidget = (tui: TUI, theme: Theme) => {
			requestRender = () => tui.requestRender();
			const generation = ++widgetGeneration;
			const component = {
				render(width: number): string[] {
					if (width <= 0) return [];
					const inset = width >= 8 ? 1 : 0;
					const bodyWidth = Math.max(0, width - 2 - inset * 2);
					const fit = (text: string) => truncateToWidth(text, bodyWidth, "", true);
					const content: PanelLine[] = [];
					const counts = {
						running: allRows.filter((row) => row.status === "running").length,
						suspended: allRows.filter((row) => row.status === "suspended").length,
						idle: allRows.filter((row) => row.status === "idle").length,
					};
					const title = theme.bold(theme.fg("accent", "Subagents"));
					const summary = theme.fg("dim", `  ${counts.running} Running · ${counts.suspended} Suspended · ${counts.idle} Idle · ${allRows.length} Total`);
					const list = rows();
					const terminalRows = tui.terminal.rows;
					const editorRows = estimateEditorRows(ctx.ui.getEditorText(), width);
					const footerRows = terminalRows > 6 ? 1 : 0;
					const heightBudget = Math.max(0, terminalRows - editorRows - footerRows);
					const compactHeight = heightBudget < (pendingAction ? 10 : 7);
					content.push({ text: fit(title + summary) });

					if (heightBudget < 3) return [];
					if (compactHeight) {
						if (heightBudget >= 4) {
							if (pendingAction && captured) {
								const effect = pendingAction === "kill" ? "history kept" : "history removed";
								content.push({ text: fit(theme.fg("warning", `${pendingAction === "kill" ? "Kill" : "Delete"} ${captured.id}? ${choice === "cancel" ? "Cancel" : "Confirm"}`)) });
								content.push({ text: fit(theme.fg("muted", `Enter selects · Esc cancels · ${effect}`)) });
							} else {
								const selected = current();
								const summaryText = selected
									? `${selected.id} ${selected.agent} · ${selected.status} · ${formatTokens(selected.tokens)}`
									: list.length ? "No visible subagents." : "No subagents.";
								content.push({
									text: fit(theme.fg("muted", summaryText)),
									selected: !!selected,
								});
								content.push({ text: fit(theme.fg("dim", compactHint(showAll, canView))) });
							}
						}
						return framePanel(content.slice(0, heightBudget - 2), width, inset, theme);
					}

					const table = makeColumns(list, bodyWidth);
					const availableRows = Math.max(0, heightBudget - (pendingAction ? 10 : 7));
					const needsScrollHint = list.length > availableRows;
					const maxRows = Math.max(0, availableRows - (needsScrollHint ? 1 : 0));
					const selectedIndex = list.findIndex((row) => row.id === selectedId);
					const start = Math.max(0, Math.min(selectedIndex - Math.floor(maxRows / 2), list.length - maxRows));
					const shown = list.slice(start, start + maxRows);
					content.push({ text: fit(theme.fg("borderAccent", "─".repeat(bodyWidth))) });
					if (!list.length) {
						content.push({ text: fit(theme.fg("muted", showAll ? "No subagents yet." : "No active subagents. Press Tab to show all.")) });
					} else {
						content.push({ text: fit(renderHeader(table, theme)) });
						for (const row of shown) {
							const selected = row.id === selectedId;
							const color = STATUS_COLORS[row.status];
							const cellStatus = selected ? statusLabel(row.status) : theme.fg(color, statusLabel(row.status));
							const cells = rowCells(row, table, cellStatus);
							content.push({ text: fit(`${selected ? "› " : "  "}${cells}`), selected });
						}
						if (needsScrollHint) content.push({ text: fit(theme.fg("dim", `${list.length} agents · ↑/↓ to scroll`)) });
					}
					content.push({ text: fit(theme.fg("borderAccent", "─".repeat(bodyWidth))) });
					if (pendingAction && captured) {
						content.push({ text: fit(theme.fg("warning", `${pendingAction === "kill" ? "Kill" : "Delete"} ${captured.id}?`)) });
						content.push({ text: fit(theme.fg("muted", pendingAction === "kill" ? "Stop this run; keep instance and history." : "Stop this run; remove instance and all stored history.")) });
						content.push({ text: fit(`${choice === "cancel" ? theme.fg("accent", "› Cancel") : "  Cancel"}   ${choice === "confirm" ? theme.fg("warning", "› Confirm") : "  Confirm"}`) });
						content.push({ text: fit(theme.fg("dim", "←/→ choose · Enter select · Esc cancel")) });
					} else {
						if (message) content.push({ text: fit(theme.fg("warning", message)) });
						content.push({ text: fit(theme.fg("dim", listHint(showAll, canView))) });
					}
					return framePanel(content, width, inset, theme);
				},
				invalidate() {},
				dispose() {
					// 已被替换掉的旧浮层（查看器往返时摘下的那一个）的 dispose 必须忽略。
					if (generation !== widgetGeneration) return;
					stopRefresh();
					if (!closed) {
						closed = true;
						unsubscribeInput?.();
						unsubscribeInput = undefined;
						resolve();
					}
				},
			};
			return component;
		};

		const subscribeInput = () => {
			unsubscribeInput = ctx.ui.onTerminalInput((data) => handlePanelInput?.(data) ? { consume: true } : undefined);
		};

		/**
		 * 打开全屏只读查看器。
		 *
		 * 顺序固定为：先摘掉面板浮层并释放键盘，再打开查看器，最后恢复列表。
		 * 这样查看器独占焦点，返回时列表的过滤、滚动与选中项都还在。
		 */
		const openViewerForRow = async (): Promise<void> => {
			if (viewerOpen || closed || !canView) return;
			const row = current();
			const view = actions.view;
			if (!row || !view) return;
			viewerOpen = true;
			// 打开查看器期间完全暂停列表刷新：不扫描用量、不重绘列表。
			stopRefresh();
			try {
				// 先摘掉浮层并释放键盘：查看器要独占屏幕与焦点，面板不能嵌套焦点。
				widgetGeneration += 1;
				unsubscribeInput?.();
				unsubscribeInput = undefined;
				ctx.ui.setWidget(PANEL_WIDGET_KEY, undefined);
				const lastId = await openViewer(ctx, row.id, () => rows().map((item) => item.id), view, { signal });
				if (lastId && rows().some((item) => item.id === lastId)) selectedId = lastId;
			} catch {
				// 查看器失败不得带走面板，回到列表即可。
			} finally {
				viewerOpen = false;
				// 会话可能已经结束（shutdown / 切换 / 重载）或 manager 被替换：
				// 旧列表绝不能挂到新宿主上，直接收尾。
				if (!isAlive()) {
					finish();
					return;
				}
				try {
					ctx.ui.setWidget(PANEL_WIDGET_KEY, createWidget, { placement: "aboveEditor" });
					subscribeInput();
					startRefresh();
					sync();
					invalidate();
				} catch {
					// 宿主已经不可用：彻底关闭，不留下浮层、输入订阅与定时器。
					finish();
				}
			}
		};

		function move(direction: number) {
			const visible = rows();
			if (visible.length) selectedId = visible[(visible.findIndex((row) => row.id === selectedId) + direction + visible.length) % visible.length]?.id;
		}
		function begin(operation: PanelAction) {
			// 捕获运行键之前刷新一次列表：比对必须是最新的一次运行。
			sync();
			const row = current();
			if (row && (operation !== "kill" || row.status !== "idle")) {
				pendingAction = operation;
				captured = { id: row.id, status: row.status, runKey: row.runKey };
				choice = "cancel";
				message = "";
			}
		}
		function handleInput(data: string): boolean {
			// 列表数据由定时刷新与关键决策点刷新负责：普通按键不重复扫描用量。
			if (viewerOpen) return false;
			// 会话已经结束：不再消费按键，直接收尾。
			if (!isAlive()) {
				finish();
				return false;
			}
			if (pendingAction) {
				if (matchesKey(data, Key.escape)) {
					pendingAction = undefined;
					captured = undefined;
					message = "";
				} else if (matchesKey(data, Key.left) || matchesKey(data, Key.right) || matchesKey(data, Key.tab)) {
					choice = choice === "cancel" ? "confirm" : "cancel";
				} else if (matchesKey(data, Key.enter)) {
					// 确认的那一刻重新读取列表：过期的运行必须被识别并取消。
					sync();
					if (choice === "confirm" && captured) {
						const operation = pendingAction;
						const snapshot = captured;
						const target = allRows.find((row) => row.id === snapshot.id);
						const valid = target && target.status === snapshot.status && Object.is(target.runKey, snapshot.runKey) && (operation !== "kill" || target.status !== "idle");
						if (valid) {
							void Promise.resolve(operation === "kill" ? actions.kill(snapshot.id) : actions.delete(snapshot.id)).then(() => {
								sync();
								message = `${operation === "kill" ? "Killed" : "Deleted"} ${snapshot.id}.`;
								invalidate();
							}).catch((error: unknown) => {
								message = error instanceof Error ? error.message : String(error);
								invalidate();
							});
						} else message = "Selection changed; action cancelled.";
					}
					pendingAction = undefined;
					captured = undefined;
				} else return false;
				invalidate();
				return true;
			}
			if (matchesKey(data, Key.escape)) {
				finish();
				return true;
			}
			if (matchesKey(data, Key.up) || data === "k") move(-1);
			else if (matchesKey(data, Key.down) || data === "j") move(1);
			else if (matchesKey(data, Key.tab)) showAll = !showAll;
			else if (matchesKey(data, Key.shift("k")) || data === "K") begin("kill");
			else if (matchesKey(data, Key.shift("d")) || data === "D") begin("delete");
			else if (matchesKey(data, Key.enter)) {
				if (!canView) return false;
				void openViewerForRow();
			} else return false;
			invalidate();
			return true;
		}

		function finish() {
			if (closed) return;
			closed = true;
			stopRefresh();
			unsubscribeInput?.();
			unsubscribeInput = undefined;
			signal?.removeEventListener("abort", onAbort);
			try {
				ctx.ui.setWidget(PANEL_WIDGET_KEY, undefined);
			} catch {
				// 宿主已经关闭：浮层由宿主自己清理。
			}
			resolve();
		}

		/** 会话结束时（shutdown / 切换 / 重载）立即关闭面板。 */
		function onAbort(): void {
			finish();
		}

		handlePanelInput = handleInput;
		ctx.ui.setWidget(PANEL_WIDGET_KEY, createWidget, { placement: "aboveEditor" });
		if (!closed) {
			subscribeInput();
			startRefresh();
			signal?.addEventListener("abort", onAbort, { once: true });
		}
	});
}

function openCustomTestAdapter(
	ctx: ExtensionCommandContext,
	actions: PanelActions,
	options?: PanelOptions,
): Promise<void> {
	return ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
		let widget: (Component & { dispose?(): void }) | undefined;
		let input: ((data: string) => { consume?: boolean; data?: string } | undefined) | undefined;
		let settled = false;
		const adapterContext = {
			mode: "tui",
			ui: {
				setWidget: (_key: string, content: ((tui: TUI, theme: Theme) => Component & { dispose?(): void }) | undefined) => {
					widget = content?.(tui, theme);
					tui.requestRender();
				},
				onTerminalInput: (handler: (data: string) => { consume?: boolean; data?: string } | undefined) => {
					input = handler;
					return () => { input = undefined; };
				},
				getEditorText: () => "",
			},
		} as unknown as ExtensionCommandContext;
		const pending = openSubagentPanel(adapterContext, actions, options);
		void pending.then(() => { settled = true; done(undefined); });
		return {
			render(width: number) { return widget?.render(width) ?? []; },
			handleInput(data: string) { input?.(data); },
			invalidate() { widget?.invalidate(); },
			dispose() {
				if (!settled) {
					input?.("\x1b");
					input?.("\x1b");
				}
				widget?.dispose?.();
			},
		};
	});
}

function statusLabel(status: PanelRow["status"]): string {
	return status[0]!.toUpperCase() + status.slice(1);
}

/**
 * 读取当前会话标识。
 *
 * 宿主不可用时返回 undefined；面板用它在查看器返回时识别会话切换，
 * 避免把旧会话的列表挂到新会话上。
 */
function sessionIdOf(ctx: ExtensionCommandContext): string | undefined {
	try {
		return ctx.sessionManager?.getSessionId?.();
	} catch {
		return undefined;
	}
}

/** 紧凑布局下的提示语。 */
function compactHint(showAll: boolean, canView: boolean): string {
	const parts: string[] = [];
	if (canView) parts.push("Enter open");
	parts.push(showAll ? "Tab active" : "Tab all");
	parts.push("Esc close");
	return parts.join(" · ");
}

/** 完整布局下的提示语。 */
function listHint(showAll: boolean, canView: boolean): string {
	const parts: string[] = ["↑/↓ move"];
	if (canView) parts.push("Enter open");
	parts.push(showAll ? "Tab active" : "Tab all");
	parts.push("Shift+K kill");
	parts.push("Shift+D delete");
	parts.push("Esc close");
	return parts.join(" · ");
}

function makeColumns(rows: PanelRow[], bodyWidth: number): Columns {
	const marker = 2;
	const ideal = {
		id: Math.max(visibleWidth("ID"), ...rows.map((row) => visibleWidth(row.id))),
		agent: Math.max(visibleWidth("Agent"), ...rows.map((row) => visibleWidth(row.agent))),
		status: Math.max(visibleWidth("Status"), ...rows.map((row) => visibleWidth(statusLabel(row.status)))),
		turns: Math.max(visibleWidth("Turns"), ...rows.map((row) => visibleWidth(String(row.turns)))),
		tokens: Math.max(visibleWidth("Tokens"), ...rows.map((row) => visibleWidth(formatTokens(row.tokens)))),
		context: Math.max(visibleWidth("Context"), ...rows.map((row) => visibleWidth(row.context || "-"))),
	};
	const visible = new Set<keyof typeof ideal>(["id", "agent", "status", "turns", "tokens", "context"]);
	const total = () => [...visible].reduce((sum, key) => sum + ideal[key], 0) + marker + visible.size - 1;
	// 窄屏时按固定顺序丢弃次要列：Context、Tokens、Turns、Agent。
	// 该顺序保证窄屏下的列集合与加入 Tokens 列之前完全一致。
	for (const key of ["context", "tokens", "turns", "agent"] as const) {
		if (total() <= bodyWidth) break;
		visible.delete(key);
	}
	const available = Math.max(0, bodyWidth - marker - visible.size + 1);
	let id = ideal.id;
	let status = ideal.status;
	if (id + status > available) {
		if (available > status) {
			id = Math.min(ideal.id, available - status);
		} else {
			id = Math.max(1, available - 1);
			status = Math.max(1, available - id);
		}
	}
	return {
		id,
		agent: visible.has("agent") ? ideal.agent : undefined,
		status,
		turns: visible.has("turns") ? ideal.turns : undefined,
		tokens: visible.has("tokens") ? ideal.tokens : undefined,
		context: visible.has("context") ? ideal.context : undefined,
	};
}

function renderHeader(columns: Columns, theme: Theme): string {
	const cells = [padCell("ID", columns.id)];
	if (columns.agent !== undefined) cells.push(padCell("Agent", columns.agent));
	cells.push(padCell("Status", columns.status));
	if (columns.turns !== undefined) cells.push(padCell("Turns", columns.turns, true));
	if (columns.tokens !== undefined) cells.push(padCell("Tokens", columns.tokens, true));
	if (columns.context !== undefined) cells.push(padCell("Context", columns.context));
	return theme.fg("dim", `  ${cells.join(" ")}`);
}

function rowCells(row: PanelRow, columns: Columns, status: string): string {
	const cells = [padCell(row.id, columns.id)];
	if (columns.agent !== undefined) cells.push(padCell(row.agent, columns.agent));
	cells.push(padCell(status, columns.status));
	if (columns.turns !== undefined) cells.push(padCell(String(row.turns), columns.turns, true));
	if (columns.tokens !== undefined) cells.push(padCell(formatTokens(row.tokens), columns.tokens, true));
	if (columns.context !== undefined) cells.push(padCell(row.context || "-", columns.context));
	return cells.join(" ");
}

function padCell(text: string, width: number, right = false): string {
	if (width <= 0) return "";
	const clipped = truncateToWidth(text, width, "…");
	const padding = " ".repeat(Math.max(0, width - visibleWidth(clipped)));
	return right ? padding + clipped : clipped + padding;
}

function estimateEditorRows(text: string, width: number): number {
	const innerWidth = Math.max(1, width - 2);
	const wrappedRows = text.split("\n").reduce((total, line) => total + Math.max(1, Math.ceil(visibleWidth(line) / innerWidth)), 0);
	return Math.max(3, wrappedRows + 2);
}

function framePanel(content: PanelLine[], width: number, inset: number, theme: Theme): string[] {
	if (width < 2) return width === 1 ? [theme.fg("borderAccent", "│")] : [];
	const contentWidth = Math.max(0, width - 2 - inset * 2);
	const border = (text: string) => theme.fg("borderAccent", text);
	const top = border(`╭${"─".repeat(width - 2)}╮`);
	const bottom = border(`╰${"─".repeat(width - 2)}╯`);
	const body = content.map((line) => {
		const text = line.selected ? stripAnsi(line.text) : line.text;
		const clipped = truncateToWidth(text, contentWidth, "", true);
		const rightSpace = Math.max(0, contentWidth - visibleWidth(clipped));
		const interior = `${" ".repeat(inset)}${clipped}${" ".repeat(rightSpace + inset)}`;
		if (!line.selected) return `${border("│")}${interior}${border("│")}`;

		// Style only after clipping and padding so resets from truncateToWidth cannot split the row.
		const selectedBgProbe = theme.bg("selectedBg", "");
		const hasSelectedBg = !/^\x1b\[49m\x1b\[49m$/.test(selectedBgProbe);
		const selected = hasSelectedBg
			? theme.style(interior, { bg: "selectedBg", fg: "text", bold: true })
			: theme.style(interior, { bg: theme.colors.accent, fg: theme.colors.text, bold: true });
		return `${border("│")}${selected}${border("│")}`;
	});
	return [top, ...body, bottom];
}

function stripAnsi(text: string): string {
	return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "");
}

function sortRows(rows: PanelRow[]): PanelRow[] {
	return [...rows].sort((a, b) => Number(b.status !== "idle") - Number(a.status !== "idle"));
}
