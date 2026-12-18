import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { cmdReview } from '../src/cli/commands/review.js';
import { DEFAULT_CONFIG } from '../src/core/config.js';
import { EXIT, UsageError } from '../src/core/errors.js';

const PASS = JSON.stringify({ verdict: 'pass', summary: 'Looks fine.', findings: [] });
const FAIL = JSON.stringify({
  verdict: 'fail',
  summary: 'Breaks parsing.',
  findings: [{ severity: 'blocker', title: 'Null input crashes', detail: 'parse(null) throws.' }],
});
const ENV_KEYS = ['PATH', 'TORIS_CODEX_BIN', 'TORIS_CLAUDE_BIN'];

function gitIn(cwd, ...args) {
  const res = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], {
    cwd,
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr);
}

async function captureStdout(fn) {
  const written = [];
  const original = process.stdout.write;
  process.stdout.write = (chunk) => {
    written.push(String(chunk));
    return true;
  };
  try {
    return { code: await fn(), out: written.join('') };
  } finally {
    process.stdout.write = original;
  }
}

/**
 * A repo (with one commit on main unless commit is false) and fake \`codex\` and
 * \`claude\` CLIs on PATH that record their arguments and stdin, then print the reply.
 */
async function fixture(t, reply = PASS, { commit = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'toris-review-'));
  const repo = join(root, 'repo');
  const bin = join(root, 'bin');
  await mkdir(repo);
  await mkdir(bin);
  gitIn(repo, 'init', '-q', '-b', 'main');
  await writeFile(join(repo, 'app.js'), 'export const one = 1;\n');
  await writeFile(join(repo, 'lib.js'), 'export const lib = 1;\n');
  if (commit) {
    gitIn(repo, 'add', '.');
    gitIn(repo, 'commit', '-q', '-m', 'init');
  }

  const argsFile = join(root, 'args.txt');
  const promptFile = join(root, 'prompt.txt');
  const replyFile = join(root, 'reply.json');
  await writeFile(replyFile, reply);
  for (const name of ['codex', 'claude']) {
    if (process.platform === 'win32') {
      // npm installs these CLIs as .cmd shims on Windows; exercise that path.
      await writeFile(join(bin, `${name}.js`), `const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(argsFile)}, process.argv.slice(2).map((a) => a + '\\n').join(''));
fs.writeFileSync(${JSON.stringify(promptFile)}, fs.readFileSync(0));
process.stdout.write(fs.readFileSync(${JSON.stringify(replyFile)}));
`);
      await writeFile(join(bin, `${name}.cmd`), `@"${process.execPath}" "%~dp0${name}.js" %*\r\n`);
      continue;
    }
    await writeFile(join(bin, name), `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsFile}'\ncat > '${promptFile}'\ncat '${replyFile}'\n`);
    await chmod(join(bin, name), 0o755);
  }

  const saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
  delete process.env.TORIS_CODEX_BIN;
  delete process.env.TORIS_CLAUDE_BIN;
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  const ctx = { cwd: repo, json: true, config: { ...DEFAULT_CONFIG, defaultProvider: 'codex' } };
  const review = (flags = {}) => captureStdout(() => cmdReview(ctx, [], flags));
  const read = (file) => readFile(file, 'utf8');
  return { root, repo, review, args: () => read(argsFile), prompt: () => read(promptFile), argsFile };
}

test('review reports a clean tree without calling a provider', async (t) => {
  const f = await fixture(t);

  const { code, out } = await f.review();

  assert.equal(code, EXIT.OK);
  assert.equal(JSON.parse(out).reviewed, false);
  assert.equal(existsSync(f.argsFile), false);
});

test('review sends staged, unstaged and untracked changes to a read-only codex on stdin', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.repo, 'app.js'), 'export const one = 2;\n');
  gitIn(f.repo, 'add', 'app.js');
  await writeFile(join(f.repo, 'lib.js'), 'export const lib = 2;\n');
  await writeFile(join(f.repo, 'new.js'), 'export const two = 2;\n');

  const { code, out } = await f.review();

  assert.equal(code, EXIT.OK);
  const body = JSON.parse(out);
  assert.deepEqual(body.files.sort(), ['app.js', 'lib.js', 'new.js']);
  assert.equal(body.review.verdict, 'pass');
  assert.equal(await f.args(), 'exec\n--sandbox\nread-only\n-\n');
  const prompt = await f.prompt();
  assert.match(prompt, /\+export const one = 2;/);
  assert.match(prompt, /\+export const lib = 2;/);
  assert.match(prompt, /\+export const two = 2;/);
});

