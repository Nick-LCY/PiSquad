/**
 * Subagent runtime manager.
 *
 * Owns the orchestration state for the subagent instances of a single
 * pi session: one small state machine per instance, the message queue
 * that feeds a live instance, and the glue that turns runner callbacks
 * into session-scoped notifications.
 *
 * Scope
 * -----
 * A manager is bound to exactly one pi session (by session id) and one
 * working directory. It never talks to the session itself: the caller
 * injects a `notify` callback, which keeps the manager usable with a
 * headless fake pi in tests.
 *
 * States
 * ------
 *   idle      - no child process. The next prompt starts a fresh one.
 *   running   - a child process is live; messages are delivered to it.
 *   suspended - the child process is frozen (idle watchdog); messages
 *               are queued until the instance is resumed.
 *
 * There is no fourth state. A settled run leaves the instance idle, and
 * a killed or deleted instance goes straight back to idle as well.
 *
 * Message delivery
 * ----------------
 * Every message goes through `pending` first:
 *
 *   - idle      -> the head of the queue becomes the `initial` delivery
 *                  of a brand new run.
 *   - running   -> the message is handed to the live run. The runner
 *                  answers `false` while it is settling, in which case
 *                  the message stays queued and is re-queued for the
 *                  next run (nothing is lost at the settlement edge).
 *   - suspended -> the message waits until the instance is resumed.
 *
 * Callbacks are guarded by a per-run `epoch` token. Killing or deleting
 * an instance bumps the token *before* the process is stopped, so a
 * late `onSettled` / `onError` callback can no longer produce a
 * notification for an instance the caller already tore down.
 */

import { AgentStore, type AgentRecord } from "./store.js";
import { resolveSkillPaths, resolveTemplate } from "./agents.js";
import { startRun as defaultStartRun } from "./runner.js";
import {
	addUsage,
	buildSnapshot,
	emptyUsage,
	liveUsageOf,
	usageTotal,
	type LiveRunState,
	type ViewerSnapshot,
	type ViewerUsage,
} from "./viewer-data.js";

/* -------------------------------------------------------------------------- */
/*                              Local contracts                               */
/* -------------------------------------------------------------------------- */

/**
 * A message handed to a subagent run.
 *
 * The shape mirrors the runner contract; it is redeclared locally so
 * this module does not depend on the runner's type exports.
 */
export interface Delivery {
	type: "steer" | "follow_up" | "peer";
	text: string;
	/** Agent id of the sender for peer deliveries. */
	from?: string;
}

/** Callbacks the runner invokes while a run is alive. */
export interface RunHooks {
	/** The run finished normally. `text` is the final assistant text. */
	onSettled: (text: string) => void;
	/** The run failed. */
	onError: (error: string) => void;
	/** The run was frozen by the idle watchdog. */
	onSuspended: (snapshot: unknown) => void;
	/** One model turn completed; `context` is the formatted context usage. */
	onTurn: (context: string) => void;
	/** A peer request arrived from the child process. */
	onPeer: (request: { action: "list" | "send"; id?: string; message?: string }) => Promise<string>;
}

/** Handle to a live run. */
export interface RunHandle {
	/** Deliver a message. Returns `false` when the run is settling. */
	send: (msg: Delivery) => boolean;
	/** Thaw a suspended run and continue it. */
	resume: () => void;
	/** Kill the process group immediately. */
	stop: () => void;
	/** Trailing output of the run. */
	tail: () => string;
	/**
	 * Live state of the run: the part of the history that is not in the
	 * session file yet. Optional - a fake runner may not provide it.
	 */
	liveState?: () => LiveRunState;
}

/** Options handed to the runner when a run starts. */
export interface RunOptions {
	agent: AgentRecord;
	cwd: string;
	sessionPath: string;
	skillPaths: string[];
	initial: Delivery;
}

/** Signature of the runner entry point (injectable for tests). */
export type StartRunFn = (options: RunOptions, hooks: RunHooks) => RunHandle;

/* -------------------------------------------------------------------------- */
/*                                  Types                                     */
/* -------------------------------------------------------------------------- */

/** The three lifecycle states of a subagent instance. */
export type AgentStatus = "idle" | "running" | "suspended";

