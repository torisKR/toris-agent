import { Orchestrator } from '../../core/orchestrator.js';
import { buildReviewPrompt, parseReview } from '../../core/review.js';
import { collectLocalDiff } from '../../core/local-diff.js';
import { EXIT, TorisError, UsageError } from '../../core/errors.js';
import { printJson, line, c } from '../output.js';

const USAGE = 'Usage: toris review [--base <ref>] [--provider claude|codex] [--goal "<text>"]';
const DEFAULT_GOAL = 'Review these changes before they are merged.';
const PROVIDERS = new Set(['claude', 'codex']);
const SEVERITY_COLOR = { blocker: c.red, warning: c.yellow, note: c.dim };
/**
 * Reviewer invocations, prompt on stdin. Codex reviews in its read-only sandbox. Claude Code gets only
 * the Read, Grep and Glob tools, no MCP servers, and no project settings (hooks) from the reviewed repo.
 */
const REVIEW_ARGS = Object.freeze({
  codex: () => ['exec', '--sandbox', 'read-only', '-'],
  claude: () => [
    '-p',
    '--output-format',
    'json',
    '--tools',
    'Read,Grep,Glob',
    '--strict-mcp-config',
    '--setting-sources',
    'user',
  ],
});
/** buildReviewPrompt clips the diff but not the file list. */
const MAX_PROMPT_FILES = 200;

const readOnly = (adapter) => ({ ...adapter, args: REVIEW_ARGS[adapter.name], promptOnStdin: true });

/** A flag given without a value parses as `true`; treat that as a mistake, not as "unset". */
function optionalString(flags, name) {
  const value = flags[name];
  if (value === undefined) return null;
  if (typeof value !== 'string' || !value.trim()) throw new UsageError(`--${name} needs a value. ${USAGE}`);
  return value.trim();
}

function promptFiles(files) {
  if (files.length <= MAX_PROMPT_FILES) return files;
  return [...files.slice(0, MAX_PROMPT_FILES), `... and ${files.length - MAX_PROMPT_FILES} more`];
}

function printReview(review, costUsd) {
  if (review.unparsable) {
    line(`${c.yellow('!')} The reviewer did not reply with the expected JSON. Raw reply:`);
    line(review.summary);
    return;
  }
  line(`${review.passed ? c.green('PASS') : c.red('FAIL')} ${review.summary}`);
  for (const finding of review.findings) {
    line(`  ${SEVERITY_COLOR[finding.severity](finding.severity.padEnd(7))} ${finding.title}`);
    if (finding.detail) line(c.dim(`          ${finding.detail}`));
  }
  if (costUsd > 0) line(c.dim(`cost $${costUsd.toFixed(2)}`));
}

async function resolveReviewer(ctx, root, provider) {
  const orchestrator = new Orchestrator({ config: ctx.config, cwd: root });
  const preferred = provider ?? ctx.config?.defaultProvider ?? 'claude';
  const { adapter, available } = await orchestrator.resolveProvider(preferred);
  if (available && (!provider || adapter.name === provider)) return { orchestrator, adapter: readOnly(adapter) };
  const missing = provider
    ? `${provider} was not found or is disabled in config`
    : 'Neither claude nor codex was found';
  throw new TorisError(
    `${missing}. Install Codex CLI or Claude Code and log in, or set TORIS_CODEX_BIN / TORIS_CLAUDE_BIN.`,
    'E_NO_PROVIDER',
  );
}

/**
 * Have Codex or Claude Code review local changes in any Git repository.
 * Exit 0 on a pass, 3 on a fail verdict, 1 when the reply cannot be read.
 * @param {{cwd:string, json:boolean, config:any}} ctx
 * @param {string[]} positionals
 * @param {Record<string,any>} flags
 */
export async function cmdReview(ctx, positionals, flags) {
  if (positionals.length > 0) throw new UsageError(USAGE);
  const provider = optionalString(flags, 'provider');
  if (provider && !PROVIDERS.has(provider)) throw new UsageError(`--provider must be claude or codex. ${USAGE}`);
  const base = optionalString(flags, 'base');
  const goal = optionalString(flags, 'goal') ?? DEFAULT_GOAL;

  const diff = await collectLocalDiff(ctx.cwd, { base });
  const scope = base ? diff.range : 'uncommitted changes';
  if (diff.empty) {
    if (ctx.json) printJson({ ok: true, reviewed: false, base, files: [], reason: 'no changes' });
    else line(`${c.green('OK')} Nothing to review in ${scope}.`);
    return EXIT.OK;
  }

  const { orchestrator, adapter } = await resolveReviewer(ctx, diff.root, provider);
  if (!ctx.json) line(c.dim(`Reviewing ${diff.files.length} file(s) in ${scope} with ${adapter.name}...`));
  const prompt = buildReviewPrompt({
    goal,
    implementer: 'The developer',
    reviewer: adapter.name,
    files: promptFiles(diff.files),
    patch: diff.patch,
    summaries: [],
  });
  const result = await orchestrator.invoke(adapter, prompt, {
    cwd: diff.root,
    timeoutMs: ctx.config?.providerTimeoutMs,
  });
  const parsed = parseReview(result.text, { provider: adapter.name });
  // A gate must not pass on a reply that never said "pass": treat a missing verdict as unreadable.
  const unreadable = parsed.unparsable || parsed.verdictStated === false;
  const review = unreadable ? { ...parsed, unparsable: true, passed: false } : parsed;
  const costUsd = result.costUsd || 0;
  const passed = review.passed === true;

  if (ctx.json) printJson({ ok: passed, reviewed: true, base, files: diff.files, costUsd, review });
  else printReview(review, costUsd);

  if (review.unparsable) return EXIT.FAILURE;
  return passed ? EXIT.OK : EXIT.VERIFICATION_FAILED;
}
