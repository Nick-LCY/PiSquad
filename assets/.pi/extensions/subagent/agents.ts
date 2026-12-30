/**
 * Agent template discovery and skill resolution.
 *
 * A *template* is a markdown file with YAML frontmatter that describes
 * one sub-agent role. Templates are looked up in two scopes:
 *
 *   - user scope:    `<agentDir>/agents/*.md`   (typically `~/.pi/agent/agents`)
 *   - project scope: `<cwd>/.pi/agents/*.md`    (nearest ancestor of `cwd`)
 *
 * When both scopes define the same template name the project copy wins
 * (project templates are the ones the repository actually ships).
 *
 * Frontmatter fields consumed here:
 *
 *   - `name`         — template id (required)
 *   - `description`  — one-line summary (required)
 *   - `model`        — optional model override
 *   - `skills`       — optional comma separated or YAML list skill whitelist
 *
 * `tools` / `tools_deny` are deliberately NOT parsed: the tool surface is
 * identical for every role, role differences live in the prompt body.
 *
 * Both exported functions are synchronous and side-effect free (they only
 * read from disk).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CONFIG_DIR_NAME, getAgentDir, loadSkills, parseFrontmatter } from "@earendil-works/pi-coding-agent";

/** A resolved agent template. */
export interface AgentTemplate {
	/** Template name (the frontmatter `name`). */
	name: string;
	/** Prompt body (everything after the frontmatter). */
	systemPrompt: string;
	/** Model override declared by the template, if any. */
	model?: string;
	/** Skill whitelist declared by the template. Empty means "no skills". */
	skills: string[];
}

interface TemplateFile {
	name: string;
	description: string;
	model?: string;
	skills: string[];
	systemPrompt: string;
	filePath: string;
}

/* -------------------------------------------------------------------------- */
/*                               Discovery                                    */
/* -------------------------------------------------------------------------- */