/** A notification that should reach the owning session. */
export interface SubagentNotification {
	id: string;
	kind: "completed" | "error" | "suspended" | "message";
	/** Final assistant text, error message, serialized snapshot or peer message. */
	text: string;
}

/** Notification sink. Injected by the extension so the manager stays testable. */
export type NotifyFn = (notification: SubagentNotification) => void;

/** Result of a manager operation. */
export type ManagerResult =
	| { ok: true; text: string; details?: Record<string, unknown> }
	| { ok: false; error: string; details?: Record<string, unknown> };

/** Input of {@link SubagentManager.create}. */
export interface CreateInput {
	/** Agent template name. */
	agent: string;
	/** Optional explicit id; must match {@link CUSTOM_ID_PATTERN}. */
	id?: string;
	/** What this instance is for. */
	description: string;
	/** Optional first prompt; without it the instance stays idle. */
	prompt?: string;
	/** Optional model override, fixed for the lifetime of the instance. */
	model?: string;
	/** Optional extra skills, applied to the next process. */
	skills?: string[];
}

/** Options of {@link SubagentManager}. */
export interface SubagentManagerOptions {
	/** Working directory of the session; inherited by the child shells. */
	cwd: string;
	/** Session id the manager belongs to. */
	sessionId: string;
	/** Sink for completion / error / suspension notifications. */
	notify: NotifyFn;
	/** Store override (tests). */
	store?: AgentStore;
	/** Runner override (tests). */
	startRun?: StartRunFn;
}

/* -------------------------------------------------------------------------- */
/*                                 Constants                                  */
/* -------------------------------------------------------------------------- */

/** Custom instance ids are restricted to letters, digits and dashes. */
export const CUSTOM_ID_PATTERN = /^[a-zA-Z0-9-]+$/;

/** Default number of transcript lines returned by a transcript query. */
export const DEFAULT_TRANSCRIPT_LINES = 10;

/** Upper bound for transcript lines, to keep tool results readable. */
export const MAX_TRANSCRIPT_LINES = 50;

/** Upper bound for the number of cached viewer snapshots. */
const MAX_VIEWER_CACHE = 4;

/* -------------------------------------------------------------------------- */
/*                                  Helpers                                   */
/* -------------------------------------------------------------------------- */

function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message || error.name;
	if (typeof error === "string") return error;
	try {
		return JSON.stringify(error);
	} catch {
		return String(error);
	}
}

function trimTo(text: string, max: number): string {
	if (text.length <= max) return text;
	return `${text.slice(0, max)}…`;
}

/** Render an idle-watchdog snapshot as a short, readable block. */
export function formatSnapshot(snapshot: unknown): string {
	if (snapshot === undefined || snapshot === null) return "(no snapshot)";
	if (typeof snapshot === "string") return trimTo(snapshot, 2000);
	try {
		return trimTo(JSON.stringify(snapshot, null, 2), 2000);
	} catch {
		return String(snapshot);
	}
}

/* -------------------------------------------------------------------------- */
/*                                  Manager                                   */
/* -------------------------------------------------------------------------- */

/** Runtime state of a single instance. */
interface AgentState {
	id: string;
	status: AgentStatus;
	/** Live run, or `null` while the instance is idle. */
	handle: RunHandle | null;
	/** Messages that are not owned by a live run yet. */
	pending: Delivery[];
	/**
	 * Token of the current run. Bumped when a run starts and when the
	 * instance is killed or deleted, so stale callbacks are ignored.
	 */
	epoch: number;
	/** Template the instance was created from (cached for the viewer). */
	agent: string;
	/** Model pinned for the instance (cached for the viewer). */
	model: string;
	/** Cumulative model turns (cached for the viewer). */
	turns: number;
	/** Context usage rendering (cached for the viewer). */
	context: string;
}

/** Cached viewer snapshot of one instance. */
interface ViewerCacheEntry {
	fileVersion: number;
	liveRevision: number;
	status: AgentStatus;
	turns: number;
	context: string;
	snapshot: ViewerSnapshot;
}

/**
 * Per-session orchestrator for subagent instances.
 *
 * The manager owns everything that has to survive between tool calls:
 * the instance states, the message queues, the store handle and the
 * notification sink. It is intentionally free of pi-specific imports so
 * it can be driven by a fake pi in tests.
 */
