/**
 * Subagent extension - orchestration tools for the main session.
 *
 * The main session stays the orchestrator: it never runs a task itself,
 * it creates *instances* of agent templates and steers them. Every
 * instance owns exactly one isolated `pi` child process with its own
 * context window and its own session file.
 *
 * Tools (main session only)
 * -------------------------
 *   subagent_create  - instantiate a template, optionally with a first prompt
 *   subagent_prompt  - steer / follow up an existing instance
 *   subagent_query   - list instances or read a transcript
 *   subagent_manage  - update, resume, kill or delete an instance
 *
 * Child processes
 * ---------------
 * A child is a plain `pi` process that loads this extension as well. It
 * must not see the orchestration tools (they would collide with the
 * parent's), so the child registers the peer tools instead. The switch
 * is made by identity - the child process is the one that carries
 * `PISQUAD_CHILD_ID` - not by filtering tool names out of a list.
 *
 * Sessions
 * --------
 * The runtime is scoped to the session (`sessionManager.getSessionId()`)
 * and to the working directory. Session shutdown, session switch and
 * extension reload kill every live child process and bring the
 * instances back as idle; their records survive, so they can be
 * prompted again later. Notifications are delivered through the session
 * that owns the instance, never across sessions.
 *
 * The extension never runs a background daemon: everything happens in
 * the callbacks of the child processes.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { openSubagentPanel, type PanelRow } from "./panel.js";
import { SubagentManager, type ManagerResult, type SubagentNotification } from "./manager.js";
import { registerPeerTools } from "./peer.js";
import type { ViewerSnapshot } from "./viewer-data.js";

/* -------------------------------------------------------------------------- */
/*                              Environment                                   */
/* -------------------------------------------------------------------------- */

/**
 * Environment variable that marks a process as a subagent child.
 *
 * The runner sets it to the agent id when it spawns the child, so the
 * child knows which instance it belongs to and the parent can deduce
 * the sender of a peer message from the run it belongs to.
 */
export const CHILD_ID_ENV = "PISQUAD_CHILD_ID";

/* -------------------------------------------------------------------------- */
/*                              Tool descriptions                             */
/* -------------------------------------------------------------------------- */

const CREATE_DESCRIPTION = [
	"Create a subagent instance from an agent template and optionally start it.",
	"Templates come from the project agent directory (.pi/agents) and the user agent directory.",
	"Each instance owns exactly one isolated pi process with its own context window and session file; an idle instance owns no process at all.",
	"Parameters: agent (template name), id (optional, letters/digits/dashes only, defaults to the next free decimal id such as 1, 2, 3; ids are never reused), description (what this instance is for), prompt (optional first message - without it the instance stays idle until it is prompted), model (optional provider/id override, fixed for the lifetime of the instance) and skills (optional skill list that replaces the template list; an empty list means no skills at all, and the names are validated).",
	"The working directory is inherited from the current session.",
	"The call returns immediately; the answer arrives later as a follow-up message labelled with the agent id.",
	"A reply that carries content reaches you automatically, so keep working on your own task in the meantime.",
	"When you run out of other work, end your turn - the next message from that instance wakes you up. Never sleep or poll in a loop to wait for the answer.",
	"Inside a subagent, bash commands have a 300s default timeout, so long builds and test suites need an explicit timeout.",
].join(" ");

const PROMPT_DESCRIPTION = [
	"Send a message to a subagent instance.",
	"mode 'steer' (default) interrupts the running turn with the new instruction; mode 'follow_up' queues the message behind the current turn.",
	"The call returns immediately - the reply is delivered to you later as a follow-up message labelled with the agent id.",
	"A reply that carries content reaches you automatically, so keep working on your own task in the meantime.",
	"When you run out of other work, end your turn - the next message from that instance wakes you up. Never sleep or poll in a loop to wait for the answer.",
	"An idle instance is started with the message, a suspended instance queues it until it is resumed.",
	"Inside a subagent, bash commands have a 300s default timeout.",
].join(" ");

const QUERY_DESCRIPTION = [
	"Inspect subagent instances.",
	"action 'list' shows id, template, status (idle, running or suspended), cumulative model turns, the latest context usage as percentage/window (e.g. 20%/1M) and the description. Cost and token totals are not reported.",
	"action 'transcript' returns the tail of an instance's session transcript (default 10 lines, max 50) and works for idle, running and suspended instances alike.",
	"Use it for a specific purpose only - inspect progress, diagnose a problem, or read the transcript of an instance. It is not a way to wait: never poll it in a loop for a reply.",
].join(" ");

