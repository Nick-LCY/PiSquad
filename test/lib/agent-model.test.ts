import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_AGENT_MODEL,
  preserveAgentModel,
  withAgentModel,
} from "../../src/lib/agent-model.js";

/**
 * Unit tests for the shared `model:` frontmatter helpers.
 *
 * `pisquad install` uses `withAgentModel` (write the selected model into the
 * shipped templates), `pisquad upgrade` uses `preserveAgentModel` (keep the
 * model the user configured locally).
 *
 * The contract pinned here:
 *
 *   1. Only the **top-level** `model` key of the YAML frontmatter is touched;
 *      a nested `model:` or a `model:` line in the body stays as it is.
 *   2. Everything but the `model` value survives byte-for-byte: comments,
 *      key order, quoting style, line endings, the body.
 *   3. The written value is a YAML **string** for any input — it parses back
 *      (through the SDK's own `parseFrontmatter`) to exactly the text handed
 *      in, even for values that look like booleans, numbers or null, and for
 *      values carrying newlines or control characters.
 *   4. A template whose `model` is not a plain scalar (map, sequence, alias)
 *      or whose frontmatter is invalid is never rewritten.
 *   5. `preserveAgentModel` is a no-op without a usable local model.
 */

const TEMPLATE = [
  "---",
  "name: worker",
  "description: General-purpose subagent",
  "skills: project-docs",
  "model: group/SubagentModel",
  "---",
  "",
  "You are a worker agent.",
  "",
  "model: this-line-is-body-text",
  "",
].join("\n");

/** Parse a document the way the pi SDK does. */
function sdkFrontmatter(content: string): Record<string, unknown> {
  return (parseFrontmatter(content).frontmatter ?? {}) as Record<string, unknown>;
}

describe("DEFAULT_AGENT_MODEL", () => {
  it("is the model used when the user did not pick one", () => {
    assert.equal(DEFAULT_AGENT_MODEL, "group/SubagentModel");
  });
});