export class SubagentManager {
	readonly cwd: string;
	readonly sessionId: string;

	private readonly store: AgentStore;
	private readonly notify: NotifyFn;
	private readonly startRun: StartRunFn;
	private readonly states = new Map<string, AgentState>();
	/** Every id ever handed out in this session; ids are never reused. */
	private readonly usedIds = new Set<string>();
	/** Cached viewer snapshots, keyed by instance id. */
	private readonly viewerCache = new Map<string, ViewerCacheEntry>();
	private disposed = false;

	constructor(options: SubagentManagerOptions) {
		this.cwd = options.cwd;
		this.sessionId = options.sessionId;
		this.notify = options.notify;
		this.store = options.store ?? new AgentStore(options.cwd, options.sessionId);
		this.startRun = options.startRun ?? (defaultStartRun as unknown as StartRunFn);

		// Existing records (a reloaded session, a resumed session) come
		// back as idle instances: no child process survives a reload.
		for (const record of this.store.list()) {
			this.usedIds.add(record.id);
			this.states.set(record.id, {
				id: record.id,
				status: "idle",
				handle: null,
				pending: [],
				epoch: 0,
				agent: record.agent,
				model: record.model,
				turns: record.turns,
				context: record.context,
			});
		}
	}

	/* ---------------------------------------------------------------- */
	/*                             Introspection                        */
	/* ---------------------------------------------------------------- */

	/** All persisted instances of this session. */
	list(): AgentRecord[] {
		return this.store.list();
	}

	/** Persisted record of one instance. */
	get(id: string): AgentRecord | undefined {
		return this.store.get(id);
	}

	/** Current lifecycle state of one instance. */
	statusOf(id: string): AgentStatus | undefined {
		return this.states.get(id)?.status;
	}

	/** Stable identity of the current run, changed whenever a run starts or is stopped. */
	runKeyOf(id: string): number | undefined {
		return this.states.get(id)?.epoch;
	}

	/* ---------------------------------------------------------------- */
	/*                            Viewer data                           */
	/* ---------------------------------------------------------------- */

	/**
	 * Read-only snapshot of one instance for the native viewer.
	 *
	 * The snapshot is built from the persisted native session file plus
	 * the live state of a running child. Nothing is written, no session
	 * is opened and the agent is never woken up.
	 *
	 * The result is cached: as long as neither the session file nor the
	 * live state changed, the very same snapshot (with the same revision)
	 * is returned, which keeps a fast poll cheap.
	 */
	snapshot(id: string): ViewerSnapshot | undefined {
		const state = this.states.get(id);
		if (!state) return undefined;

		// The counters are cheap (they are streamed from the file cursor),
		// the history is only parsed when somebody really looks at it.
		const counters = this.store.sessionUsage(id);
		const live = this.liveStateOf(id);
		const liveRevision = live?.revision ?? -1;
		const cached = this.viewerCache.get(id);
		if (
			cached &&
			cached.fileVersion === counters.version &&
			cached.liveRevision === liveRevision &&
			cached.status === state.status &&
			cached.turns === state.turns &&
			cached.context === state.context
		) {
			return cached.snapshot;
		}

		const snapshot = buildSnapshot({
			meta: {
				id: state.id,
				agent: state.agent,
				model: state.model,
				status: state.status,
				turns: state.turns,
				context: state.context,
			},
			fileEntries: this.store.sessionEntries(id),
			fileUsage: counters.usage,
			committedAssistantTimestamp: counters.lastAssistantTimestamp,
			live,
			revision: cached?.snapshot.revision,
		});

		this.viewerCache.set(id, {
			fileVersion: counters.version,
			liveRevision,
			status: state.status,
			turns: state.turns,
			context: state.context,
			snapshot,
		});
		// Bounded cache: the oldest entry is dropped when it overflows.
		while (this.viewerCache.size > MAX_VIEWER_CACHE) {
			const oldest = this.viewerCache.keys().next();
			if (oldest.done) break;
			this.viewerCache.delete(oldest.value);
		}
		return snapshot;
	}

