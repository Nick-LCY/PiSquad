/**
 * Sub-agent registry and persistence.
 *
 * Every sub-agent belongs to the parent session that created it. The
 * parent session owns a private directory tree below the project root:
 *
 *   <cwd>/.pi/.pisquad/subagents/<parent-session>/
 *       registry.json                       # metadata of every agent
 *       <agent-dir>/session.jsonl           # native pi session transcript
 *       <agent-dir>/meta.json               # per-agent session metadata
 *
 * Design notes
 * ------------
 * - The directory name of a parent session / agent id is *encoded* (readable
 *   slug + short hash of the exact id). That keeps ids that only differ in
 *   case (`Foo` vs `foo`) apart even on case-insensitive file systems, and
 *   makes path traversal impossible.
 * - `registry.json` is written atomically (temp file + rename) so a crash
 *   can never leave a half written registry behind.
 * - Nothing is written until the first agent is created: listing an empty
 *   store must not create directories, open sessions or touch the disk.
 * - The runtime directory is private (`0700` directories, `0600` files) and
 *   is excluded from git: `<cwd>/.pi/.pisquad/subagents/.gitignore` holds a
 *   single `*` rule that is scoped to that directory only. The pisquad
 *   install state (`state.json`, `backups/`) lives next to it in
 *   `<cwd>/.pi/.pisquad/` and is never read or written by the runtime.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	assistantTimestamp,
	assistantUsage,
	emptyUsage,
	type ViewerEntry,
	type ViewerUsage,
} from "./viewer-data.js";

/** One sub-agent as tracked by the registry. */
export interface AgentRecord {
	/** Unique id inside the parent session. */
	id: string;
	/** Template name the agent was created from. */
	agent: string;
	/** Human readable purpose of this agent. */
	description: string;
	/** Fixed model for this agent (empty when the parent default is used). */
	model: string;
	/** Skill whitelist (names, not paths). */
	skills: string[];
	/** System prompt the agent runs with. */
	systemPrompt: string;
	/** Number of assistant turns so far. */
	turns: number;
	/** Context usage rendering, e.g. `20% / 1M`. */
	context: string;
}

/** Project configuration directory of the host (`<cwd>/.pi`). */
const PROJECT_CONFIG_DIR_NAME = ".pi";
/** Pisquad's own directory inside the project configuration (`<cwd>/.pi/.pisquad`). */
const PISQUAD_DIR_NAME = ".pisquad";
const SUBAGENTS_DIR_NAME = "subagents";
const REGISTRY_FILE = "registry.json";
const META_FILE = "meta.json";
const SESSION_FILE = "session.jsonl";
const GITIGNORE_FILE = ".gitignore";

/** Current on-disk registry schema version. */
const REGISTRY_VERSION = 1;
/** Native pi session file version (see pi-coding-agent `session-manager`). */
const PI_SESSION_VERSION = 3;

/** Default number of transcript lines rendered by `transcript()`. */
const DEFAULT_TRANSCRIPT_LINES = 10;
/** Hard upper bound for `transcript()` lines. */
const MAX_TRANSCRIPT_LINES = 50;
/** Maximum number of characters kept per rendered transcript line. */
const MAX_TRANSCRIPT_LINE_CHARS = 400;
/** Maximum number of bytes read from the tail of a session file. */
const MAX_TRANSCRIPT_READ_BYTES = 1024 * 1024;
/** Maximum number of session files whose counters are kept in memory. */
const MAX_CACHED_SESSION_READERS = 64;
/** Maximum number of session histories kept parsed in memory at the same time. */
const MAX_RESIDENT_HISTORIES = 2;
/** Chunk size used while streaming a session file. */
const SESSION_READ_CHUNK = 256 * 1024;

/** Manual ids must match this pattern (case sensitive, no dots / slashes). */
const MANUAL_ID_PATTERN = /^[a-zA-Z0-9-]+$/;

/* -------------------------------------------------------------------------- */
/*                              Internal shapes                               */
/* -------------------------------------------------------------------------- */

interface StoredAgent extends AgentRecord {
	createdAt: string;
	updatedAt: string;
}

interface Registry {
	version: number;
	sessionId: string;
	nextId: number;
	/** Every id ever handed out (including deleted ones — ids are never reused). */
	allocated: string[];
	/** Agents whose physical cleanup has started but not completed. */
	pendingDeletes: string[];
	agents: StoredAgent[];
}

/* -------------------------------------------------------------------------- */
/*                                  Helpers                                   */
/* -------------------------------------------------------------------------- */

/**
 * Encode an arbitrary id into a single, safe path segment.
 *
 * The readable part keeps the original characters (minus everything that is
 * not `[A-Za-z0-9_-]`), the hash suffix is derived from the *exact* id, so
 * two ids that only differ in case never share a directory — even on a
 * case-insensitive file system.
 */