const MANAGE_DESCRIPTION = [
	"Manage one subagent instance.",
	"action 'update' changes the description and/or the skill list only - the skills are validated before they are persisted and take effect in the next process, while the model and the working directory stay fixed.",
	"action 'resume' thaws a suspended instance and lets it continue.",
	"action 'kill' stops the running process, keeps the history and returns the instance to idle.",
	"action 'delete' stops the process and removes the instance together with its stored data.",
	"kill and delete never send a completion message.",
].join(" ");

/* -------------------------------------------------------------------------- */
/*                                 Schemas                                    */
/* -------------------------------------------------------------------------- */

const CreateParams = Type.Object(
	{
		agent: Type.String({ description: "Name of the agent template to instantiate." }),
		id: Type.Optional(
			Type.String({
				description:
					"Optional instance id. Letters, digits and dashes only. Defaults to the next free decimal id (1, 2, 3, ...). Ids are never reused.",
				pattern: "^[a-zA-Z0-9-]+$",
			}),
		),
		description: Type.String({ description: "What this instance is for. Shown by subagent_query." }),
		prompt: Type.Optional(
			Type.String({ description: "First message. Without it the instance stays idle until it is prompted." }),
		),
		model: Type.Optional(
			Type.String({ description: "Model override as provider/id. Fixed for the lifetime of the instance." }),
		),
		skills: Type.Optional(
			Type.Array(Type.String({ description: "Extra skill name to load in the next process." })),
		),
	},
	{ additionalProperties: false },
);

const PromptParams = Type.Object(
	{
		id: Type.String({ description: "Id of the instance to message." }),
		prompt: Type.String({ description: "Message for the instance." }),
		mode: Type.Optional(
			Type.Union([Type.Literal("steer"), Type.Literal("follow_up")], {
				description:
					"'steer' (default) interrupts the current turn, 'follow_up' queues the message behind it.",
			}),
		),
	},
	{ additionalProperties: false },
);

const QueryParams = Type.Object(
	{
		action: Type.Union([Type.Literal("list"), Type.Literal("transcript")], {
			description: "'list' shows all instances, 'transcript' shows the tail of one instance's session.",
		}),
		id: Type.Optional(Type.String({ description: "Instance id. Required for 'transcript'." })),
		lines: Type.Optional(
			Type.Number({ description: "Number of trailing transcript lines to return (default 10, max 50)." }),
		),
	},
	{ additionalProperties: false },
);

const ManageParams = Type.Object(
	{
		action: Type.Union([Type.Literal("update"), Type.Literal("resume"), Type.Literal("kill"), Type.Literal("delete")], {
			description: "What to do with the instance.",
		}),
		id: Type.String({ description: "Id of the instance." }),
		description: Type.Optional(Type.String({ description: "New description. Only valid for 'update'." })),
		skills: Type.Optional(
			Type.Array(Type.String({ description: "Skill list that replaces the template list. An empty list means no skills." })),
		),
	},
	{ additionalProperties: false },
);

/* -------------------------------------------------------------------------- */
/*                             Runtime registry                               */
/* -------------------------------------------------------------------------- */

/**
 * Live managers, keyed by session id.
 *
 * The map is module level on purpose: an extension reload re-runs the
 * factory but keeps the module, and the reload path disposes every
 * manager first, so a new session always starts from a clean slate.
 */
const managers = new Map<string, SubagentManager>();

/**
 * Panels that are currently open, one controller per open panel.
 *
 * The controller is aborted when the session shuts down (quit, session
 * switch, session fork, extension reload). The panel then stops its
 * timers, leaves the viewer overlay and never mounts the old list into
 * the new host.
 */
const livePanels = new Set<AbortController>();

/** Guard so the process exit hook is installed exactly once. */
let exitHookInstalled = false;

/** Build the notification sink of one session. */
function createNotifier(pi: ExtensionAPI): (notification: SubagentNotification) => void {
	return (notification) => {
		const text = formatNotification(notification);
		// No final text -> stay silent.
		if (!text) return;
		try {
			pi.sendMessage(
				{
					customType: "subagent",
					content: text,
					display: true,
					details: { id: notification.id, kind: notification.kind },
				},
				{ triggerTurn: true, deliverAs: "followUp" },
			);
		} catch {
			// The session may have been replaced while the child was
			// winding down; a stale notification is dropped.
		}
	};
}

/** Render a notification for the session. */
function formatNotification(notification: SubagentNotification): string {
	const label = `[subagent ${notification.id}]`;
	switch (notification.kind) {
		case "completed":
			return notification.text.trim() ? `${label} ${notification.text.trim()}` : "";
		case "error":
			return notification.text.trim() ? `${label} error: ${notification.text.trim()}` : "";
		case "suspended":
			return `${label} idle_suspended:\n${notification.text}`;
		case "message":
			return notification.text.trim() ? `${label} ${notification.text.trim()}` : "";
		default:
			return "";
	}
}