	/**
	 * Cumulative number of tokens one instance used since it was created.
	 *
	 * The number is the raw sum of `input + output + cacheRead +
	 * cacheWrite` of every recorded model invocation. It is derived from
	 * the persisted session file, so instances that existed before this
	 * feature report their history automatically.
	 */
	tokensOf(id: string): number {
		return usageTotal(this.usageOf(id));
	}

	/** Cumulative token counters of one instance. */
	private usageOf(id: string): ViewerUsage {
		const counters = this.store.sessionUsage(id);
		const live = this.liveStateOf(id);
		return addUsage(
			counters.usage,
			liveUsageOf(live?.entries ?? [], counters.lastAssistantTimestamp),
		);
	}

	/**
	 * Release the history that the viewer kept in memory.
	 *
	 * The token counters survive (they are tiny); the parsed histories do
	 * not. The next request for a history simply parses the file again.
	 */
	releaseViewerData(): void {
		this.viewerCache.clear();
		this.store.releaseHistories();
	}

	/* ---------------------------------------------------------------- */
	/*                              Operations                          */
	/* ---------------------------------------------------------------- */

	/**
	 * Create an instance from a template.
	 *
	 * Without `prompt` the instance stays idle (no child process is
	 * spawned); with a prompt the first run starts immediately.
	 *
	 * `defaults` carries the session fallbacks: the model of the current
	 * session and its context window. They are only used when neither
	 * the caller nor the template names a model.
	 */
	create(input: CreateInput, defaults?: { model?: string; contextWindow?: number }): ManagerResult {
		if (this.disposed) return { ok: false, error: "the subagent runtime for this session was shut down" };

		const agentName = input.agent?.trim();
		if (!agentName) return { ok: false, error: "agent is required" };

		const description = input.description?.trim();
		if (!description) return { ok: false, error: "description is required" };

		// Explicit ids are validated and never reused. Without an explicit
		// id the store allocates the next free decimal number; it keeps
		// track of the numbers it handed out, so they are never reused -
		// not even after a reload.
		const explicitId = input.id?.trim();
		if (explicitId !== undefined) {
			if (!explicitId) return { ok: false, error: "id must not be empty" };
			if (!CUSTOM_ID_PATTERN.test(explicitId)) {
				return {
					ok: false,
					error: `invalid id "${explicitId}": ids may only contain letters, digits and dashes (^[a-zA-Z0-9-]+$)`,
				};
			}
			if (this.usedIds.has(explicitId)) {
				return { ok: false, error: `id "${explicitId}" is already in use; ids are never reused` };
			}
		}

		let template: { name: string; systemPrompt: string; model?: string; skills: string[] };
		try {
			template = resolveTemplate(this.cwd, agentName);
		} catch (error) {
			return { ok: false, error: `unknown agent template "${agentName}": ${errorMessage(error)}` };
		}

		const explicitModel = input.model?.trim() || template.model?.trim() || "";
		const model = explicitModel || defaults?.model?.trim() || "";
		const usesSessionDefault = !explicitModel && !!model;

		// The template skills are the default; an explicit list replaces
		// them completely, and an empty list means "no skills at all".
		const requestedSkills = input.skills !== undefined ? input.skills : (template.skills ?? []);
		let skills: string[];
		try {
			skills = this.validateSkills(requestedSkills);
		} catch (error) {
			return { ok: false, error: errorMessage(error) };
		}

		let record: AgentRecord;
		try {
			record = this.store.create(
				{
					agent: template.name,
					description,
					model,
					skills,
					systemPrompt: template.systemPrompt,
				},
				explicitId,
			);
		} catch (error) {
			return { ok: false, error: `failed to persist the new agent: ${errorMessage(error)}` };
		}

		this.usedIds.add(record.id);
		this.states.set(record.id, {
			id: record.id,
			status: "idle",
			handle: null,
			pending: [],
			epoch: 0,
			agent: record.agent,
			model: record.model,
			turns: 0,
			context: "",
		});

		// The session default is the only model whose window we know
		// before the first turn: seed the context usage so the listing
		// shows the window of a fresh instance too.
		if (usesSessionDefault && defaults?.contextWindow && defaults.contextWindow > 0) {
			const seeded = `0%/${formatWindow(defaults.contextWindow)}`;
			try {
				this.store.update(record.id, { context: seeded });
				const state = this.states.get(record.id);
				if (state) state.context = seeded;
			} catch {
				// A missing record is not fatal here.
			}
		}

		if (input.prompt?.trim()) {
			const state = this.states.get(record.id)!;
			state.pending.push({ type: "steer", text: input.prompt });
			const failure = this.flush(record.id);
			if (failure) {
				return {
					ok: false,
					error: `agent "${record.id}" was created but could not be started: ${failure}`,
					details: { id: record.id, status: state.status },
				};
			}
		}

		const status = this.states.get(record.id)?.status ?? "idle";
		const modelNote = model ? "" : " No model was pinned; the agent uses the model of its own process.";
		return {
			ok: true,
			text:
				status === "idle"
					? `Created agent ${record.id} (template ${record.agent}). Status: idle. Prompt it to start a process.${modelNote}`
					: `Created agent ${record.id} (template ${record.agent}). Status: ${status}.${modelNote}`,
			details: { id: record.id, agent: record.agent, status },
		};
	}