function encodeSegment(raw: string): string {
	const slug = raw
		.replace(/[^A-Za-z0-9_-]+/g, "-")
		.replace(/^-+/, "")
		.replace(/-+$/, "")
		.slice(0, 48);
	const hash = createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 10);
	return slug ? `${slug}-${hash}` : `x-${hash}`;
}

/** Copy a record so callers can never mutate the store's internal state. */
function toSnapshot(record: StoredAgent): AgentRecord {
	return {
		id: record.id,
		agent: record.agent,
		description: record.description,
		model: record.model,
		skills: [...record.skills],
		systemPrompt: record.systemPrompt,
		turns: record.turns,
		context: record.context,
	};
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
	return typeof value === "string" ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function asStringArray(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.filter((item): item is string => typeof item === "string");
}

/** Create `dir` (and parents) with private permissions. */
function ensurePrivateDir(dir: string): void {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		fs.chmodSync(dir, 0o700);
	} catch {
		/* best effort — some file systems do not support chmod */
	}
}

/** Write `content` to `file` atomically (temp file + rename). */
function atomicWriteFile(file: string, content: string): void {
	const dir = path.dirname(file);
	ensurePrivateDir(dir);
	const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
	try {
		fs.writeFileSync(tmp, content, { encoding: "utf-8", mode: 0o600 });
		fs.renameSync(tmp, file);
	} catch (err) {
		try {
			fs.rmSync(tmp, { force: true });
		} catch {
			/* ignore */
		}
		throw err;
	}
}

/* -------------------------------------------------------------------------- */
/*                                  Helpers                                   */
/* -------------------------------------------------------------------------- */

function readTail(file: string): string {
	let size: number;
	try {
		size = fs.statSync(file).size;
	} catch {
		return "";
	}
	if (size === 0) return "";

	if (size <= MAX_TRANSCRIPT_READ_BYTES) {
		try {
			return fs.readFileSync(file, "utf-8");
		} catch {
			return "";
		}
	}

	const length = MAX_TRANSCRIPT_READ_BYTES;
	let fd: number | undefined;
	try {
		fd = fs.openSync(file, "r");
		const buffer = Buffer.allocUnsafe(length);
		const bytesRead = fs.readSync(fd, buffer, 0, length, size - length);
		return buffer.subarray(0, bytesRead).toString("utf-8");
	} catch {
		return "";
	} finally {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				/* ignore */
			}
		}
	}
}

/* -------------------------------------------------------------------------- */
/*                                Transcript                                  */
/* -------------------------------------------------------------------------- */

function flattenText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (!isPlainObject(block)) continue;
		// `thinking` blocks are hidden reasoning — never rendered.
		if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
	}
	return parts.join("\n");
}

function preview(value: string, limit = MAX_TRANSCRIPT_LINE_CHARS): string {
	const flat = value.replace(/\s+/g, " ").trim();
	if (flat.length <= limit) return flat;
	return `${flat.slice(0, limit - 1)}…`;
}

/** Prefix written by the peer runtime into custom message content. */
const PEER_SENDER_PREFIX = /^\[from agent ([^\]\r\n]+)\]\s*/;

function senderFromDetails(details: unknown): string {
	if (!isPlainObject(details)) return "";
	return asString(details.from) || asString(details.sender) || asString(details.peerId);
}

function renderPeerMessage(content: unknown, details: unknown, fallbackSender = ""): string {
	const text = flattenText(content).trimStart();
	const match = PEER_SENDER_PREFIX.exec(text);
	const prefixSender = match ? match[1].trim() : "";
	const body = preview(match ? text.slice(match[0].length) : text);
	const sender = preview(senderFromDetails(details) || fallbackSender || prefixSender, 80);
	const head = sender ? `Peer ${sender}` : "Peer";
	return body ? `${head}: ${body}` : `${head}: (no output)`;
}

function renderCustomMessage(customType: string, content: unknown, details: unknown): string {
	if (customType === "pisquad_peer") return renderPeerMessage(content, details);
	const body = preview(flattenText(content));
	return body ? `Custom: ${body}` : "Custom: (no output)";
}

/** Keep every rendered transcript line within the documented hard cap. */
function boundTranscriptLine(line: string): string {
	if (line.length <= MAX_TRANSCRIPT_LINE_CHARS) return line;
	return `${line.slice(0, MAX_TRANSCRIPT_LINE_CHARS - 1)}…`;
}

/**
 * Follow the current active branch the same way Pi's SessionManager does:
 * the last non-header entry in file order is the leaf, and ancestors are
 * found through `parentId`. Legacy flat files (no tree metadata) keep their
 * original file order. A tail-truncated file simply yields the known suffix.
 */