/** Stop every manager of every session. */
function disposeAllManagers(): void {
	for (const manager of managers.values()) {
		try {
			manager.dispose();
		} catch {
			// Never let a teardown failure escape.
		}
	}
	managers.clear();
}

/**
 * Return the manager of the current session, creating it on demand.
 *
 * The manager is scoped to the session id *and* the working directory:
 * a different directory means a different runtime.
 */
type ManagerContext = {
	cwd: string;
	sessionManager?: { getSessionId?: () => string | undefined };
};

function getManager(ctx: ManagerContext, pi: ExtensionAPI): SubagentManager {
	let sessionId = "unknown-session";
	try {
		sessionId = ctx.sessionManager?.getSessionId?.() ?? sessionId;
	} catch {
		// Ephemeral sessions still need a stable key.
	}
	const cwd = ctx.cwd;

	let manager = managers.get(sessionId);
	if (manager && manager.cwd !== cwd) {
		manager.dispose();
		managers.delete(sessionId);
		manager = undefined;
	}
	if (!manager) {
		manager = new SubagentManager({ cwd, sessionId, notify: createNotifier(pi) });
		managers.set(sessionId, manager);
	}
	return manager;
}

/** Turn a manager result into a tool result. */
function toToolResult(result: ManagerResult): AgentToolResult<Record<string, unknown>> {
	if (!result.ok) {
		return {
			content: [{ type: "text", text: result.error }],
			details: { error: result.error },
			isError: true,
		};
	}
	return {
		content: [{ type: "text", text: result.text }],
		details: result.details ?? {},
	};
}

/**
 * Report parameters that do not belong to the chosen manage action.
 *
 * `description` and `skills` only exist for `update`; every other
 * action rejects them instead of silently ignoring them.
 */
function describeExtraParams(params: { description?: string; skills?: string[] }): string | undefined {
	const extra: string[] = [];
	if (params.description !== undefined) extra.push("description");
	if (params.skills !== undefined) extra.push("skills");
	if (extra.length === 0) return undefined;
	return `action '${String((params as { action?: unknown }).action)}' does not accept ${extra.join(" or ")}; only action 'update' can change them`;
}

/** Wrap a tool body so an unexpected throw becomes an error result. */async function guard(
	body: () => Promise<AgentToolResult<Record<string, unknown>>>,
): Promise<AgentToolResult<Record<string, unknown>>> {
	try {
		return await body();
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		const result: AgentToolResult<Record<string, unknown>> = {
			content: [{ type: "text", text: `subagent tool failed: ${message}` }],
			details: { error: message },
			isError: true,
		};
		return result;
	}
}

/* -------------------------------------------------------------------------- */
/*                             Tool registration                              */
/* -------------------------------------------------------------------------- */