	/**
	 * Send a message to an instance.
	 *
	 * `mode` is `steer` (default, interrupts the current turn) or
	 * `follow_up` (queued after the current turn).
	 */
	prompt(id: string, text: string, mode: "steer" | "follow_up" = "steer"): ManagerResult {
		if (this.disposed) return { ok: false, error: "the subagent runtime for this session was shut down" };

		const trimmed = text?.trim();
		if (!trimmed) return { ok: false, error: "prompt is required" };

		const state = this.states.get(id);
		if (!state) return { ok: false, error: `unknown agent "${id}"` };

		state.pending.push({ type: mode, text: trimmed });
		const failure = this.flush(id);
		if (failure) return { ok: false, error: failure };

		const status = state.status;
		const queued = state.pending.length;
		const suffix =
			status === "suspended"
				? " queued until the agent is resumed."
				: status === "idle"
					? " the agent was started."
					: queued > 0
						? ` ${queued} message(s) still queued.`
						: "";
		return {
			ok: true,
			text: `Message accepted for agent ${id} (${mode}). Status: ${status}.${suffix}`,
			details: { id, status, mode },
		};
	}

	/** Render the instance table. */
	renderList(): string {
		const records = this.store.list();
		if (records.length === 0) return "No subagents in this session.";

		type Row = { id: string; template: string; status: string; turns: string; context: string; description: string };
		const columns = ["id", "template", "status", "turns", "context", "description"] as const;

		const rows: Row[] = records.map((record) => {
			const state = this.states.get(record.id);
			return {
				id: record.id,
				template: record.agent,
				status: state?.status ?? "idle",
				turns: String(record.turns),
				context: record.context?.trim() || "-",
				description: record.description,
			};
		});

		const widths = columns.map((column) =>
			Math.max(column.length, ...rows.map((row) => row[column].length)),
		);
		const line = (cells: string[]) =>
			cells.map((cell, index) => cell.padEnd(widths[index]!)).join("  ").trimEnd();

		return [
			line([...columns]),
			line(widths.map((width) => "-".repeat(width))),
			...rows.map((row) => line(columns.map((column) => row[column]))),
		].join("\n");
	}

	/** Tail of the session transcript of one instance. */
	transcript(id: string, lines?: number): ManagerResult {
		if (!this.states.has(id) && !this.store.get(id)) {
			return { ok: false, error: `unknown agent "${id}"` };
		}
		const requested = lines ?? DEFAULT_TRANSCRIPT_LINES;
		const count = Math.max(1, Math.min(MAX_TRANSCRIPT_LINES, Math.floor(requested) || DEFAULT_TRANSCRIPT_LINES));
		try {
			const text = this.store.transcript(id, count);
			return {
				ok: true,
				text: text?.trim() ? text : `No transcript recorded for agent ${id} yet.`,
				details: { id, lines: count },
			};
		} catch (error) {
			return { ok: false, error: `failed to read transcript for agent "${id}": ${errorMessage(error)}` };
		}
	}

