import { isMap, isScalar, parse, parseDocument } from "yaml";

/**
 * Shared helpers for the `model:` frontmatter field of pi agent templates.
 * (`pisquad install` → `withAgentModel`, `pisquad upgrade` →
 * `preserveAgentModel`.)
 *
 * Both helpers locate the field with the same `yaml` parser the pi SDK uses
 * (`@earendil-works/pi-coding-agent`'s `parseFrontmatter`) but never
 * re-serialize the frontmatter: only the *value* token of the top-level
 * `model` key is rewritten, so comments, key order, quoting style and the
 * markdown body survive byte-for-byte.
 */
export const DEFAULT_AGENT_MODEL = "group/SubagentModel";

interface Frontmatter {
  /** Index of the first character of the YAML block. */
  start: number;
  /** Index of the closing `---` fence line. */
  end: number;
  /** Raw YAML text between the two fences. */
  yaml: string;
}

interface ModelField {
  /** Index of the `model` key. */
  keyStart: number;
  /** Index of the value token. */
  valueStart: number;
  /** Index just past the value token. */
  valueEnd: number;
  /** Index just past the last character of the `model:` line (comment included). */
  lineEnd: number;
  /** Resolved value — `null` when the field is not a string scalar. */
  value: string | null;
}

type Lookup =
  | { kind: "found"; field: ModelField }
  /** No top-level `model` key. */
  | { kind: "absent" }
  /** Invalid YAML, or a `model` that is not a plain scalar — leave it alone. */
  | { kind: "unsafe" };

/**
 * Locate the frontmatter block. Mirrors the SDK: the document starts with a
 * `---` line and the block ends at the next line starting with `---`.
 */
function findFrontmatter(content: string): Frontmatter | null {
  const bom = content.startsWith("\uFEFF") ? 1 : 0;
  if (!content.startsWith("---", bom)) return null;

  const firstBreak = content.indexOf("\n", bom);
  if (firstBreak === -1) return null;
  if (content.slice(bom, firstBreak).replace(/\r$/, "").trim() !== "---") return null;

  const start = firstBreak + 1;
  let lineStart = start;
  while (lineStart <= content.length) {
    const lineEnd = content.indexOf("\n", lineStart);
    const line = content.slice(lineStart, lineEnd === -1 ? content.length : lineEnd).replace(/\r$/, "");
    if (line.startsWith("---")) {
      return { start, end: lineStart, yaml: content.slice(start, lineStart) };
    }
    if (lineEnd === -1) return null;
    lineStart = lineEnd + 1;
  }
  return null;
}

/**
 * Find the top-level `model` key of a frontmatter block. "Top level" means a
 * key of the root mapping — a nested `model:` or a `model:` in the body is
 * not a candidate.
 */
function lookupModel(content: string, fm: Frontmatter): Lookup {
  const doc = parseDocument(fm.yaml);
  if (doc.errors.length > 0) return { kind: "unsafe" };

  const root = doc.contents;
  if (!root || !isMap(root)) return { kind: "absent" };

  const pair = root.items.find((item) => isScalar(item.key) && item.key.value === "model");
  if (!pair) return { kind: "absent" };

  const node = pair.value;
  // A map, a sequence or an alias is not a model name we could carry over
  // verbatim — rewriting it would risk producing a duplicate key.
  if (!isScalar(node) || !node.range) return { kind: "unsafe" };

  const keyRange = pair.key.range;
  return {
    kind: "found",
    field: {
      keyStart: fm.start + (keyRange ? keyRange[0] : node.range[0]),
      valueStart: fm.start + node.range[0],
      valueEnd: fm.start + node.range[1],
      lineEnd: trimLineBreaks(content, fm.start + node.range[2]),
      value: typeof node.value === "string" ? node.value : null,
    },
  };
}

/**
 * Write `model` into the frontmatter of an agent template.
 *
 * The model string is not validated — it is emitted as a YAML string that
 * parses back to exactly the given text. Templates without a usable
 * frontmatter are returned unchanged.
 */
export function withAgentModel(template: string, model: string): string {
  const fm = findFrontmatter(template);
  if (!fm) return template;

  const lookup = lookupModel(template, fm);
  if (lookup.kind === "unsafe") return template;

  const emitted = emitYamlString(model);
  if (lookup.kind === "found") {
    const { valueStart, valueEnd } = lookup.field;
    // A block scalar (`model: |`) owns the line break ending the field —
    // put it back so the following lines stay separated.
    const lineBreak = lineBreakOf(template.slice(valueStart, valueEnd));
    return (
      template.slice(0, valueStart) +
      emitted +
      lineBreak +
      template.slice(valueEnd)
    );
  }

  return insertModelField(template, fm, `model: ${emitted}`);
}

/**
 * Keep the model the user configured locally when the incoming template is
 * written over their file.
 *
 * The local field wins and is carried over verbatim (quoting style and inline
 * comment included), so a file that only differs in its model stays
 * byte-identical to the local one. Without a usable local model the incoming
 * template is returned unchanged.
 */
export function preserveAgentModel(template: string, local: string): string {
  const localFm = findFrontmatter(local);
  if (!localFm) return template;

  const localLookup = lookupModel(local, localFm);
  if (localLookup.kind !== "found") return template;
  const value = localLookup.field.value;
  if (value === null || value.trim() === "") return template;

  const localField = local.slice(localLookup.field.keyStart, localLookup.field.lineEnd);

  const templateFm = findFrontmatter(template);
  if (!templateFm) return template;

  const templateLookup = lookupModel(template, templateFm);
  if (templateLookup.kind === "unsafe") return template;
  if (templateLookup.kind === "found") {
    const { keyStart, lineEnd } = templateLookup.field;
    return template.slice(0, keyStart) + localField + template.slice(lineEnd);
  }

  return insertModelField(template, templateFm, localField);
}

/**
 * Render a model string as a YAML scalar that parses back to that string.
 * Plain style is used when it is unambiguous, double quotes otherwise.
 */
function emitYamlString(value: string): string {
  if (isPlainSafe(value)) return value;
  // JSON string escaping is a subset of YAML's double-quoted escaping.
  return JSON.stringify(value);
}

/** True when `value` can be written unquoted without changing its meaning. */
function isPlainSafe(value: string): boolean {
  if (!/^[A-Za-z0-9_][A-Za-z0-9._+/-]*$/.test(value)) return false;
  try {
    const parsed = parse(`model: ${value}`) as { model?: unknown } | null;
    return !!parsed && typeof parsed.model === "string" && parsed.model === value;
  } catch {
    return false;
  }
}

/** Append `fieldText` as the last entry of the frontmatter block. */
function insertModelField(content: string, fm: Frontmatter, fieldText: string): string {
  const lineBreak = content.includes("\r\n") ? "\r\n" : "\n";
  return content.slice(0, fm.end) + fieldText + lineBreak + content.slice(fm.end);
}

/** The line break a chunk of text ends with (`""` when it has none). */
function lineBreakOf(text: string): string {
  if (text.endsWith("\r\n")) return "\r\n";
  return text.endsWith("\n") ? "\n" : "";
}

/** Move an index back over any trailing line break characters. */
function trimLineBreaks(content: string, end: number): number {
  let index = end;
  while (index > 0 && (content[index - 1] === "\n" || content[index - 1] === "\r")) {
    index -= 1;
  }
  return index;
}
