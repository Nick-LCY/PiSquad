/**
 * Process-tree helpers of the current subagent runtime.
 *
 * The runtime used to keep a *suspension registry* (one entry per
 * frozen run, with a parallel-group id and a sibling lookup). That
 * registry is gone: a frozen run is a *state* of one instance, and the
 * arbitration happens through the instance (`subagent_manage`).
 * What survived is the part that actually touches the operating
 * system: the descendant walk and the group signals.
 *
 * This file therefore covers the parts that are still real code:
 *   - `collectDescendantPids` walks the parent pointers of the process
 *     table and reaches processes that live in another process group
 *     (a `setsid` grandchild);
 *   - `freezeProcessGroup` / `thawProcessGroup` / `killProcessGroup`
 *     signal the whole tree, across the group boundary;
 *   - the edge cases of the walk (invalid pid, vanished pid, own pid).
 *
 * The idle-watchdog timing itself is covered end to end in
 * `idle-watchdog.e2e.test.ts` (the runtime that owns the timer) and
 * the bash default timeout in `bash-guard.test.ts`.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	collectDescendantPids,
	freezeProcessGroup,
	killProcessGroup,
	thawProcessGroup,
} from "../../.pi/extensions/subagent/suspensions.ts";

/** Read the stat field of one pid (empty when the pid is gone). */
function statOf(pid: number): string {
	const result = spawnSync("ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8" });
	return (result.stdout ?? "").trim();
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

/**
 * Spawn a shell that owns a grandchild in its *own* session.
 *
 * The grandchild calls `setsid`, so a group level signal (`kill -pgid`)
 * never reaches it - only the descendant walk does. Non-interactive
 * bash keeps background jobs in the shell's own process group, so
 * `setsid` does not have to fork and the recorded pid stays valid.
 */
function spawnSessionTree(): { child: ChildProcess; grandchildPid: number; pidFile: string } {
	const pidFile = join(tmpdir(), `pisquad-grandchild-${process.pid}-${Date.now()}.pid`);
	const child = spawn("bash", ["-c", `setsid sleep 30 & echo $! > ${pidFile}; sleep 30`], {
		detached: true,
		stdio: "ignore",
	});
	const deadline = Date.now() + 5000;
	let grandchildPid = 0;
	while (Date.now() < deadline) {
		try {
			const raw = readFileSync(pidFile, "utf-8").trim();
			const pid = Number(raw);
			if (Number.isInteger(pid) && pid > 0) {
				grandchildPid = pid;
				break;
			}
		} catch {
			/* the shell did not write the file yet */
		}
	}
	return { child, grandchildPid, pidFile };
}

describe("collectDescendantPids", () => {
	it("returns [] for pid <= 0", () => {
		assert.deepEqual(collectDescendantPids(0), []);
		assert.deepEqual(collectDescendantPids(-1), []);
	});

	it("returns [] for a pid that does not exist", () => {
		const result = collectDescendantPids(2_000_000);
		assert.ok(Array.isArray(result));
		assert.equal(result.length, 0);
	});

	it("does not crash for the pid of the test runner itself", () => {
		const result = collectDescendantPids(process.pid);
		assert.ok(Array.isArray(result));
	});

	if (process.platform === "win32") {
		// Win32 has no /proc and no process groups: the helpers
		// intentionally degrade. Nothing to assert here.
		return;
	}

	it("reaches the plain children and the grandchild of another session", async () => {
		const child = spawn("bash", ["-c", "sleep 5 & sleep 5 & setsid sleep 5 & wait"], { detached: true });
		try {
			await new Promise((r) => setTimeout(r, 250));
			const descendants = collectDescendantPids(child.pid!);
			assert.ok(
				descendants.length >= 3,
				`expected >=3 descendants, got ${descendants.length}: ${JSON.stringify(descendants)}`,
			);
			for (const pid of descendants) {
				assert.ok(Number.isInteger(pid) && pid > 0, `invalid descendant pid: ${pid}`);
			}
			assert.equal(new Set(descendants).size, descendants.length, "the walk must not repeat a pid");
		} finally {
			killProcessGroup(child);
		}
	});
});

describe("process group signals", () => {
	if (process.platform === "win32") return;

	it("freezes, thaws and kills a tree that crosses a process-group boundary", async () => {
		const { child, grandchildPid, pidFile } = spawnSessionTree();
		try {
			assert.ok(grandchildPid > 0, "the grandchild pid was not recorded");
			assert.ok(isAlive(grandchildPid), "the grandchild must be alive before the freeze");

			// The grandchild lives in its own session: the group walk
			// has to find it through the parent pointers.
			const descendants = collectDescendantPids(child.pid!);
			assert.ok(
				descendants.includes(grandchildPid),
				`the descendant walk must reach the grandchild: ${JSON.stringify(descendants)}`,
			);

			assert.equal(freezeProcessGroup(child), true, "the freeze must succeed");
			await new Promise((r) => setTimeout(r, 100));
			assert.match(statOf(grandchildPid), /^T/, "the grandchild must be frozen across the group boundary");

			assert.equal(thawProcessGroup(child), true, "the thaw must succeed");
			await new Promise((r) => setTimeout(r, 100));
			assert.doesNotMatch(statOf(grandchildPid), /^T/, "the grandchild must wake up again");

			killProcessGroup(child);
			await new Promise((r) => setTimeout(r, 200));
			assert.equal(isAlive(grandchildPid), false, "the grandchild must not survive the kill");
		} finally {
			try {
				killProcessGroup(child);
			} catch {
				/* the tree is already gone */
			}
			rmSync(pidFile, { force: true });
		}
	});
});