	/** Update description and/or skills. The model and cwd stay fixed. */
	update(id: string, patch: { description?: string; skills?: string[] }): ManagerResult {
		if (this.disposed) return { ok: false, error: "the subagent runtime for this session was shut down" };

		const state = this.states.get(id);
		if (!state) return { ok: false, error: `unknown agent "${id}"` };

		const changes: string[] = [];
		const recordPatch: Partial<Pick<AgentRecord, "description" | "skills">> = {};

		if (patch.description !== undefined) {
			const description = patch.description.trim();
			if (!description) return { ok: false, error: "description must not be empty" };
			recordPatch.description = description;
			changes.push("description");
		}

		if (patch.skills !== undefined) {
			let skills: string[];
			try {
				skills = this.validateSkills(patch.skills);
			} catch (error) {
				return { ok: false, error: errorMessage(error) };
			}
			recordPatch.skills = skills;
			changes.push("skills");
		}

		if (changes.length === 0) {
			return { ok: false, error: "nothing to update: pass description and/or skills" };
		}

		try {
			this.store.update(id, recordPatch);
		} catch (error) {
			return { ok: false, error: `failed to update agent "${id}": ${errorMessage(error)}` };
		}

		return {
			ok: true,
			text: `Updated agent ${id} (${changes.join(", ")}). Changes apply to the next process; the model and working directory are fixed.`,
			details: { id, changed: changes },
		};
	}

	/** Thaw a suspended instance and continue it. */
	resume(id: string): ManagerResult {
		if (this.disposed) return { ok: false, error: "the subagent runtime for this session was shut down" };

		const state = this.states.get(id);
		if (!state) return { ok: false, error: `unknown agent "${id}"` };
		if (state.status !== "suspended") {
			return { ok: false, error: `agent ${id} is not suspended (status: ${state.status})` };
		}

		state.status = "running";
		try {
			state.handle?.resume();
		} catch (error) {
			state.status = "suspended";
			return { ok: false, error: `failed to resume agent "${id}": ${errorMessage(error)}` };
		}
		this.flush(id);
		return { ok: true, text: `Resumed agent ${id}.`, details: { id, status: state.status } };
	}

	/** Stop a run only if the panel row still refers to its current epoch. */
	killIfRun(id: string, runKey: unknown): ManagerResult | undefined {
		const state = this.states.get(id);
		if (!state || runKey !== state.epoch || this.disposed) return undefined;
		return this.kill(id);
	}

	/** Delete an instance only if the panel row still refers to its current epoch. */
	deleteIfRun(id: string, runKey: unknown): ManagerResult | undefined {
		const state = this.states.get(id);
		if (!state || runKey !== state.epoch || this.disposed) return undefined;
		return this.delete(id);
	}

	/** Stop the running process; the instance returns to idle. */
	kill(id: string): ManagerResult {
		if (this.disposed) return { ok: false, error: "the subagent runtime for this session was shut down" };

		const state = this.states.get(id);
		if (!state) return { ok: false, error: `unknown agent "${id}"` };

		// Killing an idle instance is a no-op: there is no process to
		// stop and the history stays untouched.
		if (state.status === "idle") {
			return {
				ok: true,
				text: `Agent ${id} is already idle; there is no process to stop.`,
				details: { id, status: "idle", dropped: 0 },
			};
		}

		const dropped = state.pending.length;
		this.stopState(state);
		return {
			ok: true,
			text: `Killed agent ${id}. Status: idle.${dropped > 0 ? ` ${dropped} queued message(s) dropped.` : ""}`,
			details: { id, status: "idle", dropped },
		};
	}

	/** Stop the process and remove the instance. */
	delete(id: string): ManagerResult {
		if (this.disposed) return { ok: false, error: "the subagent runtime for this session was shut down" };

		const state = this.states.get(id);
		if (!state) return { ok: false, error: `unknown agent "${id}"` };

		this.stopState(state);
		this.states.delete(id);
		this.viewerCache.delete(id);
		try {
			this.store.delete(id);
		} catch (error) {
			return { ok: false, error: `failed to delete agent "${id}": ${errorMessage(error)}` };
		}
		// The id stays in `usedIds`: ids are never reused.
		return { ok: true, text: `Deleted agent ${id}.`, details: { id } };
	}

	/* ---------------------------------------------------------------- */
	/*                             Lifecycle                             */
	/* ---------------------------------------------------------------- */

