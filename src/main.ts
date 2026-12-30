import { Command } from "commander";
import { readCliVersion } from "./lib/version.js";
import { logger } from "./lib/logger.js";
import { installCommand } from "./commands/install.js";
import { upgradeCommand } from "./commands/upgrade.js";
import { versionCommand } from "./commands/version.js";
import { helpCommand } from "./commands/help.js";

export const program = new Command();

program
  .name("pisquad")
  .description("Install and upgrade the pi-squad development foundation")
  .version(readCliVersion(), "-V, --version", "Print version and exit");

program
  .command("install [path]")
  .description("Install pi-squad into the target directory (default: cwd)")
  .option("-y, --yes", "Skip prompts, install core only")
  .option("--with <channels>", "Comma-separated list of optional channels to install")
  .option("--without <channels>", "Comma-separated list of optional channels to skip")
  .option("--all", "Install every optional channel")
  .option("--model <model>", "Model to write into the installed agent templates")
  .option("--dry-run", "Preview changes without writing anything")
  .action(async (pathArg: string | undefined, options: Record<string, unknown>) => {
    await installCommand({
      target: pathArg,
      yes: Boolean(options.yes),
      with: typeof options.with === "string" ? options.with : undefined,
      without: typeof options.without === "string" ? options.without : undefined,
      all: Boolean(options.all),
      model: typeof options.model === "string" ? options.model : undefined,
      dryRun: Boolean(options.dryRun),
    });
  });

program
  .command("upgrade [path]")
  .description("Upgrade an existing pi-squad install to match the current assets")
  .option("--prune", "Delete files in target that are no longer in assets (backed up first)")
  .option("--dry-run", "Preview the upgrade plan without writing anything")
  .option("--no-self", "Skip the CLI self-update stage")
  .option("--with <channels>", "Comma-separated list of optional channels to enable")
  .option("--without <channels>", "Comma-separated list of optional channels to disable")
  .option("-y, --yes", "Accept defaults without prompts (skip install channel prompts and upgrade interactive prompts)")
  .option("--interactive", "Force per-file interactive prompts (requires a tty)")
  .option("--no-interactive", "Skip interactive prompts even on a tty (batch adopt + backup)")
  .action(async (pathArg: string | undefined, options: Record<string, unknown>) => {
    // Commander's `--no-self` flag toggles `options.self` to `false`; the
    // conventional `options.noSelf` key is never set, so we check the negated
    // property directly here.
    const noSelf =
      options.noSelf === true ||
      options.self === false ||
      process.env.PISQUAD_NO_SELF === "1";
    // Interactive flag parsing: `--interactive` sets options.interactive = true;
    // `--no-interactive` sets options.interactive = false. We track which
    // case the user took so the decision layer can warn when the user
    // explicitly asked for non-interactive but we silently fell back.
    const interactive =
      options.interactive === true
        ? true
        : options.interactive === false
          ? false
          : undefined;
    const interactiveSetByUser = interactive !== undefined;
    await upgradeCommand({
      target: pathArg,
      prune: Boolean(options.prune),
      dryRun: Boolean(options.dryRun),
      noSelf,
      with: typeof options.with === "string" ? options.with : undefined,
      without: typeof options.without === "string" ? options.without : undefined,
      yes: Boolean(options.yes),
      interactive,
      interactiveSetByUser,
    });
  });

program
  .command("version")
  .description("Print CLI and assets versions")
  .action(() => {
    versionCommand();
  });

program
  .command("help [command]")
  .description("Show help for pisquad or one of its subcommands")
  .action((commandName?: string) => {
    helpCommand(commandName);
  });

// No-argument invocation forwards to install.
program.action(async () => {
  const { defaultCommand } = await import("./commands/default.js");
  await defaultCommand();
});

/** Subcommands the CLI knows about (Commander's own `help` command included). */
const SUBCOMMANDS = new Set([...program.commands.map((command) => command.name()), "help"]);

/**
 * Find a stray positional argument in the default entry.
 *
 * The default entry (`pisquad` without a subcommand) installs into the
 * CURRENT directory — it has no target directory. A bare word there is a
 * mistyped command (`pisquad foo`), not a path: rejecting it keeps the
 * default entry from creating a directory the user never asked for, and
 * keeps `pisquad --model x /tmp/foo` from installing somewhere the user did
 * not name (use `pisquad install /tmp/foo --model x` for that).
 *
 * `.` is the one exception: it is the classic spelling of "the current
 * directory" and has always worked (`pisquad .` installs into the cwd, just
 * like a bare `pisquad`), so it stays accepted.
 *
 * `--model <value>` (the only flag the default entry understands) consumes
 * its value, so the value is never mistaken for a positional argument.
 */
function findStrayPositional(args: string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--model") {
      index += 1; // skip the model value
      continue;
    }
    if (arg.startsWith("--model=")) continue;
    if (arg.startsWith("-")) continue; // another flag — Commander reports it
    if (arg === ".") continue; // "the current directory" — kept for compatibility
    return arg;
  }
  return undefined;
}

/**
 * Route the default install entry.
 *
 * `--model` belongs to the installer, and Commander parses *program-level*
 * options across the whole argv. Declaring `--model` on the program would
 * therefore also swallow it for the other commands (`pisquad upgrade --model
 * x` would be silently accepted, `pisquad --model x upgrade` would install
 * into a directory called "upgrade"). So the routing happens here, before
 * Commander looks at the argv:
 *
 * - An argv that names a subcommand is passed through untouched, so both
 *   `pisquad --model x upgrade` and `pisquad upgrade --model x` fail with
 *   Commander's own `error: unknown option '--model'` — before any command
 *   runs, hence before any target is inspected.
 * - The default entry (`pisquad`, no subcommand) is routed to the `install`
 *   command — the only owner of `--model` — so `pisquad --model x` keeps
 *   working like `pisquad install --model x`.
 *
 * Everything else (help, `--version`, the other commands' flags) is left
 * exactly as it was.
 */
function routeArgv(argv: string[]): string[] {
  const args = argv.slice(2);
  const namesCommand = args.some((arg) => SUBCOMMANDS.has(arg));
  if (namesCommand) return argv;

  const carriesModel = args.some((arg) => arg === "--model" || arg.startsWith("--model="));
  if (!carriesModel) return argv;

  logger.info("default command → install");
  return [...argv.slice(0, 2), "install", ...args];
}

export async function run(argv: string[]): Promise<void> {
  const args = argv.slice(2);
  // The default entry has no target directory: a stray positional argument
  // is a mistyped command, not a path. Reject it (Commander style) instead
  // of installing into the current directory or creating a directory the
  // user never asked for.
  //
  // Only the FIRST positional decides. A subcommand name there
  // (`pisquad upgrade <path>`) is left to Commander, which is also what keeps
  // `pisquad --model x upgrade` failing with `unknown option '--model'`.
  // An argv whose first positional is not a subcommand is not a subcommand
  // invocation even when a later word happens to match one — `pisquad foo
  // upgrade` would otherwise dispatch nothing and silently fall back to the
  // default entry, installing into the cwd the user never named.
  const stray = findStrayPositional(args);
  if (stray !== undefined && !SUBCOMMANDS.has(stray)) {
    program.error(
      `error: unknown command '${stray}'\n` +
        "tip: `pisquad` installs into the current directory — " +
        "use `pisquad install <path>` to choose a target directory",
    );
  }
  await program.parseAsync(routeArgv(argv));
}
