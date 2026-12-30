# pi-squad

> A drop-in pi base for multi-agent, doc-driven development.

[中文 README](./README.zh.md)

## Introduction

**pi-squad** is a reusable development base / template, built on the [pi](https://pi.dev/) coding agent. It turns the main process into a **pure orchestrator**, delegating all actual code reading, code writing, and document maintenance work to a team of specialized agents (scout / planner / worker / reviewer / archivist), along with code-graph querying, session rewind, and document link validation capabilities.

It solves this: when working on somewhat larger projects with a coding agent like pi, a single-process context quickly fills with irrelevant noise, documents are scattered everywhere and disconnected from each other, and complex changes lack traceable checkpoints. pi-squad packages the three things — "division of labor + documentation + traceability" — into out-of-the-box conventions.

Two ways to use it: install via the `pisquad` CLI (recommended; see [Quick Start](#quick-start)); or manually copy the `assets/.pi/` and `assets/docs/` directories into an existing project to immediately gain orchestration and document-constraint capabilities.

For whom:

- People who want to build multi-agent workflows with pi, but don't want to design from scratch
- People who want a "copy-and-use" project skeleton (with a built-in document library, task board, and ADR template)

## Features

- **Multi-agent collaboration**: Orchestrator + 5 specialized agents (scout / planner / worker / reviewer / archivist), each in its own isolated context; all roles get the same tool set and are constrained by their prompt rather than by host-enforced permissions
- **Document-driven development**: Full lifecycle of PRD → break down tasks → board (`docs/current-state.md`)
- **Code graph queries**: The `codegraph` extension registers 8 symbol / call / impact analysis tools to accelerate recon and planning
- **Session traceability**: The `entire` extension bridges pi session events to the Entire CLI, which handles checkpoint / rewind
- **Document link hard constraints**: `wikilink-lint` automatically blocks broken or out-of-bounds wikilinks in `docs/`
- **Ready-to-use document library**: `docs/` provides a structured, progressively-disclosed template skeleton
- **Subagent session panel**: the Pi slash command `/subagents` lists the subagent instances of the current session — status, turns, cumulative tokens and context usage — and opens a read-only transcript detail view (see the "Subagent panel" section below)

## Prerequisites

| Type | Name | Install |
|---|---|---|
| Required | pi coding agent | `npm i -g @earendil-works/pi-coding-agent` |
| Optional | Entire CLI | See [Entire website](https://entire.io) (for session checkpoint / rewind) |
| Optional | CodeGraph CLI | See corresponding install instructions (first-time use requires running `codegraph init` in the project root to build the index) |

## Quick Start

The recommended path uses the npm-distributed CLI:

```bash
npm i -g @nicklin/pisquad
pisquad install .            # install into the current directory
```

The interactive flow then walks you through picking the optional channels (codegraph / entire), then asks once which model the installed agent templates should use. Press Enter to keep the packaged default (`group/SubagentModel`), or type any model string — the installer does not validate the format and does not check whether the model is available. The value is applied to all built-in agent templates. The model you pick must be one your own Pi setup can use — make sure the matching provider is configured there. For CI / pipelines, skip the prompts with `--yes` (core only) or pin a selection explicitly:

```bash
pisquad install /path/to/project --yes
pisquad install /path/to/project --with codegraph,entire
pisquad install /path/to/project --all
pisquad install /path/to/project --model my-provider/my-model
```

The model question belongs to that interactive step: when the install runs without it (no tty, `--yes`, or explicit channel flags), the packaged default is used unless `--model` says otherwise.

After install, `pi` inside the repository directory picks up agents / skills / extensions automatically. For code graph capabilities, run `codegraph init` in the project root once. Describe what you want to do in natural language, and the main process will orchestrate and delegate to the appropriate agent.

**Trust the project.** Pi ignores project-local `.pi/` resources — extensions, skills, prompts, settings — until the project is trusted. The first time you open `pi` in the root of a project you have reviewed, pick the first option, `Trust`; it saves the decision for that project only. You can also run `/trust`, save the decision and restart Pi. `Trust (this session only)` and the command-line `--approve` cover the parent process only: the child Pi processes are not interactive, so they may come up without the project extensions and without the peer tools (`agent_list` / `agent_send`). Trust the project you reviewed — not its parent folder — and leave the global trust setting alone. This was exercised on a real Pi 1.5.0 session.

## Commands

| Command | Description |
|---|---|
| `pisquad` | Alias for `pisquad install`. |
| `pisquad install [path]` | Install pi-squad into `path` (defaults to cwd). |
| `pisquad upgrade [path]` | Update an existing installation in place. |
| `pisquad version` | Print CLI and assets versions (`pisquad <cliVersion> (assets <version>)`). |
| `pisquad help [command]` | Show top-level or per-command help. |

### `pisquad install` flags

| Flag | Effect |
|---|---|
| `-y, --yes` | Non-interactive; install core only. |
| `--with a,b` | Comma-separated list of optional channels to install (core always installed). |
| `--without a,b` | Comma-separated list of optional channels to skip. |
| `--all` | Install every optional channel. |
| `--dry-run` | Preview the changes without writing anything. |
| `--model <model>` | Model applied to every built-in agent template (default: the packaged `group/SubagentModel`). No format or availability check. |

Environment variables `PISQUAD_WITH` and `PISQUAD_WITHOUT` provide the same knobs without flags. When stdin is not a tty and no flag is given, install automatically falls back to core only (exit 0) instead of hanging on a prompt.

## Upgrade safety

`pisquad upgrade` protects consumer changes before replacing files. When a file differs from the installed assets, the old content is archived under `.pi/.pisquad/backups/` as a timestamped `*-before-upgrade.tar.gz` file. The archive contains paths relative to the target project, including `docs/` files.

`.pi/.pisquad/state.json` is the installation state record: it tracks the installed assets and CLI versions, enabled channels, and install/upgrade timestamps. It is managed by pisquad and should not be edited by hand. See the [install-state](docs/conventions/install-state.md) convention for the schema and backup rules.

If you need to recover an accidentally changed or overwritten document, restore the old file manually from the backup archive, for example:

```bash
tar xzf .pi/.pisquad/backups/<timestamp>-before-upgrade.tar.gz -C /path/to/project
```

The archive is deliberately a manual recovery mechanism; pisquad does not provide a `restore` subcommand yet.

### Agent models

`pisquad upgrade` never asks for a model and takes no model flag. Every agent keeps the model recorded in its own template (`.pi/agents/*.md`): comparing the installed files with the packaged ones, showing diffs, adopting the new template and the non-interactive batch upgrade all preserve the local model. Agents newly added by a package release start from the packaged default.

**Core iron rule** (from the `workflow` skill): **The main process is an orchestrator, not an executor**. It only reads `docs/` to acquire context, and only handles orchestration and reporting; all code reading, code writing, and document writing work is delegated to specialized agents through the `subagent` extension tools, completed in **isolated contexts**.

Typical flow chain (not every run walks the full chain; trim as needed):

```
Requirement → scout recon → planner plans → worker executes → reviewer reviews → archivist archives
```

Collaboration:

| Capability | Phase | Role |
|---|---|---|
| codegraph | recon / planning | Provides symbol, call, and impact analysis |
| entire | throughout | Records session events, supports checkpoint / rewind |
| docs | throughout | Accumulates context and conclusions |
| wikilink-lint | archiving / editing docs | Ensures wikilinks don't go out of bounds or dangle |

> Note: The `entire` extension itself only handles event bridging, it does not implement rewind; checkpoint / rewind is provided by the external Entire CLI.

### Upgrading from 0.3.x to 0.4.0

`0.4.0` replaces the single `subagent` tool with four tools: `subagent_create` (create an instance), `subagent_prompt` (deliver a message), `subagent_query` (list instances / read a transcript) and `subagent_manage` (resume / kill / delete / update). Children get `agent_list` / `agent_send`.

What to check around the upgrade:

- **Call sites**: old `subagent` calls are no longer supported. Update the `workflow` skill and any prompt that still calls `subagent`.
- **Templates**: `pisquad upgrade` can keep your local copy per file, so an old `workflow` skill can survive with its outdated tool calls — adopt the new skill and agent templates.
- **Permissions**: `0.4.0` gives every role the same tool set; the scope of each role is written in its prompt, not enforced by the host. Templates no longer carry `tools` / `tools_deny`, and keeping an old template does not make those fields effective again.
- **Usage and cost**: the old structured `usage` result (per-component tokens plus `cost.total`) and the per-result `[subagent usage]` lines are gone. The tools report status, turns and context usage; token totals are visible in the `/subagents` panel.
- **Models**: the `model:` already recorded in each of your agent templates is preserved — the upgrade never asks for a model (see [Agent models](#agent-models) above).
- **Reload**: let the runs you care about finish, then `/reload` the session — see the reload note under [Subagent panel](#subagent-panel-subagents).

## Components

### Agents

| Agent | Responsibility | Scope of work |
|---|---|---|
| scout | Code recon, returns compressed structured context | Read-only investigation — locates and reads code, does not change the workspace |
| planner | Read-only planning, produces executable implementation plans | Produces a plan another agent can execute; does not edit files or run workspace-changing commands |
| worker | All-around executor, isolated context, actually modifies code | Implements and verifies the assigned task within the limits given; for a question it answers without editing |
| reviewer | Code review (quality / security / maintainability) | Read-only — reports defects backed by evidence; does not edit files, run builds or install packages |
| archivist | Document admin, transitions task status, accumulates ADR / conventions | Edits only files under `docs/`; never changes application code |

All roles get the same tool set. The scope above is written into each role's prompt, so it guides the agent's behaviour instead of being enforced by the host.

### Skills

| Skill | Role |
|---|---|
| project-docs | Document library entry and the "structure as navigation / progressive disclosure" conventions |
| workflow | Division-of-labor iron rule: main process only reads docs, everything else is delegated |

### Extensions

| Extension | Role |
|---|---|
| subagent | Delegates work to child pi processes with isolated context through four tools — `subagent_create` / `subagent_prompt` / `subagent_query` / `subagent_manage` — with `agent_list` / `agent_send` on the child side; the idle-watchdog freezes silent runs via SIGSTOP and hands arbitration back to the parent |
| codegraph | Wraps the codegraph CLI, registers 8 code-graph query tools (explore / node / query / status / files / callers / callees / impact) |
| entire | Bridges pi session events to the external Entire CLI (Entire handles checkpoint / rewind), and injects `GIT_TERMINAL_PROMPT=0` into `bash` to prevent interactive hangs |
| wikilink-lint | Subscribes to tool_call, hard-blocks write / edit on `docs/**/*.md`: rejects the write if a `[[...]]` points outside `docs/` or to a non-existent target |
| bash-guard | Injects a default timeout (300s) on every `bash` tool call when the caller didn't pass one; notifies the agent when the default fired |

### Subagent panel (`/subagents`)

`/subagents` is a **slash command typed inside an interactive `pi` session** — not a shell command. The shell entry points are `pisquad install` / `pisquad upgrade` / `pisquad version` / `pisquad help` (see [Commands](#commands)); there is no `pisquad subagents` alias.

The `/subagents` panel requires PiSquad 0.4.0 or later; the `0.3.x` line has no panel.

The panel lists the subagent instances of the **current session** (instances of other sessions are not listed):

| Column | Meaning |
|---|---|
| ID | Instance id — unique per session, never reused |
| Agent | Agent template the instance was created from |
| Status | `Running` / `Suspended` / `Idle`; `Suspended` means the idle watchdog froze a silent run |
| Turns | Cumulative model turns of the instance |
| Tokens | Cumulative tokens of the instance (`input + output + cacheRead + cacheWrite`), e.g. `1.2k` / `12k` / `1.5M` |
| Context | Context usage of the instance as `percent/window`, e.g. `42%/200k` |

Keys:

| Key | Action |
|---|---|
| `↑` / `↓` (also `k` / `j`) | Move the selection |
| `Tab` | Toggle the filter: active instances only ↔ all instances |
| `Enter` | Open the read-only detail view of the selected instance |
| `Shift+K` | Stop the run of the selected instance — the instance and its history are kept |
| `Shift+D` | Delete the selected instance for good — the run stops and all stored history is removed |
| `Esc` | Close the panel |

`Shift+K` and `Shift+D` always ask for confirmation first: `←` / `→` (or `Tab`) switch between `Cancel` and `Confirm`, `Enter` confirms the highlighted choice, `Esc` closes the dialog without acting. If the instance changed in the meantime, the action is cancelled instead of applied to a newer run.

`Enter` opens a full-screen **read-only** detail view of the selected instance: it never writes, never opens a session and never triggers an extra model call. The detail follows the newest output until you scroll up (it then shows `↓ N new`). Inside it, `Ctrl+O` expands tool blocks, `Ctrl+T` toggles the thinking blocks, `↑` / `↓` / `PgUp` / `PgDn` / `Home` / `End` scroll, `Tab` / `Shift+Tab` switch to the next / previous agent of the same list, and `Esc` returns to the list with the filter, the scroll position and the selection intact.

The panel is a UI view only: the model-facing delegation tools and their results are unchanged.

**After upgrading**: run `/reload` in the session to load the new extension. A reload stops `Running` and `Suspended` instances (they fall back to `Idle`), keeps the saved history, but drops messages still queued in memory — so let important runs finish before you reload.

## Documentation Library

`docs/` is a **generic template skeleton** that uses structure as navigation, drilling down on demand rather than loading everything at once.

Conventions:

- **Structure as navigation**: Each directory level is paired with a `README.md` as that level's overall map
- **Progressive disclosure**: Start from `current-state.md` (progress board), follow links into details
- **wikilink**: Use `[[path]]` to reference other documents in the same directory tree (validated by `wikilink-lint`)

Document tree:

```
docs/
├── README.md            # overall map
├── current-state.md     # progress board (template)
├── glossary.md          # glossary (template)
├── architecture/        # system overview + ADR (templates)
├── conventions/         # conventions (incl. document link conventions)
├── prds/                # requirements design (templates)
└── tasks/               # tasks (templates, frontmatter includes status)
```

## Project Structure

> The distributable payload lives under `assets/` so that working on this seed repo is not contaminated by its own `.pi/` auto-loading. The root stays a plain repo; consumers get `assets/` contents copied to their root. The root is also the npm package: the CLI ships built artifacts (`dist/`) plus the inlined payload (`assets/`).

```
.
├── assets/              # the distributable payload (what ships to consumers)
│   ├── .pi/             # pi config: agents / skills / extensions
│   │   ├── agents/      # scout / planner / worker / reviewer / archivist
│   │   ├── skills/      # project-docs / workflow
│   │   └── extensions/  # subagent / codegraph / entire / wikilink-lint / bash-guard
│   ├── docs/            # document library (template skeleton, see section above)
│   └── codegraph.json   # codegraph config

├── src/                 # TypeScript source for the CLI (`bin.ts`, `main.ts`, `commands/`, `lib/`)
├── dist/                # built CLI output (gitignored; bundled into the npm tarball)
├── package.json         # npm package metadata + dependency manifest
├── tsconfig.json        # TypeScript configuration (strict, ESM, NodeNext)
├── tsup.config.ts       # build configuration (single-file ESM bundle)
├── .npmignore           # files excluded from the npm package
├── LICENSE              # license file
├── README.md            # this file
└── README.zh.md         # Chinese README
```

## License

[MIT](./LICENSE) — Copyright (c) 2026 Nick Lin.