test('a claude reviewer gets only read tools, no MCP servers and no project settings', async (t) => {
  const f = await fixture(t, JSON.stringify({ result: PASS, total_cost_usd: 0.01 }));
  await writeFile(join(f.repo, 'app.js'), 'export const one = 5;\n');

  const { code, out } = await f.review({ provider: 'claude' });

  assert.equal(code, EXIT.OK);
  assert.equal(JSON.parse(out).costUsd, 0.01);
  const args = await f.args();
  assert.match(args, /--tools\nRead,Grep,Glob\n/);
  assert.match(args, /--strict-mcp-config\n/);
  assert.match(args, /--setting-sources\nuser\n/);
  assert.match(await f.prompt(), /\+export const one = 5;/);
});

test('a fail verdict exits 3 and keeps the findings', async (t) => {
  const f = await fixture(t, FAIL);
  await writeFile(join(f.repo, 'app.js'), 'export const one = null;\n');

  const { code, out } = await f.review();

  assert.equal(code, EXIT.VERIFICATION_FAILED);
  const body = JSON.parse(out);
  assert.equal(body.ok, false);
  assert.equal(body.review.findings[0].severity, 'blocker');
});

test('a reply that is not JSON exits 1 instead of passing', async (t) => {
  const f = await fixture(t, 'I could not review this.');
  await writeFile(join(f.repo, 'app.js'), 'export const one = 3;\n');

  const { code, out } = await f.review();

  assert.equal(code, EXIT.FAILURE);
  assert.equal(JSON.parse(out).ok, false);
});

test('a reply with no verdict exits 1 and reports passed: false', async (t) => {
  const f = await fixture(t, JSON.stringify({ summary: 'Seems okay?', findings: [] }));
  await writeFile(join(f.repo, 'app.js'), 'export const one = 6;\n');

  const { code, out } = await f.review();

  assert.equal(code, EXIT.FAILURE);
  const body = JSON.parse(out);
  assert.equal(body.ok, false);
  assert.equal(body.review.passed, false);
});

test('--base reviews only what the branch added', async (t) => {
  const f = await fixture(t);
  gitIn(f.repo, 'switch', '-q', '-c', 'feature');
  await writeFile(join(f.repo, 'feature.js'), 'export const feature = true;\n');
  gitIn(f.repo, 'add', 'feature.js');
  gitIn(f.repo, 'commit', '-q', '-m', 'feature');
  await writeFile(join(f.repo, 'scratch.js'), 'not part of the branch\n');

  const { code, out } = await f.review({ base: 'main' });

  assert.equal(code, EXIT.OK);
  assert.deepEqual(JSON.parse(out).files, ['feature.js']);
  assert.doesNotMatch(await f.prompt(), /not part of the branch/);
});

test('a repository with no commits yet is reviewed against the empty tree', async (t) => {
  const f = await fixture(t, PASS, { commit: false });
  gitIn(f.repo, 'add', 'app.js', 'lib.js');

  const { code, out } = await f.review();

  assert.equal(code, EXIT.OK);
  assert.deepEqual(JSON.parse(out).files.sort(), ['app.js', 'lib.js']);
  assert.match(await f.prompt(), /\+export const one = 1;/);
});

test('a large untracked file is named but not sent', async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.repo, 'dump.log'), 'SECRET-ISH LINE\n'.repeat(10_000));

  const { code, out } = await f.review();

  assert.equal(code, EXIT.OK);
  assert.deepEqual(JSON.parse(out).files, ['dump.log']);
  const prompt = await f.prompt();
  assert.doesNotMatch(prompt, /SECRET-ISH LINE/);
  assert.match(prompt, /not sent, over 100000 bytes: dump\.log/);
});

test('an unknown, option-like or missing base is a usage error', async (t) => {
  const f = await fixture(t);

  await assert.rejects(() => f.review({ base: 'no-such-branch' }), UsageError);
  await assert.rejects(() => f.review({ base: '--output=/tmp/x' }), UsageError);
  await assert.rejects(() => f.review({ base: true }), UsageError);
});

test('a missing reviewer CLI fails with an install hint', async (t) => {
  const f = await fixture(t);
  process.env.TORIS_CODEX_BIN = join(f.root, 'missing-codex');
  process.env.TORIS_CLAUDE_BIN = join(f.root, 'missing-claude');
  await writeFile(join(f.repo, 'app.js'), 'export const one = 4;\n');

  await assert.rejects(() => f.review(), /Neither claude nor codex was found/);
});

test('review outside a git repository says so', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'toris-review-nogit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ctx = { cwd: dir, json: true, config: DEFAULT_CONFIG };

  await assert.rejects(() => cmdReview(ctx, [], {}), /Not a git repository/);
});
