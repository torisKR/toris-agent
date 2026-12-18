import { spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { isAbsolute } from 'node:path';
import { ProviderError } from './errors.js';

/**
 * Adapter over a coding-agent CLI. Both supported providers accept a prompt
 * and stream a result, so one shape covers them.
 * Set promptOnStdin to send the prompt on stdin instead of as an argument.
 * @typedef {{name:string,bin:string,args:(prompt:string)=>string[],parse:(stdout:string)=>{text:string,costUsd:number},promptOnStdin?:boolean}} Adapter
 */

const parseClaude = (stdout) => {
  const trimmed = stdout.trim();
  try {
    const json = JSON.parse(trimmed);
    return {
      text: json.result ?? json.text ?? trimmed,
      costUsd: Number(json.total_cost_usd ?? json.cost_usd ?? 0) || 0,
    };
  } catch {
    return { text: trimmed, costUsd: 0 };
  }
};

/** @type {Record<string, Adapter>} */
export const ADAPTERS = Object.freeze({
  claude: Object.freeze({
    name: 'claude',
    bin: process.env.TORIS_CLAUDE_BIN || 'claude',
    promptOnStdin: true,
    args: () => ['-p', '--output-format', 'json'],
    parse: parseClaude,
  }),
  codex: Object.freeze({
    name: 'codex',
    bin: process.env.TORIS_CODEX_BIN || 'codex',
    promptOnStdin: true,
    args: () => ['exec', '-'],
    parse: (stdout) => ({ text: stdout.trim(), costUsd: 0 }),
  }),
});

/** The opposite provider, used for cross-provider review (reviewer != implementer). */
export function oppositeProvider(name) {
  return name === 'claude' ? 'codex' : 'claude';
}

/** Resolve a binary on PATH without executing it. */
export function detectBinary(bin, { env = process.env, platform = process.platform } = {}) {
  // An absolute configured path ("/opt/homebrew/bin/codex") names the file itself.
  if (isAbsolute(bin)) {
    try {
      accessSync(bin, constants.X_OK);
      return bin;
    } catch {
      return null;
    }
  }
  const pathValue = env.PATH || '';
  if (!pathValue) return null;
  const isWin = platform === 'win32';
  const sep = isWin ? ';' : ':';
  const exts = isWin ? (env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
  for (const dir of pathValue.split(sep).filter(Boolean)) {
    for (const ext of exts) {
      const candidate = `${dir}${isWin ? '\\' : '/'}${bin}${ext}`;
      try {
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        /* keep scanning */
      }
    }
  }
  return null;
}

// cmd.exe re-parses the whole line, so only plain tokens may pass through it.
// A comma survives because npm shims forward the raw tail with %* ("Read,Grep,Glob").
const CMD_SAFE_ARG = /^[\w@.\/:+,-]+$/;

/**
 * spawn() that also starts npm-style `.cmd`/`.bat` shims on Windows.
 * Node refuses to spawn those without a shell (CVE-2024-27980), and a bare
 * name such as "codex" never finds `codex.cmd` because spawn ignores PATHEXT.
 * Arguments that cmd.exe could reinterpret are refused rather than escaped.
 */
export function spawnCli(bin, args, options = {}, { platform = process.platform } = {}) {
  if (platform !== 'win32') return spawn(bin, args, options);
  const file = detectBinary(bin, { env: options.env ?? process.env, platform }) ?? bin;
  if (!/\.(cmd|bat)$/i.test(file)) return spawn(file, args, options);
  const unsafe = args.find((arg) => !CMD_SAFE_ARG.test(arg));
  if (unsafe !== undefined || /["%]/.test(file)) {
    throw new Error(`Refusing to pass ${JSON.stringify(unsafe ?? file)} through cmd.exe to ${file}; pass the prompt on stdin or point to the .exe`);
  }
  // One command string: Node deprecates args alongside shell: true (DEP0190).
  return spawn([`"${file}"`, ...args].join(' '), { ...options, shell: true });
}

/**
 * Invoke a provider CLI. Rejects on non-zero exit or timeout; never throws
 * synchronously so callers can always rely on the promise.
 */
export function invokeProvider(adapter, prompt, { cwd, timeoutMs = 900000, signal } = {}) {
  return new Promise((resolvePromise, reject) => {
    let child;
    try {
      child = spawnCli(adapter.bin, adapter.args(prompt), {
        cwd,
        signal,
        stdio: [adapter.promptOnStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(new ProviderError(`Cannot start "${adapter.bin}": ${err.message}`, adapter.name));
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill('SIGKILL');
      reject(new ProviderError(`${adapter.name} timed out after ${timeoutMs}ms`, adapter.name));
    }, timeoutMs);

    // A long prompt can exceed the per-argument limit (128 KiB on Linux); stdin has none.
    if (adapter.promptOnStdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(prompt);
    }

    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const hint = err.code === 'ENOENT'
        ? `"${adapter.bin}" not found on PATH. Install it or set TORIS_${adapter.name.toUpperCase()}_BIN.`
        : err.message;
      reject(new ProviderError(hint, adapter.name));
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        reject(new ProviderError(
          // The reason a CLI failed is usually its last line; startup noise comes first.
          `${adapter.name} exited with code ${code}: ${stderr.trim().slice(-500) || '(no stderr)'}`,
          adapter.name,
        ));
        return;
      }
      resolvePromise({ ...adapter.parse(stdout), raw: stdout, provider: adapter.name });
    });
  });
}
