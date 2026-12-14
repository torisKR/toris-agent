import { line, c } from './output.js';

export const USAGE = `${'toris'} - a terminal harness for solo developers

USAGE
  toris                     Open the interactive chat TUI (at a terminal)
  toris --agent <id>        Open that agent in the TUI
  toris --offline           Open local workflow tools without a model
  toris <command> [options]

COMMANDS
  init                      Create ~/.toris and a default config
  init --solo               Prepare one-agent settings and register this project
  doctor                    Check runtime, providers, git and store
  connect                   Connect a model backend (CLI login or API key)
  chat ["<message>"]        Talk to a model with tools (REPL if no message)
      --agent <id>          Chat as a named agent (see toris agents)
      --no-knowledge        Skip automatic secretary retrieval this session
  project add [path]        Register a project (defaults to cwd)
  project list              List registered projects
  project inspect <id>      Show one project
  project remove <id>       Unregister a project
  review                    Review uncommitted changes with codex or claude (read-only)
      --base <ref>          Review what this branch adds since <ref> instead
      --provider <name>     claude | codex
      --goal "<text>"       What the change is for, as context for the reviewer
  run "<goal>"              Plan and execute a goal
  runs                      List past runs
  inspect <runId>           Show a run in detail
  receipt <runId> [--md]    Evidence receipt for a run
  cost [today]              Cross-run spend vs maxDailyCostUsd
  brief [today]             Local secretary digest (spend, runs, daemon, knowledge)
  logs <runId>              Event log for a run
  cancel <runId>            Mark a run cancelled
  approvals                 List approval requests
  approve <id> | reject <id>
  agents [--category <c>]   Agent profiles (builtins + .toris/agents/*.json)
  skills                    Skill packages the model follows in chat
  autonomy                  Autonomy levels and what each permits
  daemon start|stop|status  Local background worker (pid/lock under ~/.toris)
  daemon run "<goal>"       Queue a run for the local daemon (exit 5 if down)
  daemon schedule           Local cron: list | add | remove | enable | disable
  android status|devices|screenshot|logcat|install
                            Optional adb helpers for Android verify evidence
  knowledge                 Local secretary knowledge (domains, DAG, tacit)
  knowledge init            Create ~/.toris/knowledge and seed starter domains
  knowledge pack list       List opt-in starter packs (does not write)
  knowledge pack install    Copy one shipped pack into ~/.toris/knowledge
  knowledge search <query>  Keyword + tag recall across USER/MEMORY/domains
  knowledge reflect [runId] Propose a tacit note from a verified run (does not write)
  bot                       Listen for Slack and Telegram commands
  patches                   Isolated diffs waiting to be applied
  diff <patchId>            Show one stored patch
  apply <patchId>           Apply a patch to the original repo
  discard <patchId>         Drop a patch and its worktree
  update [--check]          Update toris to the latest published version
  version                   Print version

RUN OPTIONS
  -p, --project <ref>       Project id, name or unique prefix
      --autonomy <L1..L5>   Configured autonomy (fresh --solo uses L2)
      --budget <usd>        Cost ceiling for this run
      --dry-run             Plan only; never edits files
      --offline             With --dry-run: deterministic plan, no model calls
      --apply               Apply an isolated L2 diff without asking
      --no-review           Skip the opposite-provider second pass
      --provider <name>     claude | codex

GLOBAL
      --json                Machine-readable output on stdout
      --home <dir>          Override ~/.toris
      --no-color            Disable ANSI colour
      --verbose             Stream events as they happen
  -h, --help                Show this help

EXIT CODES
  0 ok   1 failure   2 usage   3 verification failed   4 approval denied   5 daemon unavailable

EXAMPLES
  toris init --solo          # project, checks, CLI profile and solo defaults
  toris review               # review uncommitted changes before you commit
  toris review --base origin/main --json
  toris --offline            # /status, /plan <goal>, /check, /receipt
  toris                     # TUI chat
  toris --agent implementer
  toris android status      # adb/emulator presence (optional)
  toris knowledge init      # USER.md, MEMORY.md, starter domain packs
  toris knowledge pack list
  toris knowledge pack install flutter-expo-android
  toris knowledge search flutter
  toris knowledge reflect run_abc123 --json
  toris init --solo && toris doctor
  toris project add .
  toris run "add a health endpoint" --dry-run
  toris run "fix the failing parser test" --autonomy L3
  toris bot
  toris apply pat_abc
  toris connect --provider grok --model <grok-model-id>
  toris cost                   # today vs maxDailyCostUsd, recent days
  toris cost today --json
  toris brief                  # one-screen digest; safe for cron
  toris brief today --json
  toris daemon start
  toris daemon run "add a health endpoint" --dry-run
  toris daemon schedule add "@daily" "add a health endpoint" --dry-run
  toris daemon status --json
  toris receipt run_abc123 --md > receipt.md`;

export function printHelp() {
  line(USAGE);
}

export function printCommandList() {
  line(c.dim('Run `toris --help` for usage.'));
}
