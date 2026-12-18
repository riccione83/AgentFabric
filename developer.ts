import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { improve, parseRequest } from './improve.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
const execute = promisify(execFile);

async function run(cwd: string, command: string, args: string[], signal?: AbortSignal) {
  try {
    const result = execute(command, args, {
      cwd, signal, timeout: 90_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GH_PROMPT_DISABLED: '1' },
    });
    result.child.stdin?.end();
    return (await result).stdout.trimEnd();
  } catch {
    signal?.throwIfAborted();
    if (command === process.execPath) throw new Error('Local tests failed or timed out. Run npm test to inspect failures.');
    throw new Error(`${command} ${args[0]} failed. Check the repository and local configuration.`);
  }
}

export async function planBranch(slug: string, cwd = root) {
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(slug) || slug.length > 60) {
    throw new Error('Use a short lowercase branch name such as agent-radar.');
  }
  const branch = 'feature/' + slug;
  const git = (...args: string[]) => run(cwd, 'git', args);
  async function clean() {
    if (await git('rev-parse', '--show-prefix') || await git('status', '--porcelain')) {
      throw new Error('Developer mode requires a clean Git repository at the project root.');
    }
  }
  await clean();
  const base = await git('branch', '--show-current');
  const head = await git('rev-parse', 'HEAD');
  if (!base || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(base)) throw new Error('Check out a named base branch first.');
  if (await git('branch', '--all', '--list', branch, 'remotes/origin/' + branch)) {
    throw new Error('Branch already exists. Choose another name.');
  }
  async function create() {
    await clean();
    if (await git('branch', '--show-current') !== base || await git('rev-parse', 'HEAD') !== head) {
      throw new Error('Base changed. Discard the proposal and retry.');
    }
    await git('switch', '-c', branch, head);
  }
  return { base, head, branch, create };
}

export async function develop(request: string, agents: Parameters<typeof improve>[2],
  status: Parameters<typeof improve>[3], cwd = root, signal?: AbortSignal) {
  const [slug, ...rest] = request.trim().split(/\s+/);
  const task = rest.join(' ');
  const { file } = parseRequest(task);
  if (agents.length < 2) throw new Error('Select two local agents for authoring and review.');
  const plan = await planBranch(slug, cwd);
  const git = (...args: string[]) => run(cwd, 'git', args);
  await git('ls-files', '--error-unmatch', '--', file);
  const proposal = await improve(task, '', agents, status, cwd, signal);
  let applied = false, tested = false, pushed = false, commit = '';
  async function verify() {
    if (!applied || await git('branch', '--show-current') !== plan.branch ||
        await git('rev-parse', 'HEAD') !== (commit || plan.head) ||
        await git('status', '--porcelain') !== (commit ? '' : ' M ' + file) ||
        await readFile(join(cwd, file), 'utf8') !== proposal.result) {
      throw new Error('Branch or files changed. Inspect Git status before continuing.');
    }
  }
  async function apply(code: string) {
    if (code !== proposal.id) throw new Error('Invalid confirmation code.');
    await plan.create();
    const backup = await proposal.apply(code);
    applied = true;
    return backup;
  }
  async function action(command: string, stop?: AbortSignal) {
    await verify();
    if (command === '/test') {
      tested = false;
      await run(cwd, process.execPath, ['--test', 'test.ts'], stop);
      await verify();
      tested = true;
      return 'Local tests passed.';
    }
    if (command === '/rollback' && !commit) {
      await git('restore', '--worktree', '--', file);
      applied = false;
      return 'Restored ' + file + '. The branch is still checked out.';
    }
    const title = 'Implement ' + slug.replaceAll('-', ' ');
    if (command === '/commit' && !commit) {
      if (!tested) throw new Error('Run /test before committing.');
      await git('commit', '--only', '-m', title, '--', file);
      commit = await git('rev-parse', 'HEAD');
      return 'Committed ' + commit.slice(0, 8) + ' on ' + plan.branch;
    }
    if (command === '/push' && commit) {
      await git('push', '--set-upstream', 'origin', plan.branch);
      pushed = true;
      return 'Pushed ' + plan.branch + ' to origin.';
    }
    if (command === '/pr' && pushed) {
      return run(cwd, 'gh', ['pr', 'create', '--draft', '--base', plan.base, '--head', plan.branch,
        '--title', title, '--body', 'Reviewed change to ' + file + '. Local tests passed.']);
    }
    throw new Error('Unavailable at this stage. Use /test, /commit, /push and /pr in order.');
  }
  return { ...proposal, apply, action, branch: plan.branch, base: plan.base };
}

export async function gitStatus(cwd = root) {
  return run(cwd, 'git', ['status', '--short', '--branch']);
}
