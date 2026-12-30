/**
 * E2E: the idle watchdog of the current subagent runtime.
 *
 * The runtime used to arbitrate a frozen run through a suspension
 * registry and the `inspect` / `resume` / `kill` parameters of one
 * dispatcher tool. The arbitration now belongs to the instance:
 * `subagent_manage` resumes, kills and deletes it.
 *
 * What this file covers
 * ----------------------
 *   - a run that goes silent is frozen by the watchdog (SIGSTOP on the
 *     whole process group) and reported to the session as a suspension
 *     snapshot that carries the configured idle timeout;
 *   - the frozen instance is listed as `suspended` and can be killed -
 *     the kill tears down the *whole* process tree, including a
 *     descendant that lives in its own process group;
 *   - a frozen instance can be resumed: the child wakes up, finishes
 *     its turn and reports its final answer to the session;
 *   - a resumed instance that stays silent is frozen *again*: every
 *     freeze of the same instance notifies exactly once, and the kill
 *     afterwards cleans the tree up.
 *
 * Ownership of the fixture processes
 * ----------------------------------
 * Every scenario runs a real child process. The file therefore keeps
 * track of what it owns and cleans up only that:
 *   - the pids come from the pid files of *our* fixture, in a private
 *     temp directory;
 *   - a pid is only signalled when its identity is confirmed: on Linux
 *     its working directory must be the temp directory of the
 *     scenario, otherwise it is left alone;
 *   - the descendants are taken down through the same parent-pointer
 *     walk the runtime uses, so a child in its own session is reached
 *     as well - but only after the same identity check;
 *   - a frozen process is thawed before it is killed, so a SIGKILL is
 *     delivered right away;
 *   - every scenario has a deadline, and the cleanup runs in a
 *     `finally`, so a timeout cannot leave a frozen group behind.
 *
 * There is no global process sweep anywhere in this file: a pattern
 * search over the process table would hit the processes of the user,
 * of other test files or of a parallel run.
 */
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { collectDescendantPids } from "../../.pi/extensions/subagent/suspensions.ts";

// The watchdog reads its timeout when the runner module is loaded, so
// the variable has to be set before the extension is imported.
const IDLE_TIMEOUT_MS = 300;
process.env.SUBAGENT_IDLE_TIMEOUT_MS = String(IDLE_TIMEOUT_MS);
const { default: subagentExtension } = await import("../../.pi/extensions/subagent/index.ts");

const fakePiPath = fileURLToPath(new URL("./_rpc/fake-pi.mjs", import.meta.url));

/** Budget of a single scenario. A stuck scenario fails fast. */
const SCENARIO_TIMEOUT_MS = 30_000;
/** Budget of a single wait inside a scenario. */
const STEP_TIMEOUT_MS = 10_000;

/** Everything one scenario owns. */
interface Owned {
	/** Working directory of the fixture processes (identity anchor). */
	cwd: string;
	/** Pid file the fixture writes for its own process. */
	childPidFile?: string;
	/** Pid file the fixture writes for its detached descendant. */
	treePidFile?: string;
	/** The fake `pi` process of the scenario. */
	childPid?: number;
	/** A descendant of the fake `pi` that lives in its own process group. */
	treePid?: number;
}

const roots: string[] = [];
const owned: Owned[] = [];
const originalPath = process.env.PATH ?? "";

