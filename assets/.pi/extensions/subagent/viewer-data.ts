/**
 * Local data layer of the read-only subagent viewer.
 *
 * The viewer shows the *native* history of a sub-agent: the very same
 * JSONL session file that `pi` writes for the child process. Nothing in
 * this module opens a session, wakes an agent or writes to disk - it only
 * reshapes data that was already read.
 *
 * Three kinds of records end up in one snapshot:
 *
 *  1. Committed entries - the parsed session file. They keep their native
 *     shape (`{ type: "message", message: {...} }`, `{ type: "custom_message",
 *     customType, content, details, display }`, `{ type: "compaction", ... }`,
 *     ...), so the viewer can render them with the native Pi components.
 *  2. Live entries - synthetic, native-like entries built from the RPC
 *     events of a running child (in-flight assistant text, thinking and
 *     tool results that are still running). They use exactly the same
 *     shapes as the file entries, so the renderer needs no special case.
 *  3. Everything else (usage totals, status, counters) is metadata that
 *     the panel and the viewer header need.
 *
 * Deduplication
 * -------------
 * A live entry and the committed entry that supersedes it must never show
 * up twice. Both are keyed by their content (`entryKey`), so the committed
 * entry always wins and the temporary one disappears as soon as the file
 * caught up.
 *
 * Token accounting
 * ----------------
 * `usage` is the cumulative number of tokens of every model invocation
 * that was recorded for the instance since it was created. Only the
 * *assistant messages* are counted - they are the actual invocations of the
 * model:
 *
 *   - `message.role === "assistant"` contributes
 *     `usage.input + usage.output + usage.cacheRead + usage.cacheWrite`,
 *   - every invocation contributes exactly once,
 *   - compaction summaries, tool results and `usage` records are *not*
 *     added: they describe another batch of tokens and would double count
 *     it,
 *   - a message that is still being streamed is only added while it is
 *     missing from the session file.
 *
 * Because the numbers are derived from the persisted session file,
 * instances that were created before this feature existed report their
 * history automatically - there is nothing to migrate.
 */

import { createHash } from "node:crypto";

/* -------------------------------------------------------------------------- */
/*                                   Types                                    */
/* -------------------------------------------------------------------------- */

/** Token counters of the model invocations recorded for one instance. */
export interface ViewerUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

/**
 * One entry of the viewer history.
 *
 * The shape is deliberately open: the entry is the raw Pi session entry
 * (with its native `type` discriminator) so that the renderer can hand it
 * to the native components without a translation step.
 */
export interface ViewerEntry {
	type: string;
	[key: string]: unknown;
}

/** Lifecycle state of the instance a snapshot belongs to. */
export type ViewerStatus = "idle" | "running" | "suspended";

/** Everything the viewer needs to render one instance. */
export interface ViewerSnapshot {
	/** Id of the instance. */
	id: string;
	/** Template the instance was created from. */
	agent: string;
	/** Model pinned for the instance (empty when it uses the session default). */
	model: string;
	/** Current lifecycle state. */
	status: ViewerStatus;
	/** Cumulative number of model turns. */
	turns: number;
	/** Context usage rendering, e.g. `20%/1M`. */
	context: string;
	/** Cumulative token counters. */
	usage: ViewerUsage;
	/** History: committed entries first, live entries last. */
	entries: ViewerEntry[];
	/** Counter that changes whenever the content of the snapshot changed. */
	revision: number;
}

/** A tool execution that is currently running (or has just finished). */
export interface LiveToolState {
	/** Id of the tool call this execution belongs to. */
	toolCallId: string;
	/** Name of the tool. */
	toolName: string;
	/** Arguments the tool was called with. */
	args?: unknown;
	/** Output produced so far. */
	partial: string;
	/** True once the execution finished. */
	done: boolean;
	/** True when the execution failed. */
	isError: boolean;
	/** Final output of a finished execution. */
	result: string;
}

/** Live (not yet committed) part of a running instance. */
export interface LiveRunState {
	/** Native-like entries that are not in the session file yet. */
	entries: ViewerEntry[];
	/** Counter that changes whenever the live content changed. */
	revision: number;
}