/** Register the four orchestration tools of the main session. */
function registerMainTools(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "subagent_create",
		label: "Subagent Create",
		description: CREATE_DESCRIPTION,
		parameters: CreateParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			return guard(async () => {
				const manager = getManager(ctx, pi);
				const result = manager.create(
					{
						agent: params.agent,
						id: params.id,
						description: params.description,
						prompt: params.prompt,
						model: params.model,
						skills: params.skills,
					},
					{
						model: ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined,
						contextWindow: ctx.model?.contextWindow,
					},
				);
				return toToolResult(result);
			});
		},
	});

	pi.registerTool({
		name: "subagent_prompt",
		label: "Subagent Prompt",
		description: PROMPT_DESCRIPTION,
		parameters: PromptParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			return guard(async () => {
				const manager = getManager(ctx, pi);
				const result = manager.prompt(params.id, params.prompt, params.mode ?? "steer");
				return toToolResult(result);
			});
		},
	});

	pi.registerTool({
		name: "subagent_query",
		label: "Subagent Query",
		description: QUERY_DESCRIPTION,
		parameters: QueryParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			return guard(async () => {
				const manager = getManager(ctx, pi);
				if (params.action === "list") {
					return toToolResult({ ok: true, text: manager.renderList() });
				}
				const id = params.id?.trim();
				if (!id) {
					return toToolResult({ ok: false, error: "action 'transcript' requires the id of an agent" });
				}
				return toToolResult(manager.transcript(id, params.lines));
			});
		},
	});

	pi.registerTool({
		name: "subagent_manage",
		label: "Subagent Manage",
		description: MANAGE_DESCRIPTION,
		parameters: ManageParams,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			return guard(async () => {
				const unsupported = Object.keys(params as object).filter(
					(key) => !["action", "id", "description", "skills"].includes(key),
				);
				if (unsupported.length) {
					return toToolResult({
						ok: false,
						error: `action 'update' does not support ${unsupported.join(" or ")}; only description and skills can be changed`,
					});
				}
				const manager = getManager(ctx, pi);
				switch (params.action) {
					case "update": {
						if (params.description === undefined && params.skills === undefined) {
							return toToolResult({
								ok: false,
								error: "action 'update' needs a description and/or a skill list",
							});
						}
						return toToolResult(
							manager.update(params.id, { description: params.description, skills: params.skills }),
						);
					}
					case "resume": {
						const extra = describeExtraParams(params);
						if (extra) return toToolResult({ ok: false, error: extra });
						return toToolResult(manager.resume(params.id));
					}
					case "kill": {
						const extra = describeExtraParams(params);
						if (extra) return toToolResult({ ok: false, error: extra });
						return toToolResult(manager.kill(params.id));
					}
					case "delete": {
						const extra = describeExtraParams(params);
						if (extra) return toToolResult({ ok: false, error: extra });
						return toToolResult(manager.delete(params.id));
					}
					default:
						return toToolResult({ ok: false, error: `unknown action "${String(params.action)}"` });
				}
			});
		},
	});

	// Open the local panel on demand. The panel captures run keys so stale
	// actions cannot affect a newer run of an instance.
	if (typeof pi.registerCommand === "function") {
		pi.registerCommand("subagents", {
			description: "Open the subagent session panel",
			handler: async (_args: string, ctx: ExtensionCommandContext) => {
				if (!ctx.hasUI) return;
				const manager = getManager(ctx, pi);
				const rowRunKeys = new Map<string, unknown>();
				const panel = new AbortController();
				livePanels.add(panel);
				const actions = {
					list: (): PanelRow[] => {
						// `tokens` is an optional field of the panel row; the
						// local type keeps this file compiling against a panel
						// that does not know the field yet.
						const rows: (PanelRow & { tokens?: number })[] = manager.list().map((record) => {
							const runKey = manager.runKeyOf(record.id);
							rowRunKeys.set(record.id, runKey);
							return {
								id: record.id,
								agent: record.agent,
								status: manager.statusOf(record.id) ?? "idle",
								turns: record.turns,
								context: record.context?.trim() || "-",
								runKey,
								tokens: manager.tokensOf(record.id),
							};
						});
						for (const id of rowRunKeys.keys()) if (!rows.some((row) => row.id === id)) rowRunKeys.delete(id);
						return rows;
					},
					// Read-only view data for the native viewer. It never
					// writes, never opens a session and never wakes the
					// agent - it only reads what is already on disk.
					view: (id: string): ViewerSnapshot | undefined => manager.snapshot(id),
					// The panel closes itself as soon as the runtime behind it
					// is gone: the manager was disposed, replaced or the
					// session ended.
					liveness: (): boolean => managers.get(manager.sessionId) === manager,
					kill: (id: string): void => {
						const runKey = rowRunKeys.get(id);
						if (managers.get(manager.sessionId) === manager) manager.killIfRun(id, runKey);
					},
					delete: (id: string): void => {
						const runKey = rowRunKeys.get(id);
						if (managers.get(manager.sessionId) === manager) manager.deleteIfRun(id, runKey);
					},
				};
				try {
					await openSubagentPanel(ctx, actions, { signal: panel.signal });
				} finally {
					livePanels.delete(panel);
					// The panel (and with it the viewer) is closed: the parsed
					// history is not needed any more and is released, so an idle
					// session does not keep whole transcripts in memory.
					manager.releaseViewerData();
				}
			},
		});
	}

	// Session shutdown covers quit, session switch, session fork and the
	// extension reload: every live child process is killed and every
	// instance returns to idle.
	pi.on("session_shutdown", async () => {
		// Close the panels first: their timers stop, the viewer overlay
		// leaves the screen and the old list is never mounted again.
		for (const panel of livePanels) {
			try {
				panel.abort();
			} catch {
				// Never let a teardown failure escape.
			}
		}
		livePanels.clear();
		disposeAllManagers();
	});

	if (!exitHookInstalled) {
		exitHookInstalled = true;
		// Last resort: never leave an orphaned child process behind.
		process.once("exit", () => {
			disposeAllManagers();
		});
	}
}

/* -------------------------------------------------------------------------- */
/*                                  Entry                                     */
/* -------------------------------------------------------------------------- */

/**
 * Extension entry point.
 *
 * A child process (one carrying `PISQUAD_CHILD_ID`) registers the peer
 * tools only; the orchestration tools of the parent are excluded by
 * identity, not by a name filter.
 */
export default function (pi: ExtensionAPI): void {
	if (process.env[CHILD_ID_ENV]) {
		registerPeerTools(pi);
		return;
	}
	disposeAllManagers();
	registerMainTools(pi);
}
