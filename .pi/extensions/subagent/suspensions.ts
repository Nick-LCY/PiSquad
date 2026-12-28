/** Process-group and descendant-tree signal helpers for the local subagent runner. */
import { spawnSync, type ChildProcess } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";

/**
 * Collect every descendant pid of `rootPid` by walking parent pointers.
 * Process-group walks miss grandchildren that call setsid or otherwise
 * enter a separate group, so callers signal both the group and this tree.
 */
export function collectDescendantPids(rootPid: number): number[] {
	if (!Number.isInteger(rootPid) || rootPid <= 0) return [];
	const out: number[] = [];
	const visited = new Set<number>([rootPid]);
	let frontier = [rootPid];
	try {
		const HARD_CAP = 1_000_000;
		while (frontier.length > 0 && visited.size < HARD_CAP) {
			const parentMap = buildParentMap();
			const next: number[] = [];
			for (const parent of frontier) {
				for (const child of parentMap.get(parent) ?? []) {
					if (visited.has(child)) continue;
					visited.add(child);
					out.push(child);
					next.push(child);
				}
			}
			frontier = next;
		}
	} catch {
		// Process-table reads are best effort; return any descendants found.
	}
	return out;
}

/** Build a parent-to-children snapshot of the local process table. */
function buildParentMap(): Map<number, number[]> {
	const map = new Map<number, number[]>();
	if (process.platform === "linux") {
		try {
			for (const entry of readdirSync("/proc")) {
				if (!/^\d+$/.test(entry)) continue;
				const pid = Number(entry);
				let stat: string;
				try {
					stat = readFileSync(`/proc/${entry}/stat`, "utf8");
				} catch {
					continue;
				}
				const ppid = parseLinuxPpidFromStat(stat);
				if (ppid === null) continue;
				const children = map.get(ppid) ?? [];
				children.push(pid);
				map.set(ppid, children);
			}
		} catch {
			// Return the partial snapshot on process-table errors.
		}
		return map;
	}
	try {
		const result = spawnSync("ps", ["-eo", "pid=,ppid="], { encoding: "utf8" });
		if (result.status !== 0 || !result.stdout) return map;
		for (const line of result.stdout.split("\n")) {
			const columns = line.trim().split(/\s+/);
			if (columns.length < 2) continue;
			const pid = Number(columns[0]);
			const ppid = Number(columns[1]);
			if (!Number.isInteger(pid) || !Number.isInteger(ppid) || pid <= 0 || ppid < 0) continue;
			const children = map.get(ppid) ?? [];
			children.push(pid);
			map.set(ppid, children);
		}
	} catch {
		// Return an empty snapshot if ps is unavailable.
	}
	return map;
}

/** Parse the ppid field from a Linux /proc/<pid>/stat record. */
function parseLinuxPpidFromStat(stat: string): number | null {
	if (!stat) return null;
	const lastParen = stat.lastIndexOf(")");
	if (lastParen < 0) return null;
	const fields = stat.slice(lastParen + 1).trimStart().split(/\s+/);
	if (fields.length < 2) return null;
	const ppid = Number(fields[1]);
	return Number.isInteger(ppid) && ppid >= 0 ? ppid : null;
}

/** Signal each pid, swallowing errors for vanished or inaccessible processes. */
export function signalPids(pids: number[], signal: NodeJS.Signals): void {
	for (const pid of pids) {
		try {
			process.kill(pid, signal);
		} catch {
			// Best effort: processes may vanish or reject the signal.
		}
	}
}

/** Freeze the root process group and every descendant across group boundaries. */
export function freezeProcessGroup(proc: ChildProcess): boolean {
	if (process.platform === "win32") return false;
	const pgid = proc.pid;
	if (!pgid) return false;
	let rootOk = false;
	try {
		process.kill(-pgid, "SIGSTOP");
		rootOk = true;
	} catch {
		// Still try the descendant tree when the root group is unavailable.
	}
	const descendants = collectDescendantPids(pgid);
	signalPids(descendants.slice().reverse(), "SIGSTOP");
	return rootOk;
}

/** Resume descendants before the root group so the tree wakes coherently. */
export function thawProcessGroup(proc: ChildProcess): boolean {
	if (process.platform === "win32") return false;
	const pgid = proc.pid;
	if (!pgid) return false;
	const descendants = collectDescendantPids(pgid);
	signalPids(descendants, "SIGCONT");
	try {
		process.kill(-pgid, "SIGCONT");
		return true;
	} catch {
		return false;
	}
}

/** Kill the root process group and every descendant. */
export function killProcessGroup(proc: ChildProcess): void {
	const pid = proc.pid;
	if (!pid) return;
	if (process.platform === "win32") {
		try {
			spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true,
			});
		} catch {
			// Best effort: taskkill may be unavailable or the process may have exited.
		}
		return;
	}
	const descendants = collectDescendantPids(pid);
	signalPids(descendants.slice().reverse(), "SIGKILL");
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			// Best effort: process may already have exited.
		}
	}
}
