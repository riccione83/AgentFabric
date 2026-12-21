import { execFile } from 'node:child_process';
import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);

export type ProcessEvent = 'started' | 'output';
export type ProcessFeedback = (phase: ProcessEvent) => void;

export class ProviderError extends Error {}

// Prefer the failed turn over unrelated startup warnings. Never print provider output.
export function diagnosis(stderr: string, stdout = '') {
  let message = stderr;
  for (const line of stdout.split('\n').reverse()) {
    if (!line.startsWith('{')) continue;
    try {
      const event: unknown = JSON.parse(line);
      if (event && typeof event === 'object' && 'type' in event && event.type === 'turn.failed' &&
          'error' in event && event.error && typeof event.error === 'object' &&
          'message' in event.error && typeof event.error.message === 'string') {
        message = event.error.message;
        break;
      }
    } catch { /* Ignore non-JSON output. */ }
  }
  if (/unexpected argument|unrecognized option|unknown option/i.test(message)) return 'C01 Unsupported CLI option.';
  if (/usage limit|quota exceeded|rate limit|too many requests|status 429|insufficient_quota/i.test(message)) return 'Q01 Usage limit reached.';
  if (/model .*not supported|model .*does not exist|model_not_found/i.test(message)) return 'M01 Model unavailable for this account.';
  if (/sandbox setup failed|windows sandbox.*failed|failed to initialize sandbox/i.test(message)) return 'S01 Windows sandbox initialization failed.';
  if (/permission denied|access is denied|os error 5\b/i.test(message)) return 'S02 System access denied.';
  if (/invalid configuration|error loading config|failed to load config/i.test(message)) return 'C02 Invalid CLI configuration.';
  if (/connection refused|network is unreachable|error sending request|certificate verify failed|dns error|failed to lookup address/i.test(message)) return 'N01 Provider network error.';
  if (/not logged in/i.test(message)) return 'A01 No active Codex session.';
  if (/refresh_token_reused|refresh token .*already been used/i.test(message)) return 'A02 Refresh token already used.';
  if (/invalid_api_key|incorrect api key/i.test(message)) return 'A03 API key rejected.';
  if (/token (has )?expired|failed to refresh (the |your )?(access )?token|invalid_grant/i.test(message)) return 'A04 Token expired or refresh failed.';
  if (/\b403\b|forbidden/i.test(message)) return 'A05 Access denied (403).';
  if (/\b401\b|\bunauthorized\b/i.test(message)) return 'A06 Authentication failed.';
  if (/failed to refresh .*model/i.test(message)) return 'M02 Model refresh warning. Final cause unknown.';
  return 'X00 Unknown CLI error.';
}

export function bounded(value: unknown, limit: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    throw new Error('Empty or oversized text.');
  }
  return value.trim();
}

const providerTimeout = 300_000;
export const workerTimeout = providerTimeout + 30_000;

export async function run(command: string, args: string[], input: string, timeout = providerTimeout, mode: 'text' | 'login' | 'check' = 'text', feedback?: ProcessFeedback, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const cwd = await mkdtemp(join(tmpdir(), 'agentfabric-'));
  let timeoutError: ProviderError | undefined;
  const invoke = (binary: string) => {
    signal?.throwIfAborted();
    const result = execute(binary, args, { cwd, maxBuffer: 512 * 1024 });
    // On Windows codex.js starts a native child. Stop its tree, not unrelated CLI sessions.
    const abort = () => {
      const child = result.child;
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      if (process.platform === 'win32') {
        execFile('taskkill.exe', ['/pid', String(child.pid), '/t', '/f'], { timeout: 5000 }, error => {
          if (error) child.kill();
        });
      } else {
        child.kill('SIGTERM');
        const force = setTimeout(() => child.kill('SIGKILL'), 2000).unref();
        child.once('close', () => clearTimeout(force));
      }
    };
    const deadline = setTimeout(() => {
      timeoutError = new ProviderError(`${label} · timeout after ${timeout / 1000} s.`);
      abort();
    }, timeout).unref();
    signal?.addEventListener('abort', abort, { once: true });
    result.child.once('close', () => {
      clearTimeout(deadline);
      signal?.removeEventListener('abort', abort);
    });
    if (feedback) {
      result.child.once('spawn', () => feedback('started'));
      result.child.stdout?.once('data', () => feedback('output'));
    }
    const stdin = result.child.stdin!;
    stdin.on('error', () => result.child.kill());
    stdin.end(input);
    return result;
  };

  const label = args[0] && basename(args[0]) === 'codex.js' ? 'codex' : basename(command);
  try {
    const { stdout, stderr } = await invoke(command).catch((error: NodeJS.ErrnoException) => {
      // The desktop app adds its bundled CLI to PATH only in its own sessions.
      if (command === 'codex' && process.platform === 'darwin' && error.code === 'ENOENT') {
        return invoke('/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex');
      }
      throw error;
    });
    signal?.throwIfAborted();
    if (timeoutError) throw timeoutError;
    if (mode === 'login') {
      const status = stderr + stdout;
      if (/logged in using chatgpt/i.test(status)) return 'ChatGPT';
      if (/logged in using an api key/i.test(status)) return 'API';
      return 'available';
    }
    if (mode === 'check') {
      const completed = stdout.split('\n').some(line => {
        try {
          const event: unknown = JSON.parse(line);
          return event && typeof event === 'object' && 'type' in event && event.type === 'turn.completed';
        } catch { return false; }
      });
      if (!completed) throw new ProviderError(diagnosis(stderr, stdout));
      return 'OK';
    }
    return bounded(stdout, 32000);
  } catch (error) {
    signal?.throwIfAborted();
    if (timeoutError) throw timeoutError;
    if (!(error instanceof Error) || !('code' in error)) throw error;
    if (error.code === 'ENOENT') throw new ProviderError(`${label} not found. Check installation and PATH.`);
    if (error.code === 'EACCES') throw new ProviderError(`${label} is not executable. Check permissions.`);
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw new ProviderError(`${label} exceeded the output limit.`);
    if ('killed' in error && error.killed) throw new ProviderError(`${label} interrupted.`);
    const status = typeof error.code === 'number' ? ` (exit ${error.code})` : '';
    const stderr = 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '';
    const stdout = 'stdout' in error && typeof error.stdout === 'string' ? error.stdout : '';
    throw new ProviderError(`${label} failed${status}. ${diagnosis(stderr, stdout)}`);
  } finally {
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  }
}