afterEach(() => {
	process.env.PATH = originalPath;
	delete process.env.FAKE_PI_PID_FILE;
	delete process.env.FAKE_PI_TREE_PID_FILE;
	delete process.env.FAKE_PI_MODE;
	delete process.env.FAKE_PI_SETTLE_DELAY_MS;
	// The fail-safe: whatever the scenario left behind is taken down
	// here - only the processes whose identity this file confirmed.
	for (const scenario of owned.splice(0)) {
		cleanupScenario(scenario);
		assertScenarioIsClean(scenario);
	}
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/* -------------------------------------------------------------------------- */
/*                             Fixture and helpers                            */
/* -------------------------------------------------------------------------- */

/** A temp project with one agent template. */
function project(): string {
	const cwd = mkdtempSync(join(tmpdir(), "pisquad-watchdog-"));
	roots.push(cwd);
	mkdirSync(join(cwd, ".pi", "agents"), { recursive: true });
	writeFileSync(
		join(cwd, ".pi", "agents", "worker.md"),
		"---\nname: worker\ndescription: test worker\n---\nDo the work.\n",
		"utf-8",
	);
	return cwd;
}

/** Put the RPC fixture on the PATH as `pi`. */
function installFakePi(): void {
	const bin = mkdtempSync(join(tmpdir(), "pisquad-watchdog-bin-"));
	roots.push(bin);
	const command = join(bin, "pi");
	writeFileSync(
		command,
		`#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(fakePiPath)} "$@"\n`,
		{ mode: 0o755 },
	);
	chmodSync(command, 0o755);
	process.env.PATH = `${bin}${delimiter}${originalPath}`;
}

/** A fake `pi` that records the registered tools and the notifications. */
function fakePi() {
	const tools = new Map<string, { execute: (...args: any[]) => Promise<any> }>();
	const events = new Map<string, (...args: any[]) => unknown>();
	const messages: any[] = [];
	const pi = {
		registerTool(tool: any) {
			tools.set(tool.name, tool);
		},
		on(name: string, callback: (...args: any[]) => unknown) {
			events.set(name, callback);
		},
		sendMessage(message: any) {
			messages.push(message);
		},
	};
	return { pi: pi as unknown as ExtensionAPI, tools, events, messages };
}

function context(cwd: string, sessionId: string): ExtensionToolContext {
	return { cwd, sessionManager: { getSessionId: () => sessionId } } as unknown as ExtensionToolContext;
}

/** Register the extension as the *main* session. */
function registerAsMain(pi: ExtensionAPI): void {
	const childId = process.env.PISQUAD_CHILD_ID;
	delete process.env.PISQUAD_CHILD_ID;
	try {
		subagentExtension(pi);
	} finally {
		if (childId !== undefined) process.env.PISQUAD_CHILD_ID = childId;
	}
}

async function call(fake: ReturnType<typeof fakePi>, name: string, params: unknown, ctx: ExtensionToolContext) {
	const tool = fake.tools.get(name);
	assert.ok(tool, `tool ${name} was registered`);
	return tool.execute("test-call", params, undefined, undefined, ctx);
}

/**
 * Reject when a promise does not settle in time.
 *
 * The internal deadline is what makes the `finally` of a scenario run
 * *at* the timeout: the test timeout of the runner only marks the test
 * as failed, the scenario body would keep running in the background.
 */
async function withDeadline<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(() => reject(new Error(`${what} did not finish within ${ms}ms`)), ms);
	});
	try {
		return await Promise.race([promise, timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

/** The notifications of one kind this file received. */
function notificationsOf(fake: ReturnType<typeof fakePi>, kind: string): any[] {
	return fake.messages.filter(
		(message) => message?.details?.kind === kind && message?.customType === "subagent",
	);
}

/** Wait until at least `count` notifications of a kind arrived. */
async function waitForNotifications(
	fake: ReturnType<typeof fakePi>,
	kind: string,
	count: number,
): Promise<any[]> {
	return withDeadline(
		(async () => {
			while (notificationsOf(fake, kind).length < count) {
				await new Promise((r) => setTimeout(r, 20));
			}
			return notificationsOf(fake, kind);
		})(),
		STEP_TIMEOUT_MS,
		`waiting for ${count} ${kind} notification(s)`,
	);
}

/** True when the pid is still known to the kernel. */
function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Read a pid file that the fake child wrote. */
function readPid(file: string): number {
	const deadline = Date.now() + 5000;
	while (Date.now() < deadline) {
		try {
			const pid = Number(readFileSync(file, "utf-8").trim());
			if (Number.isInteger(pid) && pid > 0) return pid;
		} catch {
			/* the child did not write the file yet */
		}
	}
	throw new Error(`no pid in ${file}`);
}

/**
 * The pids of a scenario.
 *
 * They are read from the pid files of *our* fixture, so they are
 * known to belong to this test even when the scenario failed before
 * it could record them.
 */
function ownedPids(scenario: Owned): { childPid?: number; treePid?: number } {
	const read = (file?: string): number | undefined => {
		if (!file) return undefined;
		try {
			const pid = Number(readFileSync(file, "utf-8").trim());
			return Number.isInteger(pid) && pid > 0 ? pid : undefined;
		} catch {
			return undefined;
		}
	};
	return {
		childPid: scenario.childPid ?? read(scenario.childPidFile),
		treePid: scenario.treePid ?? read(scenario.treePidFile),
	};
}

/**
 * Identity check of a process.
 *
 * A pid is only ours when its working directory is the temp directory
 * of the scenario: the fixture runs with that directory, and no other
 * process of the user, of another test or of a parallel run can have
 * it. On a host without `/proc` the pid comes from our own pid file,
 * which is identity enough.
 */
function isOwnedBy(pid: number, cwd: string): boolean {
	if (!Number.isInteger(pid) || pid <= 1) return false;
	try {
		const actual = readlinkSync(`/proc/${pid}/cwd`);
		return resolve(actual) === resolve(cwd);
	} catch {
		return process.platform !== "linux";
	}
}

/**
 * Take down the processes of one scenario.
 *
 * Only confirmed identities are signalled. The descendants are
 * collected through the same parent-pointer walk the runtime uses, so
 * a child that moved into its own session is reached as well. A frozen
 * process is thawed first, otherwise the SIGKILL would be queued
 * behind the SIGSTOP.
 */
function cleanupScenario(scenario: Owned): void {
	const { childPid, treePid } = ownedPids(scenario);
	const pids = new Set<number>();
	if (childPid) {
		pids.add(childPid);
		for (const pid of collectDescendantPids(childPid)) pids.add(pid);
	}
	if (treePid) pids.add(treePid);

	// Deepest first: a parent must not reparent its children before
	// they have been signalled.
	for (const pid of [...pids].sort((a, b) => b - a)) {
		if (!isOwnedBy(pid, scenario.cwd)) continue;
		try {
			process.kill(pid, "SIGCONT");
		} catch {
			/* the process is gone or the signal is not allowed */
		}
		try {
			process.kill(-pid, "SIGKILL");
		} catch {
			/* no process group with that id */
		}
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			/* the process is gone */
		}
	}
}

/** Assert that no process of the scenario is left. */
function assertScenarioIsClean(scenario: Owned): void {
	const { childPid, treePid } = ownedPids(scenario);
	for (const pid of [childPid, treePid]) {
		if (!pid) continue;
		assert.equal(
			isAlive(pid),
			false,
			`the fixture process ${pid} of ${scenario.cwd} survived the scenario`,
		);
	}
}

/* -------------------------------------------------------------------------- */
/*                                  Tests                                     */
/* -------------------------------------------------------------------------- */

describe("subagent idle watchdog (e2e)", () => {
	it(
		"freezes a silent run, lists it as suspended and kills the whole process tree",
		{ timeout: SCENARIO_TIMEOUT_MS },
		async () => {
			const cwd = project();
			installFakePi();
			const pidFile = join(cwd, "child.pid");
			const treePidFile = join(cwd, "tree.pid");
			process.env.FAKE_PI_MODE = "silent";
			process.env.FAKE_PI_PID_FILE = pidFile;
			process.env.FAKE_PI_TREE_PID_FILE = treePidFile;

			const scenario: Owned = { cwd, childPidFile: pidFile, treePidFile: treePidFile };
			owned.push(scenario);

			const fake = fakePi();
			registerAsMain(fake.pi);
			const ctx = context(cwd, "watchdog-kill");

			try {
				const created = await call(
					fake,
					"subagent_create",
					{ agent: "worker", description: "silent worker", prompt: "hold" },
					ctx,
				);
				assert.equal(created.isError, undefined, `create failed: ${created.content?.[0]?.text}`);
				assert.equal(created.details.status, "running");

				const suspension = await waitForNotifications(fake, "suspended", 1);
				assert.match(suspension[0].content, /idle_suspended/);
				assert.match(
					suspension[0].content,
					new RegExp(`"idleMs": ${IDLE_TIMEOUT_MS}`),
					"the snapshot must carry the idle timeout",
				);

				const listed = await call(fake, "subagent_query", { action: "list" }, ctx);
				assert.match(listed.content[0].text, /suspended/, "the frozen instance must be listed as suspended");

				scenario.childPid = readPid(pidFile);
				scenario.treePid = readPid(treePidFile);
				assert.ok(isAlive(scenario.childPid), "the child must be alive while it is frozen");
				assert.ok(
					isAlive(scenario.treePid),
					"the descendant in its own process group must be alive before the kill - otherwise the kill assertion is vacuous",
				);

				const killed = await call(fake, "subagent_manage", { action: "kill", id: created.details.id }, ctx);
				assert.equal(killed.isError, undefined);
				assert.match(killed.content[0].text, /Killed agent/);
				assert.match(killed.content[0].text, /Status: idle/);

				await new Promise((r) => setTimeout(r, 300));
				assert.equal(isAlive(scenario.childPid), false, "the child must be gone after the kill");
				assert.equal(isAlive(scenario.treePid), false, "the whole process tree must be gone after the kill");

				const afterKill = await call(fake, "subagent_query", { action: "list" }, ctx);
				assert.match(afterKill.content[0].text, /idle/, "the killed instance must be idle again");
			} finally {
				await fake.events.get("session_shutdown")?.();
			}
		},
	);

	it(
		"resumes a frozen run and lets it report its final answer",
		{ timeout: SCENARIO_TIMEOUT_MS },
		async () => {
			const cwd = project();
			installFakePi();
			process.env.FAKE_PI_MODE = "slow_settle";
			// The answer must land after the first freeze but before the
			// watchdog fires again, so it stays below twice the timeout.
			process.env.FAKE_PI_SETTLE_DELAY_MS = String(Math.round(IDLE_TIMEOUT_MS * 1.5));

			const scenario: Owned = { cwd };
			owned.push(scenario);

			const fake = fakePi();
			registerAsMain(fake.pi);
			const ctx = context(cwd, "watchdog-resume");

			try {
				const created = await call(
					fake,
					"subagent_create",
					{ agent: "worker", description: "slow worker", prompt: "go" },
					ctx,
				);
				assert.equal(created.isError, undefined, `create failed: ${created.content?.[0]?.text}`);

				await waitForNotifications(fake, "suspended", 1);

				const resumed = await call(fake, "subagent_manage", { action: "resume", id: created.details.id }, ctx);
				assert.equal(resumed.isError, undefined);
				assert.match(resumed.content[0].text, /Resumed agent/);

				const completed = await waitForNotifications(fake, "completed", 1);
				assert.match(completed[0].content, /slow answer:go/, "the resumed child must report its final answer");

				const listed = await call(fake, "subagent_query", { action: "list" }, ctx);
				assert.match(listed.content[0].text, /idle/, "a settled instance is idle again");
			} finally {
				await fake.events.get("session_shutdown")?.();
			}
		},
	);

	it(
		"freezes the same instance again after a resume and notifies once per freeze",
		{ timeout: SCENARIO_TIMEOUT_MS },
		async () => {
			const cwd = project();
			installFakePi();
			const pidFile = join(cwd, "child.pid");
			const treePidFile = join(cwd, "tree.pid");
			// The child never answers: after the resume it stays silent
			// and the watchdog freezes it a second time.
			process.env.FAKE_PI_MODE = "silent";
			process.env.FAKE_PI_PID_FILE = pidFile;
			process.env.FAKE_PI_TREE_PID_FILE = treePidFile;

			const scenario: Owned = { cwd, childPidFile: pidFile, treePidFile: treePidFile };
			owned.push(scenario);

			const fake = fakePi();
			registerAsMain(fake.pi);
			const ctx = context(cwd, "watchdog-second-freeze");

			try {
				const created = await call(
					fake,
					"subagent_create",
					{ agent: "worker", description: "silent worker", prompt: "hold" },
					ctx,
				);
				assert.equal(created.isError, undefined, `create failed: ${created.content?.[0]?.text}`);
				const instanceId = created.details.id as string;

				// --- first freeze ---
				const first = await waitForNotifications(fake, "suspended", 1);
				assert.equal(first.length, 1, "the first freeze must notify exactly once");
				assert.equal(first[0].details.id, instanceId, "the notification must name the instance");
				// A frozen run is not re-armed: no second notification
				// may arrive while the instance stays frozen.
				await new Promise((r) => setTimeout(r, IDLE_TIMEOUT_MS / 2));
				assert.equal(
					notificationsOf(fake, "suspended").length,
					1,
					"a frozen instance must not notify again before it is resumed",
				);

				// --- resume: the child stays silent and is frozen again ---
				const resumed = await call(fake, "subagent_manage", { action: "resume", id: instanceId }, ctx);
				assert.equal(resumed.isError, undefined);
				assert.match(resumed.content[0].text, /Resumed agent/);

				const second = await waitForNotifications(fake, "suspended", 2);
				assert.equal(second.length, 2, "the second freeze must add exactly one notification");
				assert.equal(
					second[1].details.id,
					instanceId,
					"the second freeze must belong to the same instance",
				);
				assert.match(second[1].content, /idle_suspended/);
				// No third notification while the instance stays frozen.
				await new Promise((r) => setTimeout(r, IDLE_TIMEOUT_MS / 2));
				assert.equal(
					notificationsOf(fake, "suspended").length,
					2,
					"the second freeze must notify exactly once as well",
				);

				// --- the kill cleans the tree up ---
				scenario.childPid = readPid(pidFile);
				scenario.treePid = readPid(treePidFile);
				assert.ok(isAlive(scenario.childPid), "the child must be alive before the kill");
				assert.ok(
					isAlive(scenario.treePid),
					"the descendant in its own process group must be alive before the kill - otherwise the kill assertion is vacuous",
				);

				const killed = await call(fake, "subagent_manage", { action: "kill", id: instanceId }, ctx);
				assert.equal(killed.isError, undefined);
				assert.match(killed.content[0].text, /Killed agent/);

				await new Promise((r) => setTimeout(r, 300));
				assert.equal(isAlive(scenario.childPid), false, "the child must be gone after the kill");
				assert.equal(isAlive(scenario.treePid), false, "the whole process tree must be gone after the kill");
			} finally {
				await fake.events.get("session_shutdown")?.();
			}
		},
	);

	it(
		"refuses to resume an instance that is not suspended",
		{ timeout: SCENARIO_TIMEOUT_MS },
		async () => {
			const cwd = project();
			installFakePi();
			process.env.FAKE_PI_MODE = "silent";

			const scenario: Owned = { cwd };
			owned.push(scenario);

			const fake = fakePi();
			registerAsMain(fake.pi);
			const ctx = context(cwd, "watchdog-noop");

			try {
				const created = await call(fake, "subagent_create", { agent: "worker", description: "idle worker" }, ctx);
				assert.equal(created.details.status, "idle");

				const resumed = await call(fake, "subagent_manage", { action: "resume", id: created.details.id }, ctx);
				assert.equal(resumed.isError, true);
				assert.match(resumed.content[0].text, /not suspended/);
			} finally {
				await fake.events.get("session_shutdown")?.();
			}
		},
	);
});
