import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

export function git(args, cwd, { stdin, trim = true } = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn('git', args, { cwd, stdio: [stdin == null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', (err) => resolvePromise({ ok: false, stdout: '', stderr: err.message, code: 127 }));
    child.on('close', (code) =>
      resolvePromise({
        ok: code === 0,
        stdout: trim ? stdout.trim() : stdout,
        stderr: trim ? stderr.trim() : stderr,
        code: code ?? 1,
      }),
    );
    if (stdin != null) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdin);
    }
  });
}

export async function isRepo(cwd) {
  return (await git(['rev-parse', '--is-inside-work-tree'], cwd)).ok;
}

export async function repoRoot(cwd) {
  const res = await git(['rev-parse', '--show-toplevel'], cwd);
  // Git prints C:/x/y on Windows; resolve() gives the C:\x\y form every other path here uses.
  return res.ok ? resolve(res.stdout) : null;
}

export async function currentBranch(cwd) {
  const res = await git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
  return res.ok ? res.stdout : null;
}

export async function isDirty(cwd) {
  const res = await git(['status', '--porcelain'], cwd);
  return res.ok && res.stdout.length > 0;
}

/** Files changed vs HEAD — the evidence that a run actually did something. */
export async function changedFiles(cwd) {
  const res = await git(['status', '--porcelain'], cwd);
  if (!res.ok) return [];
  return res.stdout.split('\n').filter(Boolean).map((line) => line.slice(3).trim());
}