function selectActiveEntries(entries: Record<string, unknown>[]): Record<string, unknown>[] {
	const sessionEntries = entries.filter((entry) => entry.type !== "session");
	const hasTree = sessionEntries.length > 0 && sessionEntries.every(
		(entry) => typeof entry.id === "string" && Object.prototype.hasOwnProperty.call(entry, "parentId"),
	);
	if (!hasTree) return entries;

	const byId = new Map<string, Record<string, unknown>>();
	for (const entry of sessionEntries) byId.set(entry.id as string, entry);

	const path: Record<string, unknown>[] = [];
	const seen = new Set<string>();
	let current: Record<string, unknown> | undefined = sessionEntries[sessionEntries.length - 1];
	while (current) {
		const id = current.id as string;
		if (seen.has(id)) break;
		seen.add(id);
		path.push(current);
		const parentId = current.parentId;
		if (typeof parentId !== "string" || parentId === "") break;
		current = byId.get(parentId);
	}
	path.reverse();
	return path;
}

function renderToolCallArgs(args: unknown): string {
	if (!isPlainObject(args)) return "";
	const entries = Object.entries(args).slice(0, 3);
	if (entries.length === 0) return "";
	return entries
		.map(([key, value]) => {
			const rendered = typeof value === "string" ? value : (JSON.stringify(value) ?? "");
			return `${key}=${preview(rendered, 40)}`;
		})
		.join(" ");
}

/**
 * Render one session message as a single transcript line.
 * Returns `null` for messages that carry no visible content.
 */
function renderMessage(message: unknown): string | null {
	if (!isPlainObject(message)) return null;

	const role = asString(message.role);
	const text = flattenText(message.content);

	if (role === "user") {
		const body = preview(text);
		return body ? `User: ${body}` : null;
	}

	if (role === "assistant") {
		const calls: string[] = [];
		if (Array.isArray(message.content)) {
			for (const block of message.content) {
				if (!isPlainObject(block)) continue;
				if (block.type !== "toolCall") continue;
				const name = asString(block.name, "tool");
				const args = renderToolCallArgs(block.arguments);
				calls.push(args ? `${name}(${args})` : name);
			}
		}
		const body = preview(text);
		const callSummary = calls.length > 0 ? ` [tool: ${preview(calls.join(", "), 160)}]` : "";
		if (!body && !callSummary) return null;
		return `Assistant: ${body}${callSummary}`.trimEnd();
	}

	if (role === "system" && !preview(text)) return null;

	if (role === "toolResult") {
		const name = asString(message.toolName, "tool");
		const isError = message.isError === true;
		const body = preview(text);
		const label = isError ? `Tool ${name} (error)` : `Tool ${name}`;
		return body ? `${label}: ${body}` : `${label}: (no output)`;
	}

	if (role === "peer") {
		const legacySender = asString(message.from) || asString(message.sender) || asString(message.peerId);
		return renderPeerMessage(message.content, message.details, legacySender);
	}

	if (role === "custom" || role === "hookMessage") {
		return renderCustomMessage(asString(message.customType), message.content, message.details);
	}

	// Other runtime roles: anything the runtime records with its own role.
	if (!role) return null;
	const sender = preview(
		asString(message.from) || asString(message.sender) || asString(message.peerId),
		80,
	);
	const label = role.charAt(0).toUpperCase() + role.slice(1);
	const body = preview(text);
	const head = sender ? `${label} ${sender}` : label;
	return body ? `${head}: ${body}` : `${head}: (no output)`;
}

/* -------------------------------------------------------------------------- */
/*                              Session file view                             */
/* -------------------------------------------------------------------------- */

/**
 * Cumulative token counters of one agent's session file.
 *
 * The counters only contain the usage of the *assistant* messages - the
 * actual model invocations of the instance. Compaction summaries, tool
 * results and `usage` records are not added on top: they would count the
 * same batch of tokens twice.
 */
export interface SessionUsageState {
	/** Cumulative token counters. */
	usage: ViewerUsage;
	/**
	 * Timestamp of the newest assistant message that is already committed.
	 *
	 * A live message with an older timestamp is already on disk and must
	 * not be added a second time.
	 */
	lastAssistantTimestamp: number;
	/** Bumped whenever the counters changed. */
	version: number;
}

/**
 * Internal state of one session file.
 *
 * The reader keeps a byte cursor, so a growing file is only read from the
 * place where the last read stopped. That keeps a frequently polled
 * viewer cheap and keeps a huge session out of the memory until somebody
 * really asks for its history.
 */
