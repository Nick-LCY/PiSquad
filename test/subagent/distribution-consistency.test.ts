/**
 * Distribution consistency between the development tree and the
 * shipped tree.
 *
 * The package ships the runtime in `assets/.pi/`, the repository
 * develops it in `.pi/`. When the two drift, the released package
 * behaves differently from the repository it was developed in - and
 * nobody notices until an installed project misbehaves.
 *
 * What this file covers
 * ----------------------
 *   - the subagent runtime exists on both sides with the same files
 *     and the same content (the shipped runtime *is* the runtime);
 *   - neither tree carries a leftover of the retired dispatcher
 *     (single / parallel / chain runs, the suspension registry, the
 *     post-mortem transcript renderer);
 *   - the agent templates exist on both sides, carry no legacy
 *     `tools` / `tools_deny` field (the runtime owns the tool surface)
 *     and describe the same role: the shared roles are shipped
 *     verbatim, the archivist differs only in the repository specific
 *     boundary of the development tree;
 *   - the workflow skill - the guidance the *main* agent reads - is
 *     the same on both sides.
 *
 * The one difference that is allowed: the development tree may carry
 * extra lines that only make sense inside the repository (the
 * `assets/` boundary of the archivist). The shipped tree must not
 * mention them.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
const devTree = join(repoRoot, ".pi");
const shippedTree = join(repoRoot, "assets", ".pi");

/** Every file of a directory (relative paths, sorted). */
function filesOf(dir: string): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => entry.name)
			.sort();
	} catch {
		return [];
	}
}

/** The frontmatter of a markdown file (without the fences). */
function frontmatterOf(file: string): string {
	const content = readFileSync(file, "utf-8");
	const match = content.match(/^---\n([\s\S]*?)\n---/);
	return match ? match[1]!.trim() : "";
}

/**
 * Split a template into frontmatter, opening paragraph and the rest.
 *
 * The opening paragraph states the role in one sentence. It is the
 * only part that may differ between the development tree and the
 * shipped tree (the archivist carries a repository specific
 * exception there); everything behind it - the sections with their
 * instructions - has to be the same on both sides.
 */
