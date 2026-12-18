import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { Orchestrator } from '../src/core/orchestrator.js';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADAPTERS, detectBinary, invokeProvider, spawnCli } from '../src/core/providers.js';

test('a failing provider reports the end of its stderr, where the reason is', async () => {
  const noisy = {
    name: 'fake',
    bin: process.execPath,
    args: () => ['-e', 'for (let i = 0; i < 100; i++) console.error("startup noise " + i); console.error("ERROR: usage limit"); process.exit(1)'],
    parse: (stdout) => ({ text: stdout, costUsd: 0 }),
  };

  await assert.rejects(() => invokeProvider(noisy, 'hi'), /exited with code 1: .*ERROR: usage limit/s);
});

test('an adapter with promptOnStdin receives the prompt on stdin, not as an argument', async () => {
  const prompt = 'review this\n'.repeat(20_000);
  const adapter = {
    name: 'fake',
    bin: process.execPath,
    args: () => ['-e', 'process.stdout.write(String(require("node:fs").readFileSync(0).length))'],
    promptOnStdin: true,
    parse: (stdout) => ({ text: stdout.trim(), costUsd: 0 }),
  };

  const result = await invokeProvider(adapter, prompt);

  assert.equal(Number(result.text), Buffer.byteLength(prompt));
});

test('a Windows .cmd shim on PATH is invoked by bare name, prompt on stdin', { skip: process.platform !== 'win32' && 'npm .cmd shims exist only on Windows' }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'toris-shim-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'fakecli.js'), 'process.stdout.write(process.argv.slice(2).join(",") + ":" + require("node:fs").readFileSync(0, "utf8"));');
  await writeFile(join(dir, 'fakecli.cmd'), `@"${process.execPath}" "%~dp0fakecli.js" %*\r\n`);
  const previous = process.env.PATH;
  process.env.PATH = `${dir};${previous}`;
  t.after(() => { process.env.PATH = previous; });

  const adapter = { name: 'fake', bin: 'fakecli', args: () => ['exec', '-'], promptOnStdin: true, parse: (text) => ({ text, costUsd: 0 }) };
  assert.equal((await invokeProvider(adapter, '한글 & "quoted" %PATH%')).text, 'exec,-:한글 & "quoted" %PATH%');
  // cmd.exe would reinterpret these, so they are refused instead of run.
  for (const arg of ['a b', 'x&calc', '%PATH%', '"q"', 'line\nbreak']) {
    assert.throws(() => spawnCli('fakecli', [arg]), /Refusing to pass/, arg);
  }
});

test('shared run adapters send large multibyte prompts intact via stdin', async () => {
  const prompt = '한글差分\n'.repeat(12_000);
  assert.ok(Buffer.byteLength(prompt) > 128 * 1024);
  const expected = {
    claude: ['-p', '--output-format', 'json'],
    codex: ['exec', '-'],
  };

  for (const [name, args] of Object.entries(expected)) {
    const adapter = ADAPTERS[name];
    assert.deepEqual(adapter.args(prompt), args, name);
    const digest = `
      const input = require('node:fs').readFileSync(0);
      console.log(require('node:crypto').createHash('sha256').update(input).digest('hex'));
    `;
    const local = { ...adapter, bin: process.execPath, args: () => ['-e', digest] };
    const result = await invokeProvider(local, prompt);
    assert.equal(result.text, createHash('sha256').update(prompt).digest('hex'), name);
  }
});

test('detectBinary accepts a path to the binary, not only a name on PATH', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'toris-detect-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bin = join(dir, 'codex');
  await writeFile(bin, '#!/bin/sh\n');
  await chmod(bin, 0o755);

  assert.equal(detectBinary(bin, { env: { PATH: '' } }), bin);
  assert.equal(detectBinary(join(dir, 'missing-codex')), null);
});

test('run provider resolution uses the configured CLI binary and preserves its adapter', async () => {
  const engine = new Orchestrator({
    config: { providers: { codex: { bin: 'custom-codex', enabled: true } } },
    detect: bin => bin === 'custom-codex',
  });
  const before = ADAPTERS.codex.bin;
  const result = await engine.resolveProvider('codex');
  assert.equal(result.available, true);
  assert.equal(result.adapter.name, 'codex');
  assert.equal(result.adapter.bin, 'custom-codex');
  assert.equal(result.adapter.args, ADAPTERS.codex.args);
  assert.equal(result.adapter.parse, ADAPTERS.codex.parse);
  assert.equal(ADAPTERS.codex.bin, before, 'the shared adapter is unchanged');
});

test('disabled implementer providers are skipped even if installed', async () => {
  const engine = new Orchestrator({
    config: { providers: { codex: { enabled: false }, claude: { enabled: true } } },
    detect: () => true,
  });
  const result = await engine.resolveProvider('codex');
  assert.equal(result.adapter.name, 'claude');
  assert.equal(result.available, true);
});

test('no enabled available CLI leaves a nonavailable adapter for deterministic planning', async () => {
  const engine = new Orchestrator({
    config: { providers: { codex: { bin: 'custom-codex', enabled: false }, claude: { enabled: false } } },
    detect: () => true,
  });
  const result = await engine.resolveProvider('codex');
  assert.equal(result.adapter.name, 'codex');
  assert.equal(result.available, false);
});

test('reviewer resolution uses its configured CLI binary', async () => {
  const engine = new Orchestrator({
    config: { providers: { claude: { bin: 'custom-claude', enabled: true } } },
    detect: bin => bin === 'custom-claude',
  });
  const reviewer = await engine.resolveReviewer('codex');
  assert.equal(reviewer?.name, 'claude');
  assert.equal(reviewer?.bin, 'custom-claude');
});

test('an explicitly disabled reviewer is not invoked', async () => {
  const engine = new Orchestrator({
    config: { providers: { claude: { enabled: false } } },
    detect: () => true,
  });
  assert.equal(await engine.resolveReviewer('codex'), null);
});

test('provider environment binary overrides retain precedence over config defaults', () => {
  const url = new URL('../src/core/orchestrator.js', import.meta.url).href;
  const code = `import {Orchestrator} from ${JSON.stringify(url)};
const engine=new Orchestrator({config:{providers:{codex:{bin:'codex',enabled:true}}},detect:bin=>bin==='environment-codex'});
const result=await engine.resolveProvider('codex');
console.log(JSON.stringify({available:result.available,bin:result.adapter.bin}));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    encoding: 'utf8', env: { ...process.env, TORIS_CODEX_BIN: 'environment-codex' },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { available: true, bin: 'environment-codex' });
});