// Use the bundled CLI's default model without changing the user's global config.
export function isolatedArgs(args: string[]) {
  if (args[0] !== 'exec' || args.includes('--help')) return args;
  return ['exec', '--ignore-user-config', ...args.slice(1)];
}

async function codex(args: string[], input: string, mode: 'text' | 'login' | 'check' = 'text', feedback?: ProcessFeedback, signal?: AbortSignal) {
  if (process.platform === 'win32') {
    const isolated = fileURLToPath(new URL('../.codex-cli/node_modules/@openai/codex/bin/codex.js', import.meta.url));
    if (await access(isolated).then(() => true, () => false)) {
      return run(process.execPath, [isolated, ...isolatedArgs(args)], input, providerTimeout, mode, feedback, signal);
    }
  }
  if (process.platform === 'win32' && process.env.APPDATA) {
    // npm on Windows usually installs a .cmd wrapper. Run the JS entry without a shell.
    const cli = join(process.env.APPDATA, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
    if (await access(cli).then(() => true, () => false)) return run(process.execPath, [cli, ...args], input, providerTimeout, mode, feedback, signal);
  }
  return run('codex', args, input, providerTimeout, mode, feedback, signal);
}

export async function probe(provider: 'codex' | 'claude') {
  if (provider === 'claude') return run('claude', ['--version'], '');
  return codex(['exec', '--help'], '');
}

export function execArgs(model?: string) {
  if (model !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(model)) throw new Error('Invalid Atlas model.');
  return ['exec', '--ephemeral', ...(process.platform === 'win32' ? [] : ['--ignore-user-config']),
    '--skip-git-repo-check', '--sandbox', 'read-only', '--color', 'never', ...(model ? ['--model', model] : [])];
}

export type Check = { version: string; login: string; step: 'version' | 'login' | 'request' };

export async function checkCodex(progress?: (check: Check) => void) {
  progress?.({ version: '?', login: 'unknown', step: 'version' });
  const version = (await codex(['--version'], '')).match(/\d+\.\d+\.\d+/)?.[0] ?? '?';
  console.error(`Codex ${version} · Node ${process.version}`);
  progress?.({ version, login: 'unknown', step: 'login' });
  const login = await codex(['login', 'status'], '', 'login');
  progress?.({ version, login, step: 'request' });
  console.error(`Local credentials: ${login}. Testing request…`);
  await codex([...execArgs(), '--json', '-'], 'Reply only with OK. Do not use tools.', 'check');
}

export function coordinator(model?: string) {
  const args = [...execArgs(model), '-'];
  return (prompt: string, feedback?: ProcessFeedback, signal?: AbortSignal) => codex(args, prompt, 'text', feedback, signal);
}

export function agent(provider: string, prompt: string, feedback?: ProcessFeedback, signal?: AbortSignal) {
  if (provider === 'codex') return codex([...execArgs(), '-'], prompt, 'text', feedback, signal);
  if (provider === 'claude') {
    return run('claude', ['-p', '--safe-mode', '--strict-mcp-config', '--no-session-persistence',
      '--output-format', 'text', '--tools', ''], prompt, providerTimeout, 'text', feedback, signal);
  }
  throw new Error('Supported providers: codex, claude.');
}

export function collaborate(task: string, provider: string, feedback?: ProcessFeedback, signal?: AbortSignal) {
  return agent(provider,
    'You work for Atlas. Reply in plain text. Do not use tools or files.\n' + task, feedback, signal);
}