	/**
	 * Stop every live process and reset every instance to idle.
	 *
	 * Called on session shutdown, session switch and extension reload.
	 * The persisted records survive, so the instances can be prompted
	 * again in the next session; they come back as idle.
	 */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		for (const state of this.states.values()) {
			this.stopState(state);
		}
	}

	/* ---------------------------------------------------------------- */
	/*                              Internals                            */
	/* ---------------------------------------------------------------- */

	/**
	 * Live state of the running child of one instance.
	 *
	 * Returns `undefined` when the instance is idle: everything that
	 * happened then is already in the session file.
	 */
	private liveStateOf(id: string): LiveRunState | undefined {
		const state = this.states.get(id);
		if (!state || !state.handle) return undefined;
		try {
			return state.handle.liveState?.();
		} catch {
			// A broken runner must never break the viewer.
			return undefined;
		}
	}

	/**
	 * Validate skill names against the skills visible to the session.
	 *
	 * Validation happens before anything is persisted so a typo can
	 * never end up in the store.
	 */
	private validateSkills(skills: string[]): string[] {
		const unique = dedupe(skills);
		if (unique.length === 0) return [];
		// `resolveSkillPaths` throws for an unknown skill or a missing
		// path; the message already names the offending entry.
		const paths = resolveSkillPaths(this.cwd, unique);
		if (!Array.isArray(paths) || paths.length < unique.length) {
			throw new Error(`Unknown skill(s): ${unique.join(", ")}.`);
		}
		return unique;
	}

	/**
	 * Hand the queued messages to the instance.
	 *
	 * Returns an error string when something went wrong; the queue is
	 * left untouched in that case so nothing is lost.
	 */
	private flush(id: string): string | undefined {
		const state = this.states.get(id);
		if (!state || this.disposed) return undefined;

		// Suspended instances keep their messages until they are resumed.
		if (state.status === "suspended") return undefined;

		if (state.status === "running") {
			const handle = state.handle;
			if (!handle) return undefined;
			while (state.pending.length > 0) {
				const message = state.pending[0]!;
				let accepted: boolean;
				try {
					accepted = handle.send(message);
				} catch (error) {
					return `failed to deliver message to agent ${id}: ${errorMessage(error)}`;
				}
				// The run is settling: keep the message queued, it is
				// handed to the next run of this instance.
				if (!accepted) return undefined;
				state.pending.shift();
			}
			return undefined;
		}

		// Idle: the head of the queue starts a new run.
		if (state.pending.length === 0) return undefined;
		const initial = state.pending.shift()!;
		return this.startRunFor(state, initial);
	}

	/** Start a run for an idle instance. */
	private startRunFor(state: AgentState, initial: Delivery): string | undefined {
		const record = this.store.get(state.id);
		if (!record) {
			state.pending.unshift(initial);
			return `agent "${state.id}" no longer exists`;
		}

		let skillPaths: string[];
		try {
			skillPaths = resolveSkillPaths(this.cwd, record.skills);
		} catch (error) {
			state.pending.unshift(initial);
			return `failed to resolve skills for agent "${state.id}": ${errorMessage(error)}`;
		}

		// A new epoch invalidates the callbacks of any previous run.
		const epoch = state.epoch + 1;
		state.epoch = epoch;

		const hooks: RunHooks = {
			onSettled: (text) => this.handleSettled(state, epoch, text),
			onError: (error) => this.handleError(state, epoch, error),
			onSuspended: (snapshot) => this.handleSuspended(state, epoch, snapshot),
			onTurn: (context) => this.handleTurn(state, epoch, context),
			onPeer: (request) => this.handlePeer(state, epoch, request),
		};

		let handle: RunHandle;
		state.status = "running";
		try {
			handle = this.startRun(
				{
					agent: record,
					cwd: this.cwd,
					sessionPath: this.store.sessionPath(state.id),
					skillPaths,
					initial,
				},
				hooks,
			);
		} catch (error) {
			state.status = "idle";
			// The message stays queued: the caller may retry later.
			state.pending.unshift(initial);
			return `failed to start agent "${state.id}": ${errorMessage(error)}`;
		}

		if (state.epoch === epoch && state.status === "running") state.handle = handle;
		else handle.stop();
		return undefined;
	}

	/** The run finished normally. */
	private handleSettled(state: AgentState, epoch: number, text: string): void {
		if (this.disposed || state.epoch !== epoch) return;
		state.handle = null;
		state.status = "idle";
		const final = typeof text === "string" ? text.trim() : "";
		// No final text -> stay silent.
		if (final) this.notify({ id: state.id, kind: "completed", text: final });
		this.flush(state.id);
	}

	/** The run failed. */
	private handleError(state: AgentState, epoch: number, error: string): void {
		if (this.disposed || state.epoch !== epoch) return;
		state.handle = null;
		state.status = "idle";
		const message = (typeof error === "string" ? error : errorMessage(error)).trim();
		if (message) this.notify({ id: state.id, kind: "error", text: message });
		this.flush(state.id);
	}

	/** The run was frozen by the idle watchdog. */
	private handleSuspended(state: AgentState, epoch: number, snapshot: unknown): void {
		if (this.disposed || state.epoch !== epoch) return;
		state.status = "suspended";
		this.notify({ id: state.id, kind: "suspended", text: formatSnapshot(snapshot) });
	}

	/** One model turn finished: refresh the cumulative counters. */
	private handleTurn(state: AgentState, epoch: number, context: string): void {
		if (this.disposed || state.epoch !== epoch) return;
		const record = this.store.get(state.id);
		if (!record) return;
		const turns = record.turns + 1;
		const rendered = typeof context === "string" ? context : String(context ?? "");
		state.turns = turns;
		state.context = rendered;
		try {
			this.store.update(state.id, { turns, context: rendered });
		} catch {
			// A missing record means the instance was deleted while the
			// run was still winding down; nothing to update.
		}
	}

	/** A peer request arrived from one of the children. */
	private async handlePeer(
		state: AgentState,
		epoch: number,
		request: { action: "list" | "send"; id?: string; message?: string },
	): Promise<string> {
		if (this.disposed || state.epoch !== epoch) {
			return "error: the sending agent is no longer active";
		}
		const action = request?.action;
		if (action === "list") {
			return this.renderPeerList(state.id);
		}
		if (action === "send") {
			const targetId = request.id?.trim();
			if (!targetId) return "error: send requires the id of the target agent";
			const message = request.message ?? "";
			if (!message.trim()) return "error: send requires a non-empty message";

			const target = this.states.get(targetId);
			if (!target) return `error: unknown agent "${targetId}"`;
			target.pending.push({ type: "peer", text: message, from: state.id });
			const failure = this.flush(targetId);
			if (failure) return `error: ${failure}`;
			return `ok: message queued for agent ${targetId} (status: ${target.status})`;
		}
		return `error: unknown action "${String(action)}"`;
	}

	/**
	 * Compact listing handed to a child that asks for its peers.
	 *
	 * The list never contains the sender itself and never exposes the
	 * lifecycle state of the other agents.
	 */
	private renderPeerList(senderId: string): string {
		const records = this.store.list().filter((record) => record.id !== senderId);
		if (records.length === 0) return "no other agents in this session";
		return records.map((record) => `${record.id} (${record.agent}) - ${record.description}`).join("\n");
	}

	/**
	 * Stop a live run and reset the instance to idle.
	 *
	 * The epoch is bumped *before* the process is stopped so the late
	 * callbacks of the killed run cannot produce a notification.
	 */
	private stopState(state: AgentState): void {
		state.epoch += 1;
		state.pending.length = 0;
		const handle = state.handle;
		state.handle = null;
		state.status = "idle";
		try {
			handle?.stop();
		} catch {
			// The process may already be gone; nothing to clean up.
		}
	}
}

/** Format a token count the way context usage is rendered (1M, 200k). */
export function formatWindow(tokens: number): string {
	if (!Number.isFinite(tokens) || tokens <= 0) return "unknown";
	if (tokens >= 1_000_000) {
		const millions = tokens / 1_000_000;
		return `${millions >= 10 ? Math.round(millions) : Number(millions.toFixed(1))}M`;
	}
	if (tokens >= 1000) return `${Math.round(tokens / 1000)}k`;
	return String(tokens);
}

/** Trim, drop empties and de-duplicate a list of skill names. */
function dedupe(values: string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const value of values) {
		const trimmed = value?.trim();
		if (!trimmed) continue;
		if (seen.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out;
}
