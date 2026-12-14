import { stat } from 'node:fs/promises';
import { join } from 'node:path';

import { TorisError, UsageError } from './errors.js';
import { git } from './git.js';

/** Untracked files past this count are listed but not inlined; the review prompt clips the diff anyway. */
const MAX_UNTRACKED_INLINE = 50;
/** A large untracked file is usually a log, a dump or a build artifact; it is named but not sent. */
const MAX_UNTRACKED_BYTES = 100_000;

/** A plain unified patch: no colour, no external diff tool, no textconv filters. */
const DIFF = Object.freeze(['diff', '--no-color', '--no-ext-diff', '--no-textconv']);

const nulSplit = (text) => text.split('\0').filter(Boolean);

async function untrackedPatch(root, files) {
  const parts = [];
  const tooLarge = [];
  for (const file of files.slice(0, MAX_UNTRACKED_INLINE)) {
    const size = (await stat(join(root, file)).catch(() => null))?.size ?? 0;
    if (size > MAX_UNTRACKED_BYTES) {
      tooLarge.push(file);
      continue;
    }
    // --no-index exits 1 whenever the files differ, which is always true here.
    const res = await git([...DIFF, '--no-index', '--', '/dev/null', file], root, { trim: false });
    parts.push(res.stdout);
  }
  if (tooLarge.length > 0) parts.push(`\n[not sent, over ${MAX_UNTRACKED_BYTES} bytes: ${tooLarge.join(', ')}]\n`);
  const unsent = files.length - MAX_UNTRACKED_INLINE;
  if (unsent > 0) parts.push(`\n[${unsent} more untracked files not sent]\n`);
  return parts.join('');
}

/** HEAD, or the empty tree in a repository that has no commits yet. */
async function baseline(root) {
  if ((await git(['rev-parse', '--verify', '--quiet', 'HEAD'], root)).ok) return 'HEAD';
  return (await git(['hash-object', '-t', 'tree', '/dev/null'], root)).stdout;
}

async function assertCommit(root, base) {
  const known =
    !base.startsWith('-') &&
    (await git(['rev-parse', '--verify', '--quiet', `${base}^{commit}`], root)).ok;
  if (!known) {
    throw new UsageError(`Unknown base "${base}". Pass a branch, tag or commit, e.g. --base origin/main.`);
  }
}

/**
 * The changes a reviewer should read, collected without touching the index or the worktree.
 * Without a base: uncommitted work, meaning staged and unstaged edits plus untracked files.
 * With a base: what this branch adds since it left that ref (`git diff base...HEAD`).
 * @param {string} cwd
 * @param {{base?:string|null}} [opts]
 * @returns {Promise<{root:string, base:string|null, range:string, files:string[], patch:string, empty:boolean}>}
 */
export async function collectLocalDiff(cwd, { base = null } = {}) {
  const top = await git(['rev-parse', '--show-toplevel'], cwd);
  if (!top.ok) throw new TorisError(`Not a git repository: ${cwd}`, 'E_NOT_GIT');
  const root = top.stdout;
  if (base !== null) await assertCommit(root, base);

  const range = base === null ? await baseline(root) : `${base}...HEAD`;
  const [patch, names] = await Promise.all([
    git([...DIFF, range, '--'], root, { trim: false }),
    git(['diff', '--name-only', '-z', range, '--'], root, { trim: false }),
  ]);
  if (!patch.ok) {
    const reason = patch.stderr.trim() || `exit ${patch.code}`;
    throw new TorisError(`git diff ${range} failed: ${reason}`, 'E_GIT');
  }
  const untracked =
    base === null
      ? nulSplit((await git(['ls-files', '--others', '--exclude-standard', '-z'], root, { trim: false })).stdout)
      : [];
  const files = [...nulSplit(names.stdout), ...untracked];
  const extra = untracked.length > 0 ? await untrackedPatch(root, untracked) : '';
  return { root, base, range, files, patch: patch.stdout + extra, empty: files.length === 0 };
}