/** Metadata of one instance, as the registry knows it. */
export interface ViewerMeta {
	id: string;
	agent: string;
	model: string;
	status: ViewerStatus;
	turns: number;
	context: string;
}

/* -------------------------------------------------------------------------- */
/*                                  Helpers                                   */
/* -------------------------------------------------------------------------- */

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Short, stable hash of a string (used for entry keys). */
function hashText(text: string): string {
	return createHash("sha1").update(text, "utf8").digest("hex").slice(0, 12);
}

/** Zeroed token counters. */
export function emptyUsage(): ViewerUsage {
	return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

/**
 * Normalise a raw `usage` record into token counters.
 *
 * Returns `undefined` when the value does not look like a usage record, so
 * callers can tell "no usage" from "usage of zero tokens".
 */
export function toUsage(value: unknown): ViewerUsage | undefined {
	if (!isPlainObject(value)) return undefined;
	const input = asNumber(value.input);
	const output = asNumber(value.output);
	const cacheRead = asNumber(value.cacheRead);
	const cacheWrite = asNumber(value.cacheWrite);
	if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) return undefined;
	return { input, output, cacheRead, cacheWrite };
}

/** Sum of two token counters. */
export function addUsage(first: ViewerUsage, second: ViewerUsage): ViewerUsage {
	return {
		input: first.input + second.input,
		output: first.output + second.output,
		cacheRead: first.cacheRead + second.cacheRead,
		cacheWrite: first.cacheWrite + second.cacheWrite,
	};
}

