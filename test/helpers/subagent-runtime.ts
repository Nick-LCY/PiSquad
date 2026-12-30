/**
 * Shared helpers for the L4 release tests of the `subagent` core extension.
 * ---------------------------------------------------------------------
 *
 * The L4 manifest tests (install + upgrade) must prove two things about the
 * *shipped* package, not about the repository tree:
 *
 *   1. The bytes of the new package land on disk unchanged (the release
 *      payload is complete and not truncated by the copy step).
 *   2. The installed entry really loads and registers the interface the
 *      release promises — four orchestration tools plus the `/subagents`
 *      command on the parent side, two peer tools on the child side.
 *
 * Both are checked against the *installed* / *upgraded* copy, so the tests
 * exercise the release artefact instead of the sources it was built from.
 *
 * Why a helper module (and not a `.test.ts` file):
 *   - the test runner only picks up `test/**\/*.test.ts`, so a plain module
 *     in `test/helpers/` is shared by the install and the upgrade suite
 *     without being executed as a test of its own;
 *   - it keeps the "how do I load a shipped pi extension?" knowledge in one
 *     place, so the two L4 suites cannot drift apart.
 */

import {
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * Environment variable that marks a process as a subagent child.
 *
 * The extension switches between the parent interface and the peer
 * interface by *identity* (the child carries this variable), not by
 * filtering tool names. The L4 tests therefore have to control it
 * explicitly — the test process may well run inside a subagent itself.
 */
export const CHILD_ID_ENV = "PISQUAD_CHILD_ID";

/** A tool as the extension registers it against the pi host. */
export interface RegisteredTool {
	name: string;
	label?: string;
	description?: string;
	parameters?: Record<string, unknown>;
}

/** A command as the extension registers it against the pi host. */
export interface RegisteredCommand {
	name: string;
	description?: string;
}

/** What a loaded extension registered against the fake pi host. */
export interface LoadedExtension {
	tools: RegisteredTool[];
	commands: RegisteredCommand[];
}

/**
 * The package root — the directory that holds `package.json`, `assets/`
 * and `dist/`.
 *
 * It is derived from this module's own location (not from `process.cwd()`),
 * so a test can be started from any working directory — including a
 * throw-away temp directory — and still find the package it belongs to.
 */
export function packageRoot(): string {
	const derived = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
	return derived;
}

/**
 * Make an installed target importable by the test process.
 *
 * A real install lands the extension inside a *user project*; the pi host
 * of that project provides the packages the extension imports
 * (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, `typebox`)
 * and the project itself is an ES module package. The test target is a bare
 * temp directory, so the harness has to provide the same two things:
 *
 *   - a `package.json` with `"type": "module"`, so the loader treats the
 *     installed `.ts` files as ES modules (otherwise the bare imports are
 *     resolved through the CommonJS condition and the pi packages — which
 *     only export an `import` condition — cannot be loaded at all);
 *   - a `node_modules` symlink to the package's own `node_modules`, so the
 *     bare imports resolve.
 *
 * Neither file belongs to the shipped payload: they are created *after*
 * the install / upgrade ran and live outside every include subtree, so they
 * cannot influence the diff or the copy stage.
 */
export function makeImportable(target: string): void {
	const manifestPath = join(target, "package.json");
	if (!existsSync(manifestPath)) {
		writeFileSync(
			manifestPath,
			`${JSON.stringify({ type: "module" }, null, 2)}\n`,
			"utf-8",
		);
	}

	const modulesPath = join(target, "node_modules");
	if (!pathExists(modulesPath)) {
		symlinkSync(
			join(packageRoot(), "node_modules"),
			modulesPath,
			process.platform === "win32" ? "junction" : "dir",
		);
	}
}

/** `existsSync` that also sees a dangling symlink. */
function pathExists(path: string): boolean {
	try {
		lstatSync(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * Load a shipped `subagent` extension entry and let it register itself
 * against a fake pi host.
 *
 * The host stub only implements the four members the extension actually
 * uses (`registerTool`, `registerCommand`, `on`, `sendMessage`); no tool is
 * ever executed, so nothing is spawned and no session is touched.
 *
 * `options.child` decides which side of the interface is loaded: a child
 * process (one carrying `PISQUAD_CHILD_ID`) registers the peer tools only.
 * The variable is restored afterwards, so the calling test process keeps
 * its own identity.
 */
export async function loadSubagentExtension(
	entryPath: string,
	options: { child?: boolean } = {},
): Promise<LoadedExtension> {
	const tools: RegisteredTool[] = [];
	const commands: RegisteredCommand[] = [];

	const pi = {
		registerTool: (tool: RegisteredTool): void => {
			tools.push(tool);
		},
		registerCommand: (name: string, spec?: { description?: string }): void => {
			commands.push({ name, description: spec?.description });
		},
		on: (): void => {},
		sendMessage: (): void => {},
	};

	const previous = process.env[CHILD_ID_ENV];
	if (options.child === true) process.env[CHILD_ID_ENV] = "l4-test-child";
	else delete process.env[CHILD_ID_ENV];

	try {
		const loaded = (await import(pathToFileURL(entryPath).href)) as {
			default?: (pi: unknown) => void;
		};
		if (typeof loaded.default !== "function") {
			throw new Error(`${entryPath} does not export a default extension entry function`);
		}
		loaded.default(pi);
	} finally {
		if (previous === undefined) delete process.env[CHILD_ID_ENV];
		else process.env[CHILD_ID_ENV] = previous;
	}

	return { tools, commands };
}

/**
 * The string constants a tool parameter accepts.
 *
 * The pi schemas express a closed set of string values either as `enum` or
 * as an `anyOf` of single-value schemas; both shapes are reduced to a
 * plain list of strings here so the tests can assert on the *values* and
 * not on the schema layout.
 */
export function allowedStringValues(schema: unknown): string[] {
	if (!schema || typeof schema !== "object") return [];
	const record = schema as Record<string, unknown>;
	const values: string[] = [];
	if (Array.isArray(record.enum)) {
		for (const value of record.enum) if (typeof value === "string") values.push(value);
	}
	if (Array.isArray(record.anyOf)) {
		for (const branch of record.anyOf) {
			if (branch && typeof branch === "object") {
				const constant = (branch as Record<string, unknown>).const;
				if (typeof constant === "string") values.push(constant);
			}
		}
	}
	return values.sort();
}

/** The property schema of a tool parameter. */
export function propertySchema(
	tool: RegisteredTool,
	property: string,
): Record<string, unknown> | undefined {
	const properties = tool.parameters?.properties;
	if (!properties || typeof properties !== "object") return undefined;
	const schema = (properties as Record<string, unknown>)[property];
	if (!schema || typeof schema !== "object") return undefined;
	return schema as Record<string, unknown>;
}

/** The required property names of a tool parameter. */
export function requiredProperties(tool: RegisteredTool): string[] {
	const required = tool.parameters?.required;
	if (!Array.isArray(required)) return [];
	return required.filter((value): value is string => typeof value === "string").sort();
}

/**
 * List every regular file below `dir`, as POSIX-style relative paths.
 *
 * Symlinks are skipped (the copy stage skips them too), so the listing
 * matches what the installer / upgrader actually writes.
 */
export function listFiles(dir: string): string[] {
	const found: string[] = [];
	const walk = (current: string, prefix: string): void => {
		let entries;
		try {
			entries = readdirSync(current, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) walk(join(current, entry.name), rel);
			else if (entry.isFile()) found.push(rel);
		}
	};
	walk(dir, "");
	return found.sort();
}

/** The difference between two directory trees, file by file. */
export interface TreeDiff {
	/** Files the package ships but the target does not have. */
	missing: string[];
	/** Files the target has but the package does not ship. */
	extra: string[];
	/** Files both sides have, but with different bytes. */
	changed: string[];
}

/**
 * Compare the shipped tree with the installed tree, byte by byte.
 *
 * `missing` / `extra` describe the file *sets*, `changed` the contents of
 * the files both sides have. An empty result means the installed tree is
 * the shipped tree.
 */
export function diffTrees(sourceDir: string, destDir: string): TreeDiff {
	const source = listFiles(sourceDir);
	const dest = listFiles(destDir);
	const destSet = new Set(dest);
	const sourceSet = new Set(source);
	const changed: string[] = [];
	for (const rel of source) {
		if (!destSet.has(rel)) continue;
		const a = readFileSync(join(sourceDir, rel));
		const b = readFileSync(join(destDir, rel));
		if (!a.equals(b)) changed.push(rel);
	}
	return {
		missing: source.filter((rel) => !destSet.has(rel)),
		extra: dest.filter((rel) => !sourceSet.has(rel)),
		changed,
	};
}