describe("withAgentModel", () => {
  it("replaces the model value and leaves everything else untouched", () => {
    const result = withAgentModel(TEMPLATE, "acme/custom-model");

    assert.equal(
      result,
      TEMPLATE.replace("model: group/SubagentModel", "model: acme/custom-model"),
      "only the model value may change",
    );
    assert.equal(sdkFrontmatter(result).model, "acme/custom-model");
  });

  it("keeps an inline comment on the model line", () => {
    const template = TEMPLATE.replace(
      "model: group/SubagentModel",
      "model: group/SubagentModel # keep the default",
    );
    const result = withAgentModel(template, "acme/custom-model");

    assert.match(result, /^model: acme\/custom-model # keep the default$/m);
    assert.equal(sdkFrontmatter(result).model, "acme/custom-model");
  });

  it("appends a model field when the frontmatter has none", () => {
    const template = ["---", "name: scout", "---", "", "body", ""].join("\n");
    const result = withAgentModel(template, "acme/custom-model");

    assert.equal(
      result,
      ["---", "name: scout", "model: acme/custom-model", "---", "", "body", ""].join("\n"),
    );
    assert.equal(sdkFrontmatter(result).model, "acme/custom-model");
  });

  it("never touches a model line in the body", () => {
    const result = withAgentModel(TEMPLATE, "acme/custom-model");

    assert.match(result, /^model: this-line-is-body-text$/m);
    assert.equal(result.match(/^model:/gm)?.length, 2, "body + frontmatter model lines");
  });

  it("ignores a nested model key and adds a top-level one", () => {
    const template = [
      "---",
      "name: scout",
      "config:",
      "  model: nested/model",
      "---",
      "",
      "body",
      "",
    ].join("\n");
    const result = withAgentModel(template, "acme/custom-model");

    assert.match(result, /^ {2}model: nested\/model$/m, "the nested key stays untouched");
    assert.match(result, /^model: acme\/custom-model$/m, "a top-level key is added");
    assert.equal(sdkFrontmatter(result).model, "acme/custom-model");
    assert.equal(
      (sdkFrontmatter(result).config as Record<string, unknown>).model,
      "nested/model",
      "the nested value is not modified",
    );
  });

  it("recognises a quoted frontmatter key", () => {
    const template = ["---", '"model": old/model', "---", "", "body", ""].join("\n");
    const result = withAgentModel(template, "acme/custom-model");

    assert.match(result, /^"model": acme\/custom-model$/m);
    assert.equal(sdkFrontmatter(result).model, "acme/custom-model");
  });

  it("returns documents without frontmatter unchanged", () => {
    const plain = "# just markdown\n\nno frontmatter here\n";
    assert.equal(withAgentModel(plain, "acme/custom-model"), plain);
  });

  it("returns documents with an unterminated frontmatter unchanged", () => {
    const broken = "---\nname: scout\nmodel: old/model\n";
    assert.equal(withAgentModel(broken, "acme/custom-model"), broken);
  });

  it("returns documents with invalid YAML frontmatter unchanged", () => {
    const broken = "---\nmodel: [unclosed\n---\n\nbody\n";
    assert.equal(withAgentModel(broken, "acme/custom-model"), broken);
  });

  it("keeps CRLF line endings", () => {
    const template = TEMPLATE.replace(/\n/g, "\r\n");
    const result = withAgentModel(template, "acme/custom-model");

    assert.ok(!/[^\r]\n/.test(result), "no bare LF is introduced");
    assert.match(result, /^model: acme\/custom-model\r$/m);
    assert.equal(sdkFrontmatter(result).model, "acme/custom-model");
  });

  it("writes any model as a YAML string that parses back unchanged", () => {
    const models = [
      "group/SubagentModel",
      "minimax-cn/MiniMax-M3",
      "true",
      "false",
      "null",
      "~",
      "123",
      "1.5",
      "0x10",
      "on",
      "yes",
      "provider/model:variant",
      "provider/model # hash",
      'provider/"model"',
      "provider/'model'",
      "-leading-dash",
      "with space",
      "中文/模型",
      "emoji/🚀",
      "trailing/",
      "",
      "line\nbreak",
      "carriage\rreturn",
      "tab\there",
      "nul\u0000byte",
      "bell\u0007char",
      "escape\u001b[31m",
      "del\u007fchar",
      "sep\u2028char",
    ];

    for (const model of models) {
      const result = withAgentModel(TEMPLATE, model);
      assert.equal(
        sdkFrontmatter(result).model,
        model,
        `model ${JSON.stringify(model)} must parse back to itself`,
      );
      assert.equal(typeof sdkFrontmatter(result).model, "string");
    }
  });

  it("quotes values that YAML would otherwise read as a non-string", () => {
    const result = withAgentModel(TEMPLATE, "true");

    assert.match(result, /^model: "true"$/m, "a boolean-looking model is quoted");
    assert.equal(sdkFrontmatter(result).model, "true");
  });

  it("does not append a second model key to a template with duplicate keys", () => {
    const template = [
      "---",
      "name: scout",
      "model: first/model",
      "model: second/model",
      "---",
      "",
      "body",
      "",
    ].join("\n");
    const result = withAgentModel(template, "acme/custom-model");

    assert.equal(result, template, "a duplicate key makes the frontmatter unusable");
    assert.equal(result.match(/^model:/gm)?.length, 2, "no third model key may be added");
  });

  it("never rewrites a model that is not a plain scalar", () => {
    const cases = [
      ["---", "name: scout", "model:", "  nested: value", "---", "", "body", ""].join("\n"),
      ["---", "name: scout", "model: [a, b]", "---", "", "body", ""].join("\n"),
      ["---", "name: scout", "ref: &anchor value", "model: *anchor", "---", "", "body", ""].join(
        "\n",
      ),
    ];

    for (const template of cases) {
      const result = withAgentModel(template, "acme/custom-model");
      assert.equal(result, template, "a non-scalar model must not be rewritten");
      assert.equal(
        result.match(/^model:/gm)?.length,
        1,
        "no duplicate model key may be appended",
      );
    }
  });
});

describe("preserveAgentModel", () => {
  it("keeps the local model, byte-identical to the local file", () => {
    const local = TEMPLATE.replace(
      "model: group/SubagentModel",
      "model: user/my-model",
    );

    assert.equal(preserveAgentModel(TEMPLATE, local), local);
  });

  it("keeps the local representation (quoting style and comment)", () => {
    const local = TEMPLATE.replace(
      "model: group/SubagentModel",
      'model: "user/my-model" # chosen by hand',
    );
    const result = preserveAgentModel(TEMPLATE, local);

    assert.match(result, /^model: "user\/my-model" # chosen by hand$/m);
    assert.equal(sdkFrontmatter(result).model, "user/my-model");
  });

  it("keeps the upstream template body and other fields", () => {
    const local = TEMPLATE.replace(
      "model: group/SubagentModel",
      "model: user/my-model",
    );
    const result = preserveAgentModel(TEMPLATE, local);

    assert.match(result, /^description: General-purpose subagent$/m);
    assert.match(result, /^You are a worker agent\.$/m);
    assert.match(result, /^model: this-line-is-body-text$/m);
  });

  it("appends the local model when the incoming template has none", () => {
    const template = ["---", "name: scout", "---", "", "body", ""].join("\n");
    const local = ["---", "name: scout", "model: user/my-model", "---", "", "body", ""].join("\n");
    const result = preserveAgentModel(template, local);

    assert.match(result, /^model: user\/my-model$/m);
    assert.equal(sdkFrontmatter(result).model, "user/my-model");
  });

  it("keeps the incoming template when the local file has no frontmatter", () => {
    const local = "no frontmatter at all\n";
    assert.equal(preserveAgentModel(TEMPLATE, local), TEMPLATE);
  });

  it("keeps the incoming template when the local file has no model field", () => {
    const local = ["---", "name: worker", "---", "", "body", ""].join("\n");
    assert.equal(preserveAgentModel(TEMPLATE, local), TEMPLATE);
  });

  it("keeps the incoming template when the local model is empty", () => {
    const local = TEMPLATE.replace("model: group/SubagentModel", 'model: ""');
    assert.equal(preserveAgentModel(TEMPLATE, local), TEMPLATE);
  });

  it("keeps the incoming template when the local model is not a string", () => {
    const numeric = TEMPLATE.replace("model: group/SubagentModel", "model: 123");
    assert.equal(preserveAgentModel(TEMPLATE, numeric), TEMPLATE);

    const bool = TEMPLATE.replace("model: group/SubagentModel", "model: true");
    assert.equal(preserveAgentModel(TEMPLATE, bool), TEMPLATE);
  });

  it("keeps the incoming template when the local model is not a plain scalar", () => {
    const map = TEMPLATE.replace("model: group/SubagentModel", "model:\n  nested: value");
    assert.equal(preserveAgentModel(TEMPLATE, map), TEMPLATE);

    const seq = TEMPLATE.replace("model: group/SubagentModel", "model: [a, b]");
    assert.equal(preserveAgentModel(TEMPLATE, seq), TEMPLATE);
  });

  it("ignores a nested local model", () => {
    const local = [
      "---",
      "name: worker",
      "config:",
      "  model: nested/model",
      "---",
      "",
      "body",
      "",
    ].join("\n");

    assert.equal(preserveAgentModel(TEMPLATE, local), TEMPLATE);
  });

  it("keeps the incoming template when it has no frontmatter", () => {
    const template = "no frontmatter\n";
    const local = TEMPLATE.replace("model: group/SubagentModel", "model: user/my-model");

    assert.equal(preserveAgentModel(template, local), template);
  });

  it("is a no-op when both sides carry the same model", () => {
    assert.equal(preserveAgentModel(TEMPLATE, TEMPLATE), TEMPLATE);
  });
});