function splitTemplate(file: string): { frontmatter: string; opening: string; rest: string } {
	const content = readFileSync(file, "utf-8");
	const match = content.match(/^---\n([\s\S]*?)\n---\n\n?([\s\S]*)$/);
	if (!match) throw new Error(`${file} has no frontmatter`);
	const body = match[2]!;
	const heading = body.search(/^##\s/m);
	return {
		frontmatter: match[1]!.trim(),
		opening: (heading >= 0 ? body.slice(0, heading) : body).trim(),
		rest: heading >= 0 ? body.slice(heading) : "",
	};
}

/** The keys of a frontmatter block. */
function frontmatterKeys(file: string): string[] {
	return frontmatterOf(file)
		.split("\n")
		.map((line) => line.match(/^([A-Za-z0-9_-]+):/)?.[1])
		.filter((key): key is string => Boolean(key));
}

/** The templates of a tree. */
function templatesOf(tree: string): string[] {
	return filesOf(join(tree, "agents")).filter((name) => name.endsWith(".md"));
}

describe("distribution consistency · subagent runtime", () => {
	it("ships the same files as the development tree", () => {
		const dev = filesOf(join(devTree, "extensions", "subagent"));
		const shipped = filesOf(join(shippedTree, "extensions", "subagent"));

		assert.ok(dev.length > 0, "the development tree must contain the subagent runtime");
		assert.deepEqual(
			shipped,
			dev,
			"the shipped runtime must contain exactly the files of the development runtime",
		);
	});

	it("ships the same content as the development tree", () => {
		for (const name of filesOf(join(devTree, "extensions", "subagent"))) {
			const dev = readFileSync(join(devTree, "extensions", "subagent", name), "utf-8");
			const shipped = readFileSync(join(shippedTree, "extensions", "subagent", name), "utf-8");
			assert.equal(
				shipped,
				dev,
				`${name} drifted between .pi/extensions/subagent and assets/.pi/extensions/subagent`,
			);
		}
	});

	it("carries no leftover of the retired dispatcher", () => {
		const retired = [
			"runParallel",
			"runChain",
			"makeDetails",
			"parseSubagentEntries",
			"pickSubagentEntry",
			"renderTranscript",
			"handleTranscript",
			"getAllSuspensions",
			"newSuspensionId",
			"newParallelGroupId",
		];
		for (const tree of [devTree, shippedTree]) {
			for (const name of filesOf(join(tree, "extensions", "subagent"))) {
				const content = readFileSync(join(tree, "extensions", "subagent", name), "utf-8");
				for (const symbol of retired) {
					assert.doesNotMatch(
						content,
						new RegExp(`\\b${symbol}\\b`),
						`${join(tree, "extensions", "subagent", name)} still mentions the retired ${symbol}`,
					);
				}
			}
		}
	});
});

describe("distribution consistency · agent templates", () => {
	it("ships the same templates as the development tree", () => {
		const dev = templatesOf(devTree);
		const shipped = templatesOf(shippedTree);

		assert.ok(dev.length > 0, "the development tree must contain agent templates");
		assert.deepEqual(shipped, dev, "the shipped templates must match the development templates");
	});

	it("carries no legacy tool field on either side", () => {
		// The tool surface is identical for every role: the runtime
		// decides it, the template does not. A `tools` / `tools_deny`
		// key would silently shrink the tool set of a role.
		for (const tree of [devTree, shippedTree]) {
			for (const name of templatesOf(tree)) {
				const keys = frontmatterKeys(join(tree, "agents", name));
				for (const key of keys) {
					assert.doesNotMatch(
						key,
						/^tools/i,
						`${join(tree, "agents", name)} still declares the legacy field "${key}"`,
					);
				}
			}
		}
	});

	it("keeps the frontmatter of every template", () => {
		for (const name of templatesOf(devTree)) {
			const devFile = join(devTree, "agents", name);
			const shippedFile = join(shippedTree, "agents", name);

			assert.equal(
				frontmatterOf(shippedFile),
				frontmatterOf(devFile),
				`${name} has a different frontmatter in the shipped tree`,
			);
		}
	});

	it("keeps the shared roles identical on both sides", () => {
		// Every role but the archivist is shipped verbatim: a reworded
		// role on one side only would change the behaviour of an
		// installed project.
		const shared = templatesOf(devTree).filter((name) => name !== "archivist.md");
		assert.ok(shared.length > 0, "the development tree must contain the shared roles");
		for (const name of shared) {
			assert.equal(
				readFileSync(join(shippedTree, "agents", name), "utf-8"),
				readFileSync(join(devTree, "agents", name), "utf-8"),
				`${name} drifted between the development tree and the shipped tree`,
			);
		}
	});

	it("keeps the archivist identical apart from the repository boundary", () => {
		const dev = splitTemplate(join(devTree, "agents", "archivist.md"));
		const shipped = splitTemplate(join(shippedTree, "agents", "archivist.md"));

		// The instructions behind the opening paragraph are the same.
		assert.equal(shipped.rest, dev.rest, "the archivist instructions must be shipped unchanged");

		// The role itself stays a documentation role on both sides.
		for (const [side, opening] of [["development", dev.opening], ["shipped", shipped.opening]] as const) {
			assert.match(opening, /`docs\/`/, `the ${side} archivist must work on the documentation`);
			assert.match(opening, /Never change application code/, `the ${side} archivist must not touch the code`);
		}

		// The repository specific exception stays on the development
		// side only: the shipped package has no template tree of its
		// own, so it must not talk about one.
		assert.match(dev.opening, /`assets\/`/, "the development archivist must know the template tree boundary");
		assert.doesNotMatch(
			shipped.opening,
			/`assets\/`/,
			"the shipped archivist must not mention the development-only template tree",
		);
	});
});

describe("distribution consistency · workflow guidance", () => {
	it("ships the same workflow skill as the development tree", () => {
		const dev = filesOf(join(devTree, "skills", "workflow")).filter((name) => name.endsWith(".md"));
		const shipped = filesOf(join(shippedTree, "skills", "workflow")).filter((name) => name.endsWith(".md"));

		assert.ok(dev.length > 0, "the development tree must contain the workflow skill");
		assert.deepEqual(shipped, dev, "the shipped workflow skill must match the development one");
		for (const name of dev) {
			assert.equal(
				readFileSync(join(shippedTree, "skills", "workflow", name), "utf-8"),
				readFileSync(join(devTree, "skills", "workflow", name), "utf-8"),
				`${name} drifted between .pi/skills/workflow and assets/.pi/skills/workflow`,
			);
		}
	});
});