interface SessionReader {
	/** Size of the file when it was read the last time. */
	size: number;
	/** Modification time when it was read the last time. */
	mtimeMs: number;
	/** Number of bytes that are already counted. */
	offset: number;
	/** Cumulative token counters. */
	usage: ViewerUsage;
	/** Timestamp of the newest counted assistant message. */
	lastAssistantTimestamp: number;
	/** The parsed history - only while it is actually needed. */
	entries: ViewerEntry[] | undefined;
	/** Version of the reader (bumped whenever its content changed). */
	version: number;
}

/**
 * Read the bytes `[start, end)` of a file.
 *
 * The file is read in chunks, so a huge session never has to be held in
 * memory as one string.
 */
function readBytes(file: string, start: number, end: number): Buffer {
	const length = end - start;
	if (length <= 0) return Buffer.alloc(0);
	const fd = fs.openSync(file, "r");
	try {
		const chunks: Buffer[] = [];
		const buffer = Buffer.allocUnsafe(Math.min(SESSION_READ_CHUNK, length));
		let position = start;
		while (position < end) {
			const wanted = Math.min(buffer.length, end - position);
			const read = fs.readSync(fd, buffer, 0, wanted, position);
			if (read <= 0) break;
			chunks.push(Buffer.from(buffer.subarray(0, read)));
			position += read;
		}
		return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * Split a byte buffer into its complete lines.
 *
 * A trailing partial line is *not* returned: it may still be written.
 * `consumed` is the number of bytes the complete lines occupy.
 */
function splitLines(buffer: Buffer): { lines: string[]; consumed: number } {
	const lastBreak = buffer.lastIndexOf(0x0a);
	if (lastBreak < 0) return { lines: [], consumed: 0 };
	const text = buffer.subarray(0, lastBreak).toString("utf-8");
	return { lines: text.split("\n"), consumed: lastBreak + 1 };
}

/* -------------------------------------------------------------------------- */
/*                                AgentStore                                  */
/* -------------------------------------------------------------------------- */

/**
 * Registry of the sub-agents owned by one parent session.
 *
 * All methods are synchronous. Missing agents make the mutating methods
 * throw; `get()` is the only lookup that returns `undefined` instead.
 */
export class AgentStore {
	/** Project root the runtime data lives in. */
	readonly cwd: string;
	/** Id of the parent session that owns these agents. */
	readonly sessionId: string;

	/**
	 * Counters and (optionally) the parsed history of the session files.
	 *
	 * The cache is keyed by the file state (size + mtime), so a refresh
	 * only re-reads a file that actually changed. It is bounded and
	 * disposable: it holds nothing that is not already on disk.
	 */
	private readonly sessionReaders = new Map<string, SessionReader>();
	/** Ids of the histories that are currently resident, oldest first. */
	private readonly residentHistories: string[] = [];
	/** Counter that is bumped whenever a session file changed. */
	private sessionFileVersion = 0;

	constructor(cwd: string, sessionId: string) {
		if (typeof cwd !== "string" || cwd.trim() === "") {
			throw new Error("AgentStore requires a working directory.");
		}
		if (typeof sessionId !== "string" || sessionId.trim() === "") {
			throw new Error("AgentStore requires a parent session id.");
		}
		this.cwd = path.resolve(cwd);
		this.sessionId = sessionId;
	}

	/* ------------------------------ paths ------------------------------ */

	/** `<cwd>/.pi/.pisquad` — pisquad's own directory (shared with the CLI). */
	get pisquadDir(): string {
		return path.join(this.cwd, PROJECT_CONFIG_DIR_NAME, PISQUAD_DIR_NAME);
	}

	/** `<cwd>/.pi/.pisquad/subagents` */
	get agentsRootDir(): string {
		return path.join(this.pisquadDir, SUBAGENTS_DIR_NAME);
	}

	/** `<cwd>/.pi/.pisquad/subagents/<parent-session>` */
	get sessionDir(): string {
		return path.join(this.agentsRootDir, encodeSegment(this.sessionId));
	}

	/** `<cwd>/.pi/.pisquad/subagents/<parent-session>/registry.json` */
	get registryPath(): string {
		return path.join(this.sessionDir, REGISTRY_FILE);
	}

	/** Directory holding everything owned by one agent. */
	agentDir(id: string): string {
		return path.join(this.sessionDir, encodeSegment(id));
	}

	/* ---------------------------- registry ----------------------------- */

	private readRegistry(): Registry | null {
		let raw: string;
		try {
			raw = fs.readFileSync(this.registryPath, "utf-8");
		} catch {
			return null;
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(raw);
		} catch (err) {
			throw new Error(
				`Corrupt sub-agent registry at "${this.registryPath}": ${err instanceof Error ? err.message : String(err)}`,
			);
		}
		if (!isPlainObject(parsed)) {
			throw new Error(`Corrupt sub-agent registry at "${this.registryPath}": expected a JSON object.`);
		}

		const agents: StoredAgent[] = [];
		const rawAgents = Array.isArray(parsed.agents) ? parsed.agents : [];
		for (const entry of rawAgents) {
			if (!isPlainObject(entry)) continue;
			const id = asString(entry.id);
			if (!id) continue;
			agents.push({
				id,
				agent: asString(entry.agent),
				description: asString(entry.description),
				model: asString(entry.model),
				skills: asStringArray(entry.skills),
				systemPrompt: asString(entry.systemPrompt),
				turns: asNumber(entry.turns),
				context: asString(entry.context),
				createdAt: asString(entry.createdAt),
				updatedAt: asString(entry.updatedAt),
			});
		}

		const allocated = asStringArray(parsed.allocated);
		const pendingDeletes = asStringArray(parsed.pendingDeletes);
		const nextId = asNumber(parsed.nextId, 1);

		return {
			version: asNumber(parsed.version, REGISTRY_VERSION),
			sessionId: asString(parsed.sessionId, this.sessionId),
			nextId: nextId >= 1 ? Math.floor(nextId) : 1,
			allocated,
			pendingDeletes,
			agents,
		};
	}

	private writeRegistry(registry: Registry): void {
		const payload = {
			version: REGISTRY_VERSION,
			sessionId: registry.sessionId,
			nextId: registry.nextId,
			allocated: registry.allocated,
			pendingDeletes: registry.pendingDeletes,
			agents: registry.agents,
		};
		atomicWriteFile(this.registryPath, `${JSON.stringify(payload, null, 2)}\n`);
	}

	/** Make sure the runtime directory exists and is ignored by git. */
	private ensureRuntimeLayout(): void {
		ensurePrivateDir(this.sessionDir);
		this.installGitIgnore();
	}

	/**
	 * (Re)install the nested `.gitignore` that keeps the runtime data out of
	 * version control.
	 *
	 * The rule lives in `<cwd>/.pi/.pisquad/subagents/.gitignore` and is
	 * scoped to that directory: it protects the sub-agent data without
	 * touching `<cwd>/.pi/.pisquad/.gitignore` (which belongs to the
	 * install / upgrade flow and holds the `backups/` rule) and without
	 * touching `state.json` or `backups/`.
	 *
	 * An existing file is never overwritten.
	 */
	private installGitIgnore(): void {
		const file = path.join(this.agentsRootDir, GITIGNORE_FILE);
		try {
			if (fs.existsSync(file)) return;
		} catch {
			/* fall through and try to write */
		}
		try {
			ensurePrivateDir(this.agentsRootDir);
			fs.writeFileSync(file, "*\n", { encoding: "utf-8", mode: 0o600, flag: "wx" });
		} catch {
			/* best effort — never fail a create because of git metadata */
		}
	}

	private findStored(id: string, registry: Registry): StoredAgent | undefined {
		return registry.agents.find((agent) => agent.id === id);
	}

	private requireStored(id: string): { registry: Registry; stored: StoredAgent } {
		const registry = this.readRegistry();
		if (!registry) {
			throw new Error(`Unknown sub-agent: "${id}".`);
		}
		const stored = this.findStored(id, registry);
		if (!stored) {
			throw new Error(`Unknown sub-agent: "${id}".`);
		}
		return { registry, stored };
	}

	/* ------------------------------ CRUD ------------------------------- */

	/** All agents of this parent session (snapshots). */
	list(): AgentRecord[] {
		const registry = this.readRegistry();
		if (!registry) return [];
		return registry.agents.map((agent) => toSnapshot(agent));
	}

	/** One agent by id, or `undefined` when it does not exist. */
	get(id: string): AgentRecord | undefined {
		const registry = this.readRegistry();
		if (!registry) return undefined;
		const stored = this.findStored(id, registry);
		return stored ? toSnapshot(stored) : undefined;
	}

	/**
	 * Create an agent.
	 *
	 * @param data  Agent metadata (`id`, `turns` and `context` are derived).
	 * @param id    Optional manual id; must match `^[a-zA-Z0-9-]+$`.
	 *              When omitted a monotonic decimal id is allocated, starting
	 *              at `1`, skipping ids that were used before.
	 */
	create(data: Omit<AgentRecord, "id" | "turns" | "context">, id?: string): AgentRecord {
		const registry = this.readRegistry() ?? {
			version: REGISTRY_VERSION,
			sessionId: this.sessionId,
			nextId: 1,
			allocated: [],
			pendingDeletes: [],
			agents: [],
		};

		let agentId: string;
		if (id === undefined || id === null || id === "") {
			// Monotonic allocation: never reuse a number, not even one that
			// was deleted before.
			const taken = new Set(registry.allocated);
			for (const agent of registry.agents) taken.add(agent.id);
			let candidate = String(registry.nextId);
			while (taken.has(candidate)) {
				registry.nextId += 1;
				candidate = String(registry.nextId);
			}
			registry.nextId += 1;
			agentId = candidate;
		} else {
			if (typeof id !== "string" || !MANUAL_ID_PATTERN.test(id)) {
				throw new Error(`Invalid sub-agent id: "${id}". Ids must match ${MANUAL_ID_PATTERN}.`);
			}
			const taken = new Set(registry.allocated);
			for (const agent of registry.agents) taken.add(agent.id);
			if (taken.has(id)) {
				throw new Error(`Sub-agent id already in use: "${id}".`);
			}
			agentId = id;
		}

		const now = new Date().toISOString();
		const stored: StoredAgent = {
			id: agentId,
			agent: asString(data?.agent),
			description: asString(data?.description),
			model: asString(data?.model),
			skills: asStringArray(data?.skills),
			systemPrompt: asString(data?.systemPrompt),
			turns: 0,
			context: "",
			createdAt: now,
			updatedAt: now,
		};

		registry.agents.push(stored);
		registry.allocated.push(agentId);

		this.ensureRuntimeLayout();
		this.writeRegistry(registry);
		this.createAgentFiles(stored);

		return toSnapshot(stored);
	}

	/** Patch the mutable fields of an agent. */
	update(
		id: string,
		patch: Partial<Pick<AgentRecord, "description" | "skills" | "turns" | "context">>,
	): AgentRecord {
		const { registry, stored } = this.requireStored(id);

		if (patch.description !== undefined) stored.description = asString(patch.description);
		if (patch.skills !== undefined) stored.skills = asStringArray(patch.skills);
		if (patch.turns !== undefined) stored.turns = asNumber(patch.turns, stored.turns);
		if (patch.context !== undefined) stored.context = asString(patch.context);
		stored.updatedAt = new Date().toISOString();

		this.writeRegistry(registry);
		return toSnapshot(stored);
	}

	/** Physically delete an agent and everything it owns. */
	delete(id: string): void {
		const { registry, stored } = this.requireStored(id);
		if (!registry.allocated.includes(stored.id)) registry.allocated.push(stored.id);

		// Persist cleanup intent while the record is still addressable. If this
		// write fails, neither the record nor its history has been touched.
		if (!registry.pendingDeletes.includes(stored.id)) {
			registry.pendingDeletes.push(stored.id);
			this.writeRegistry(registry);
		}

		// Only this agent's own directory is removed — never the session
		// directory and never another agent's data. A failure propagates while
		// leaving the record and pending cleanup marker available for retry.
		const dir = this.agentDir(stored.id);
		const expectedParent = path.resolve(this.sessionDir);
		const resolved = path.resolve(dir);
		if (resolved !== expectedParent && path.dirname(resolved) === expectedParent) {
			fs.rmSync(resolved, { recursive: true, force: true });
		} else {
			throw new Error(`Refusing to remove sub-agent directory outside its session: "${resolved}".`);
		}

		registry.agents = registry.agents.filter((agent) => agent.id !== stored.id);
		registry.pendingDeletes = registry.pendingDeletes.filter((pendingId) => pendingId !== stored.id);
		this.writeRegistry(registry);
	}

	/**
	 * Absolute path of the agent's native pi session file.
	 *
	 * The file is a plain pi session (`pi --session <path>` opens it
	 * directly) and is created empty-with-header when the agent is created.
	 */
	sessionPath(id: string): string {
		this.requireStored(id);
		return path.join(this.agentDir(id), SESSION_FILE);
	}

	/**
	 * Render the tail of the agent's session transcript.
	 *
	 * @param id     Agent id.
	 * @param lines  How many lines to render (default 10, max 50).
	 */
	transcript(id: string, lines: number = DEFAULT_TRANSCRIPT_LINES): string {
		this.requireStored(id);

		let count = DEFAULT_TRANSCRIPT_LINES;
		if (typeof lines === "number" && Number.isFinite(lines)) {
			count = Math.floor(lines);
			if (count < 0) count = 0;
			if (count > MAX_TRANSCRIPT_LINES) count = MAX_TRANSCRIPT_LINES;
		}
		if (count === 0) return "";

		const file = path.join(this.agentDir(id), SESSION_FILE);
		const raw = readTail(file);
		if (!raw) return "";

		const rendered = this.renderSessionLines(raw, id);
		if (rendered.length === 0) return "";
		return rendered.slice(-count).join("\n");
	}

	/**
	 * Cumulative token counters of the native session file of an agent.
	 *
	 * This is the cheap path: the file is streamed from the place where the
	 * last read stopped and only the counters are kept - the history itself
	 * stays on disk. `SessionManager` is never involved, so reading it
	 * cannot create a session, move a leaf or write anything.
	 */
	sessionUsage(id: string): SessionUsageState {
		const reader = this.readerFor(id);
		return {
			usage: { ...reader.usage },
			lastAssistantTimestamp: reader.lastAssistantTimestamp,
			version: reader.version,
		};
	}

	/**
	 * The complete history of the native session file of an agent.
	 *
	 * The history is parsed on demand and kept in memory only while it is
	 * used. A huge session is therefore never held in memory just because
	 * somebody looked at the token counter of the agent.
	 */
	sessionEntries(id: string): ViewerEntry[] {
		const reader = this.readerFor(id);
		if (!reader.entries) this.loadHistory(id, reader);
		return reader.entries ?? [];
	}

	/**
	 * Release the histories that are kept in memory.
	 *
	 * The counters survive (they are tiny), the parsed histories do not.
	 * The next request for a history simply parses the file again.
	 */
	releaseHistories(): void {
		for (const reader of this.sessionReaders.values()) reader.entries = undefined;
		this.residentHistories.length = 0;
	}

	/* ---------------------------- internals ---------------------------- */

	/**
	 * The reader of one session file, updated to the current file state.
	 */
	private readerFor(id: string): SessionReader {
		const file = path.join(this.agentDir(id), SESSION_FILE);

		let size = -1;
		let mtimeMs = -1;
		try {
			const stats = fs.statSync(file);
			size = stats.size;
			mtimeMs = stats.mtimeMs;
		} catch {
			// A missing file is a valid state: the agent has no history yet.
		}

		let reader = this.sessionReaders.get(id);
		if (!reader) {
			reader = {
				size: -1,
				mtimeMs: -1,
				offset: 0,
				usage: emptyUsage(),
				lastAssistantTimestamp: 0,
				entries: undefined,
				version: 0,
			};
			this.sessionReaders.set(id, reader);
			this.trimReaders();
		}

		if (reader.size === size && reader.mtimeMs === mtimeMs) return reader;
		this.updateReader(reader, file, size, mtimeMs);
		return reader;
	}

	/**
	 * Bring a reader in line with the file on disk.
	 *
	 * A session file is append-only, so a growing file is continued at the
	 * byte cursor. A file that shrank (or that was rewritten with the same
	 * size) is read from the beginning again.
	 */
	private updateReader(reader: SessionReader, file: string, size: number, mtimeMs: number): void {
		const grew = reader.size >= 0 && size > reader.size;
		if (!grew) {
			// The file was truncated or rewritten: start over.
			reader.offset = 0;
			reader.usage = emptyUsage();
			reader.lastAssistantTimestamp = 0;
			if (reader.entries) reader.entries = [];
		}

		const intact = this.applyRange(reader, file, reader.offset, size);
		if (!intact && reader.offset > 0) {
			// A malformed line in the middle: the file was rewritten.
			reader.offset = 0;
			reader.usage = emptyUsage();
			reader.lastAssistantTimestamp = 0;
			if (reader.entries) reader.entries = [];
			this.applyRange(reader, file, 0, size);
		}

		reader.size = size;
		reader.mtimeMs = mtimeMs;
		this.bumpVersion(reader);
	}

	/**
	 * Read a byte range of the session file and count it.
	 *
	 * Returns `false` when a line could not be parsed - that only happens
	 * when the file was rewritten behind our back.
	 */
	private applyRange(reader: SessionReader, file: string, start: number, end: number): boolean {
		if (end <= start) return true;
		const buffer = readBytes(file, start, end);
		const { lines, consumed } = splitLines(buffer);
		if (consumed === 0) return true;

		let intact = true;
		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed) continue;

			let parsed: unknown;
			try {
				parsed = JSON.parse(trimmed);
			} catch {
				intact = false;
				continue;
			}
			if (!isPlainObject(parsed)) continue;
			const type = typeof parsed.type === "string" ? parsed.type : "";
			if (!type) continue;

			const entry = { ...parsed, type } as ViewerEntry;
			if (reader.entries) reader.entries.push(entry);

			const usage = assistantUsage(entry);
			if (!usage) continue;
			reader.usage.input += usage.input;
			reader.usage.output += usage.output;
			reader.usage.cacheRead += usage.cacheRead;
			reader.usage.cacheWrite += usage.cacheWrite;

			const timestamp = assistantTimestamp(entry);
			if (timestamp > reader.lastAssistantTimestamp) reader.lastAssistantTimestamp = timestamp;
		}

		reader.offset = start + consumed;
		return intact;
	}

	/**
	 * Parse the whole history of one agent and keep it in memory.
	 *
	 * Only a couple of histories are kept at the same time - the history of
	 * an agent that nobody looks at is released again. The version is not
	 * bumped: the content of the file did not change, only the place where
	 * it is kept.
	 */
	private loadHistory(id: string, reader: SessionReader): void {
		reader.offset = 0;
		reader.usage = emptyUsage();
		reader.lastAssistantTimestamp = 0;
		reader.entries = [];

		const file = path.join(this.agentDir(id), SESSION_FILE);
		this.applyRange(reader, file, 0, reader.size);

		const known = this.residentHistories.indexOf(id);
		if (known >= 0) this.residentHistories.splice(known, 1);
		this.residentHistories.push(id);
		while (this.residentHistories.length > MAX_RESIDENT_HISTORIES) {
			const oldest = this.residentHistories.shift();
			if (oldest === undefined) break;
			const other = this.sessionReaders.get(oldest);
			if (other) other.entries = undefined;
		}
	}

	/** Bump the version of a reader (and of the store). */
	private bumpVersion(reader: SessionReader): void {
		this.sessionFileVersion += 1;
		reader.version = this.sessionFileVersion;
	}

	/** Drop the readers of the agents that are not used any more. */
	private trimReaders(): void {
		while (this.sessionReaders.size > MAX_CACHED_SESSION_READERS) {
			const oldest = this.sessionReaders.keys().next();
			if (oldest.done) break;
			this.sessionReaders.delete(oldest.value);
			const index = this.residentHistories.indexOf(oldest.value);
			if (index >= 0) this.residentHistories.splice(index, 1);
		}
	}

	/**
	 * Parse a session file into rendered transcript lines. Malformed and
	 * partial lines are skipped; messages that belong to a different agent
	 * are ignored.
	 */
	private renderSessionLines(raw: string, agentId: string): string[] {
		const lines = raw.split("\n");
		const entries: Record<string, unknown>[] = [];

		for (const line of lines) {
			const trimmed = line.trim();
			if (!trimmed) continue;

			let entry: unknown;
			try {
				entry = JSON.parse(trimmed);
			} catch {
				// Partial / malformed line — skip it.
				continue;
			}
			if (isPlainObject(entry)) entries.push(entry);
		}

		const rendered: string[] = [];
		for (const entry of selectActiveEntries(entries)) {
			// Pi persists pi.sendMessage() as a top-level `custom_message` entry
			// (not a `message` wrapper). Its sender lives in `details.from`; the
			// content may repeat that sender for the model in `[from agent <id>]`.
			if (entry.type === "custom_message") {
				const detailsOwner = isPlainObject(entry.details) ? asString(entry.details.ownerId) : "";
				const owner = asString(entry.ownerId) || detailsOwner;
				if (owner && owner !== agentId) continue;
				const text = renderCustomMessage(asString(entry.customType), entry.content, entry.details);
				if (text) rendered.push(boundTranscriptLine(text));
				continue;
			}
			if (entry.type !== undefined && entry.type !== "message") continue;

			const message = entry.message;
			if (!isPlainObject(message)) continue;

			// Messages that are explicitly owned by another agent never show up.
			const owner = asString(entry.ownerId) || asString(message.ownerId);
			if (owner && owner !== agentId) continue;

			const text = renderMessage(message);
			if (text) rendered.push(boundTranscriptLine(text));
		}

		return rendered;
	}

	/**
	 * Create the on-disk home of a freshly created agent: a native pi
	 * session file (so `pi --session <path>` works right away) plus a small
	 * metadata file.
	 */
	private createAgentFiles(stored: StoredAgent): void {
		const dir = this.agentDir(stored.id);
		ensurePrivateDir(dir);

		const sessionFile = path.join(dir, SESSION_FILE);
		const header = {
			type: "session",
			version: PI_SESSION_VERSION,
			id: `sub-${encodeSegment(stored.id)}`,
			timestamp: new Date().toISOString(),
			cwd: this.cwd,
			parentSession: this.sessionId,
		};
		try {
			if (!fs.existsSync(sessionFile)) {
				fs.writeFileSync(sessionFile, `${JSON.stringify(header)}\n`, {
					encoding: "utf-8",
					mode: 0o600,
					flag: "wx",
				});
			}
		} catch {
			/* best effort — the session file is created on demand by pi */
		}

		const meta = {
			id: stored.id,
			agent: stored.agent,
			sessionId: `sub-${encodeSegment(stored.id)}`,
			createdAt: stored.createdAt,
			updatedAt: stored.updatedAt,
		};
		try {
			atomicWriteFile(path.join(dir, META_FILE), `${JSON.stringify(meta, null, 2)}\n`);
		} catch {
			/* best effort */
		}
	}
}