/** Total number of tokens of a counter set. */
export function usageTotal(usage: ViewerUsage): number {
	return usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

/**
 * The usage recorded by one entry - but only for the assistant messages.
 *
 * Only the assistant messages are the actual model invocations of an
 * instance. A compaction summary, a tool result and a `usage` record
 * describe a *different* batch of tokens; adding them on top would count
 * the same tokens twice.
 */
export function assistantUsage(entry: ViewerEntry): ViewerUsage | undefined {
	if (entry.type !== "message") return undefined;
	const message = entry.message;
	if (!isPlainObject(message)) return undefined;
	if (message.role !== "assistant") return undefined;
	return toUsage(message.usage);
}

/** The timestamp of the assistant message of an entry (0 when it has none). */
export function assistantTimestamp(entry: ViewerEntry): number {
	if (entry.type !== "message") return 0;
	const message = entry.message;
	if (!isPlainObject(message)) return 0;
	if (message.role !== "assistant") return 0;
	return typeof message.timestamp === "number" ? message.timestamp : 0;
}

/**
 * Cumulative token counters of a list of entries.
 *
 * Every entry is counted at most once (entries are identified by their
 * native `id`), so a rewritten file can never inflate the total.
 */
export function computeUsage(entries: readonly ViewerEntry[]): ViewerUsage {
	const totals = emptyUsage();
	const seen = new Set<string>();
	for (const entry of entries) {
		const id = typeof entry.id === "string" ? entry.id : "";
		if (id) {
			if (seen.has(id)) continue;
			seen.add(id);
		}
		const usage = assistantUsage(entry);
		if (!usage) continue;
		totals.input += usage.input;
		totals.output += usage.output;
		totals.cacheRead += usage.cacheRead;
		totals.cacheWrite += usage.cacheWrite;
	}
	return totals;
}

/**
 * The usage of the live entries that are not committed yet.
 *
 * A live assistant message is added only while it is still missing from
 * the session file: `committedTimestamp` is the timestamp of the newest
 * assistant message that is already on disk. That keeps every model
 * invocation counted exactly once, no matter whether the viewer looks at
 * it before or after it was written.
 */
export function liveUsageOf(entries: readonly ViewerEntry[], committedTimestamp: number): ViewerUsage {
	const totals = emptyUsage();
	for (const entry of entries) {
		const timestamp = assistantTimestamp(entry);
		if (timestamp > 0 && timestamp <= committedTimestamp) continue;
		const usage = assistantUsage(entry);
		if (!usage) continue;
		totals.input += usage.input;
		totals.output += usage.output;
		totals.cacheRead += usage.cacheRead;
		totals.cacheWrite += usage.cacheWrite;
	}
	return totals;
}

/**
 * The active branch of a session file.
 *
 * Pi stores a session as an append-only tree: every entry points at its
 * parent and the leaf is the last entry in file order. The viewer follows
 * that path, exactly like Pi does when it renders a session. Legacy flat
 * files (without tree metadata) keep their file order.
 */
export function selectActiveBranch(entries: readonly ViewerEntry[]): ViewerEntry[] {
	const sessionEntries = entries.filter((entry) => entry.type !== "session");
	if (sessionEntries.length === 0) return [];

	const hasTree = sessionEntries.every(
		(entry) => typeof entry.id === "string" && Object.prototype.hasOwnProperty.call(entry, "parentId"),
	);
	if (!hasTree) return sessionEntries;

	const byId = new Map<string, ViewerEntry>();
	for (const entry of sessionEntries) {
		if (typeof entry.id === "string") byId.set(entry.id, entry);
	}

	const path: ViewerEntry[] = [];
	const seen = new Set<string>();
	let current: ViewerEntry | undefined = sessionEntries[sessionEntries.length - 1];
	while (current) {
		const id = typeof current.id === "string" ? current.id : "";
		if (id) {
			if (seen.has(id)) break;
			seen.add(id);
		}
		path.push(current);
		const parentId = current.parentId;
		if (typeof parentId !== "string" || parentId === "") break;
		current = byId.get(parentId);
	}
	path.reverse();
	return path;
}

/** Text of a message content field (string or content block array). */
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

/** Ids of the tool calls of an assistant message. */
function toolCallIds(message: Record<string, unknown>): string[] {
	const content = Array.isArray(message.content) ? message.content : [];
	const ids: string[] = [];
	for (const block of content) {
		if (!isPlainObject(block)) continue;
		if (block.type !== "toolCall") continue;
		const id = typeof block.id === "string" ? block.id : String(block.name ?? "");
		if (id) ids.push(id);
	}
	return ids;
}

/**
 * A coarse bucket that groups the entries that may describe the same
 * message.
 *
 * The bucket is used to find the candidates of a deduplication; the final
 * decision is made by {@link isSameEntry}.
 */
export function entryKey(entry: ViewerEntry): string | undefined {
	if (entry.type !== "message") return undefined;
	const message = entry.message;
	if (!isPlainObject(message)) return undefined;

	const role = message.role;
	if (role === "toolResult") {
		const id = typeof message.toolCallId === "string" ? message.toolCallId : "";
		return id ? `tool:${id}` : undefined;
	}

	if (role === "assistant") {
		const calls = toolCallIds(message);
		if (calls.length > 0) return `assistant:${calls.join(",")}`;
		return `assistant:text:${hashText(contentText(message.content))}`;
	}

	if (role === "user") {
		return `user:${hashText(contentText(message.content))}`;
	}

	return undefined;
}

/** The timestamp of a message, when it has one. */
function messageTimestamp(message: Record<string, unknown>): number | undefined {
	return typeof message.timestamp === "number" ? message.timestamp : undefined;
}

/**
 * True when two entries describe the same message.
 *
 * A live entry and the committed entry that supersedes it must be
 * recognised as one and the same. The comparison is content based, but the
 * timestamp separates two identical answers of two different turns.
 */
export function isSameEntry(first: ViewerEntry, second: ViewerEntry): boolean {
	const a = first.message;
	const b = second.message;
	if (!isPlainObject(a) || !isPlainObject(b)) return false;
	if (a.role !== b.role) return false;

	if (a.role === "toolResult") {
		const idA = typeof a.toolCallId === "string" ? a.toolCallId : "";
		const idB = typeof b.toolCallId === "string" ? b.toolCallId : "";
		return idA !== "" && idA === idB;
	}

	if (a.role === "assistant") {
		const callsA = toolCallIds(a);
		const callsB = toolCallIds(b);
		if (callsA.length > 0 || callsB.length > 0) {
			return callsA.length === callsB.length && callsA.every((id, index) => id === callsB[index]);
		}
		if (contentText(a.content) !== contentText(b.content)) return false;
		return sameMoment(a, b);
	}

	if (a.role === "user") {
		if (contentText(a.content) !== contentText(b.content)) return false;
		return sameMoment(a, b);
	}

	return false;
}

/**
 * True when two messages belong to the same moment.
 *
 * Two messages with different timestamps are never the same message - that
 * is what keeps two identical answers of two different turns apart.
 */
function sameMoment(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
	const timestampA = messageTimestamp(a);
	const timestampB = messageTimestamp(b);
	if (timestampA !== undefined && timestampB !== undefined) return timestampA === timestampB;
	return true;
}

/* -------------------------------------------------------------------------- */
/*                                  Merging                                   */
/* -------------------------------------------------------------------------- */

/**
 * Merge the committed history with the live entries of a running instance.
 *
 * A live entry whose committed twin already exists is dropped, so the
 * temporary and the committed version never show up twice.
 */
export function mergeEntries(
	committed: readonly ViewerEntry[],
	live: readonly ViewerEntry[] = [],
): ViewerEntry[] {
	// Group the committed entries so a live entry only has to be compared
	// with the few candidates that may describe the same message.
	const buckets = new Map<string, ViewerEntry[]>();
	for (const entry of committed) {
		const key = entryKey(entry);
		if (!key) continue;
		const bucket = buckets.get(key);
		if (bucket) bucket.push(entry);
		else buckets.set(key, [entry]);
	}

	const entries: ViewerEntry[] = [...committed];
	for (const entry of live) {
		const key = entryKey(entry);
		const candidates = key ? buckets.get(key) : undefined;
		if (candidates?.some((candidate) => isSameEntry(candidate, entry))) continue;
		entries.push(entry);
	}
	return entries;
}

/* -------------------------------------------------------------------------- */
/*                                  Snapshot                                  */
/* -------------------------------------------------------------------------- */

/** Everything the snapshot builder needs to know. */
export interface SnapshotInput {
	/** Metadata of the instance. */
	meta: ViewerMeta;
	/** All entries of the session file (not only the active branch). */
	fileEntries: readonly ViewerEntry[];
	/** Cumulative usage of the session file. */
	fileUsage: ViewerUsage;
	/**
	 * Timestamp of the newest assistant message that is already committed.
	 *
	 * A live message that is older was counted in `fileUsage` already.
	 */
	committedAssistantTimestamp?: number;
	/** Live state of a running instance (optional). */
	live?: LiveRunState;
	/** Revision of the previous snapshot; the new one is `revision + 1`. */
	revision?: number;
}

/**
 * True when an entry belongs to the given agent.
 *
 * Records that are explicitly owned by another agent are hidden - the
 * same rule the transcript surface applies.
 */
export function isOwnedBy(entry: ViewerEntry, agentId: string): boolean {
	const message = entry.message;
	const entryOwner = typeof entry.ownerId === "string" ? entry.ownerId : "";
	const messageOwner =
		message && typeof message === "object" && typeof (message as { ownerId?: unknown }).ownerId === "string"
			? ((message as { ownerId: string }).ownerId)
			: "";
	const owner = entryOwner || messageOwner;
	return !owner || owner === agentId;
}

/**
 * Build a snapshot from the session file and the live state of a run.
 *
 * The function is pure: it never touches the disk and never talks to a
 * running child. The caller decides when to rebuild (the manager caches
 * the result and only rebuilds when the file or the live state changed).
 */
export function buildSnapshot(input: SnapshotInput): ViewerSnapshot {
	const branch = selectActiveBranch(input.fileEntries).filter((entry) => isOwnedBy(entry, input.meta.id));
	const entries = mergeEntries(branch, input.live?.entries ?? []);
	const usage = addUsage(
		input.fileUsage,
		liveUsageOf(input.live?.entries ?? [], input.committedAssistantTimestamp ?? 0),
	);

	return {
		id: input.meta.id,
		agent: input.meta.agent,
		model: input.meta.model,
		status: input.meta.status,
		turns: input.meta.turns,
		context: input.meta.context,
		usage,
		entries,
		revision: (input.revision ?? 0) + 1,
	};
}