function isDirectory(p: string): boolean {
	try {
		return fs.statSync(p).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Walk up from `cwd` and return the closest `<dir>/.pi/agents` directory.
 * Returns `null` when the project has no agents directory at all.
 */
function findNearestProjectAgentsDir(cwd: string): string | null {
	let currentDir = path.resolve(cwd);
	while (true) {
		const candidate = path.join(currentDir, CONFIG_DIR_NAME, "agents");
		if (isDirectory(candidate)) return candidate;

		const parentDir = path.dirname(currentDir);
		if (parentDir === currentDir) return null;
		currentDir = parentDir;
	}
}

/**
 * Read every `*.md` template in `dir`. Files without a usable
 * `name` / `description` pair are skipped (same rule as the previous
 * discovery implementation).
 */
function loadTemplatesFromDir(dir: string): TemplateFile[] {
	const templates: TemplateFile[] = [];

	if (!fs.existsSync(dir)) return templates;

	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch {
		return templates;
	}

	for (const entry of entries) {
		if (!entry.name.endsWith(".md")) continue;
		if (!entry.isFile() && !entry.isSymbolicLink()) continue;

		const filePath = path.join(dir, entry.name);
		let content: string;
		try {
			content = fs.readFileSync(filePath, "utf-8");
		} catch {
			continue;
		}

		const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(content);
		if (typeof frontmatter.name !== "string" || !frontmatter.name || typeof frontmatter.description !== "string" || !frontmatter.description) continue;

		const skills = normalizeSkillList(frontmatter.skills);
		const model = typeof frontmatter.model === "string" ? frontmatter.model.trim() : "";

		templates.push({
			name: frontmatter.name,
			description: frontmatter.description,
			model: model || undefined,
			skills,
			systemPrompt: body.trim(),
			filePath,
		});
	}

	return templates;
}

/**
 * Collect the templates visible from `cwd`, user scope first so that the
 * project scope can override same-named entries.
 */
function normalizeSkillList(value: unknown): string[] {
	const values = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : [];
	return values
		.filter((item): item is string => typeof item === "string")
		.map((item) => item.trim())
		.filter(Boolean);
}

function discoverTemplates(cwd: string): Map<string, TemplateFile> {
	const byName = new Map<string, TemplateFile>();

	for (const template of loadTemplatesFromDir(path.join(getAgentDir(), "agents"))) {
		byName.set(template.name, template);
	}

	const projectAgentsDir = findNearestProjectAgentsDir(cwd);
	if (projectAgentsDir) {
		for (const template of loadTemplatesFromDir(projectAgentsDir)) {
			byName.set(template.name, template);
		}
	}

	return byName;
}

/* -------------------------------------------------------------------------- */
/*                              Public surface                                */
/* -------------------------------------------------------------------------- */

/**
 * Resolve an agent template by name.
 *
 * @param cwd   Directory the sub-agent will run in. Project templates are
 *              looked up in the nearest `<cwd>/.pi/agents` directory.
 * @param name  Template name (the frontmatter `name`).
 *
 * @throws when no template with that name exists.
 */
export function resolveTemplate(cwd: string, name: string): AgentTemplate {
	const templates = discoverTemplates(cwd);
	const found = templates.get(name);
	if (!found) {
		const available = Array.from(templates.keys()).sort().join(", ") || "none";
		throw new Error(`Unknown agent template: "${name}". Available templates: ${available}.`);
	}

	return {
		name: found.name,
		systemPrompt: found.systemPrompt,
		model: found.model,
		skills: [...found.skills],
	};
}

/**
 * Resolve a skill whitelist to concrete skill file paths.
 *
 * Entries are either
 *   - a skill name (resolved against the user + project skill dirs), or
 *   - a path (relative paths are resolved against `cwd`, `~` is expanded),
 *     recognised by containing a path separator or starting with `.` / `~`.
 *
 * The returned list keeps the input order and drops duplicates that point
 * at the same file.
 *
 * An empty whitelist resolves to an empty list ("no skills at all").
 * An unknown skill name or a non-existent path throws immediately — the
 * caller is expected to surface the error to the user instead of silently
 * running with fewer skills than requested.
 */
export function resolveSkillPaths(cwd: string, skills: string[]): string[] {
	if (!Array.isArray(skills) || skills.length === 0) return [];

	const resolvedCwd = path.resolve(cwd);
	const result = loadSkills({
		cwd: resolvedCwd,
		agentDir: getAgentDir(),
		skillPaths: [],
		includeDefaults: true,
	});

	const byName = new Map<string, string>();
	for (const skill of result.skills) {
		if (!byName.has(skill.name)) byName.set(skill.name, skill.filePath);
	}
	const available = Array.from(byName.keys()).sort();

	const paths: string[] = [];
	const seen = new Set<string>();

	for (const raw of skills) {
		const entry = typeof raw === "string" ? raw.trim() : "";
		if (!entry) continue;

		const looksLikePath =
			entry.includes(path.sep) || entry.includes("/") || entry.startsWith(".") || entry.startsWith("~");

		let resolved: string | undefined;
		if (looksLikePath) {
			const expanded = entry.startsWith("~") ? path.join(os.homedir(), entry.slice(1)) : entry;
			const abs = path.isAbsolute(expanded) ? expanded : path.resolve(resolvedCwd, expanded);
			if (!fs.existsSync(abs)) {
				throw new Error(`Skill path does not exist: "${entry}" (resolved to "${abs}").`);
			}

			let skillFile = abs;
			try {
				if (fs.statSync(abs).isDirectory()) skillFile = path.join(abs, "SKILL.md");
			} catch {
				throw new Error(`Skill path is not a valid SKILL.md file or skill directory: "${entry}".`);
			}
			if (path.basename(skillFile) !== "SKILL.md" || !fs.existsSync(skillFile)) {
				throw new Error(`Skill path is not a valid SKILL.md file or skill directory: "${entry}".`);
			}
			const loaded = loadSkills({
				cwd: resolvedCwd,
				agentDir: getAgentDir(),
				skillPaths: [skillFile],
				includeDefaults: false,
			});
			resolved = loaded.skills.find((skill) => path.resolve(skill.filePath) === path.resolve(skillFile))?.filePath;
			if (!resolved) {
				throw new Error(`Skill path is not a valid SKILL.md file or skill directory: "${entry}".`);
			}
		} else {
			resolved = byName.get(entry);
			if (!resolved) {
				throw new Error(
					`Unknown skill: "${entry}". Available skills: ${available.length > 0 ? available.join(", ") : "none"}.`,
				);
			}
		}

		if (!seen.has(resolved)) {
			seen.add(resolved);
			paths.push(resolved);
		}
	}

	return paths;
}
