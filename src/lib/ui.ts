import { checkbox, input as promptInput } from "@inquirer/prompts";
import { isInteractive } from "./env.js";
import { DEFAULT_AGENT_MODEL } from "./agent-model.js";

export type OptionalChannel = "codegraph" | "entire";

export interface Channels {
  core: true;
  codegraph: boolean;
  entire: boolean;
}

export interface ChannelDecisionOptions {
  all?: boolean;
  with?: string | string[];
  without?: string | string[];
  yes?: boolean;
  env?: NodeJS.ProcessEnv;
  target?: string;
}

export interface ChannelDecisionResult {
  channels: Channels;
  /**
   * True when the optional-channel checkbox was actually shown to the user.
   *
   * The install flow uses this flag to decide whether it may ask one extra
   * question (which model the agent templates should use) *after* the
   * channel selection. Non-interactive installs (`--yes` / `--with` /
   * `--without` / `--all` / `PISQUAD_WITH` / no tty) must never grow a new
   * blocking prompt, so they all report `prompted: false`.
   */
  prompted: boolean;
}

const coreOnly: Channels = { core: true, codegraph: false, entire: false };

/** Ask only about optional channels; core is deliberately always selected. */
export async function promptChannels(_target?: string): Promise<Channels> {
  const selected = await checkbox<OptionalChannel>({
    message: "Select optional pi-squad channels",
    choices: [
      { name: "codegraph", value: "codegraph" },
      { name: "entire", value: "entire" },
    ],
  });

  return {
    core: true,
    codegraph: selected.includes("codegraph"),
    entire: selected.includes("entire"),
  };
}

/**
 * Ask once which model the installed agent templates should use.
 *
 * The prompt is intentionally forgiving:
 * - pressing enter keeps the default (`DEFAULT_AGENT_MODEL`),
 * - a blank / whitespace-only answer falls back to the default too.
 *
 * The answer is NOT validated: the model string is passed through verbatim so
 * the installer never blocks a user whose provider is not installed yet.
 */
export async function promptAgentModel(defaultModel: string = DEFAULT_AGENT_MODEL): Promise<string> {
  const answer = await promptInput({
    message: "Model for the installed agent templates",
    default: defaultModel,
  });
  const trimmed = typeof answer === "string" ? answer.trim() : "";
  return trimmed.length > 0 ? trimmed : defaultModel;
}

function values(input: string | string[] | undefined): string[] {
  if (input === undefined) return [];
  const parts = Array.isArray(input) ? input : input.split(",");
  return parts.map((part) => part.trim().toLowerCase()).filter(Boolean);
}

function optionalChannels(input: string | string[] | undefined): Set<OptionalChannel> {
  const result = new Set<OptionalChannel>();
  for (const value of values(input)) {
    if (value === "codegraph" || value === "entire") result.add(value);
    else if (value !== "core") throw new Error(`Unknown channel: ${value}`);
  }
  return result;
}

function withChannels(channels: Set<OptionalChannel>): Channels {
  return {
    core: true,
    codegraph: channels.has("codegraph"),
    entire: channels.has("entire"),
  };
}

/**
 * Decide channels in the documented non-interactive precedence order.
 * Explicit flags win over environment variables; no tty always falls back to core.
 */
export async function decideChannelsDetailed(opts: ChannelDecisionOptions = {}): Promise<ChannelDecisionResult> {
  if (opts.all) return { channels: { core: true, codegraph: true, entire: true }, prompted: false };

  const explicitWith = values(opts.with);
  const explicitWithout = values(opts.without);
  if (explicitWith.length > 0 && explicitWithout.length > 0) {
    throw new Error("Cannot combine --with and --without");
  }

  if (explicitWith.length > 0) {
    return { channels: withChannels(optionalChannels(explicitWith)), prompted: false };
  }

  if (explicitWithout.length > 0) {
    const exclude = optionalChannels(explicitWithout);
    return {
      channels: {
        core: true,
        codegraph: !exclude.has("codegraph"),
        entire: !exclude.has("entire"),
      },
      prompted: false,
    };
  }

  if (opts.yes) return { channels: { ...coreOnly }, prompted: false };

  const env = opts.env ?? process.env;
  const environmentWith = values(env.PISQUAD_WITH);
  const environmentWithout = values(env.PISQUAD_WITHOUT);
  if (environmentWith.length > 0 && environmentWithout.length > 0) {
    throw new Error("Cannot combine PISQUAD_WITH and PISQUAD_WITHOUT");
  }

  if (environmentWith.length > 0) {
    return { channels: withChannels(optionalChannels(environmentWith)), prompted: false };
  }

  if (environmentWithout.length > 0) {
    const exclude = optionalChannels(environmentWithout);
    return {
      channels: {
        core: true,
        codegraph: !exclude.has("codegraph"),
        entire: !exclude.has("entire"),
      },
      prompted: false,
    };
  }

  if (isInteractive()) return { channels: await promptChannels(opts.target), prompted: true };
  return { channels: { ...coreOnly }, prompted: false };
}

/**
 * Decide channels in the documented non-interactive precedence order.
 * Explicit flags win over environment variables; no tty always falls back to core.
 */
export async function decideChannels(opts: ChannelDecisionOptions = {}): Promise<Channels> {
  const decision = await decideChannelsDetailed(opts);
  return decision.channels;
}
