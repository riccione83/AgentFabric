import { randomBytes } from 'node:crypto';
import type { DevelopmentPlan } from './fabric.ts';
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
    throw new Error(`${command} ${args[0] === '-c' ? 'push' : args[0]} failed. Check the repository and local configuration.`);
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
  async function checkBase() {
    await clean();
    if (await git('branch', '--show-current') !== base || await git('rev-parse', 'HEAD') !== head) {
      throw new Error('Base changed. Discard the proposal and retry.');
    }
  }
  async function create() {
    await checkBase();
    await git('switch', '-c', branch, head);
  }
  return { base, head, branch, checkBase, create };
}

export async function develop(request: string, agents: Parameters<typeof improve>[2],
  status: Parameters<typeof improve>[3], cwd = root, signal?: AbortSignal) {
  const [slug, ...rest] = request.trim().split(/\s+/);
  const task = rest.join(' ');
  const { file } = parseRequest(task);
  if (agents.length < 2) throw new Error('Select two local agents for authoring and review.');
  const plan = await planBranch(slug, cwd);
  return prepare(plan, slug, file, task, agents, status, cwd, signal);
}

async function prepare(plan: Awaited<ReturnType<typeof planBranch>>, slug: string, file: string, task: string,
  agents: Parameters<typeof improve>[2], status: Parameters<typeof improve>[3], cwd: string, signal?: AbortSignal) {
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
  const title = 'Implement ' + slug.replaceAll('-', ' ');
  async function publication() {
    await verify();
    if (!commit || !tested) throw new Error('A tested local commit is required.');
    const remote = await git('remote', 'get-url', '--push', '--all', 'origin');
    const match = /^(?:https:\/\/github\.com\/|git@github\.com:)([a-zA-Z0-9_-]+\/[a-zA-Z0-9_.-]+?)(?:\.git)?$/.exec(remote);
    if (!match) throw new Error('Local commit saved. Automatic publishing requires a single GitHub origin.');
    const repo = match[1];
    // A locally stacked feature may not have its own upstream yet.
    const refs = (await git('for-each-ref', '--merged=' + plan.head, '--sort=-committerdate',
      '--format=%(refname:strip=3)', 'refs/remotes/origin/')).split('\n');
    const base = refs.includes(plan.base) ? plan.base : refs.find(ref => ref !== 'HEAD' && /^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(ref));
    if (!base) throw new Error('Local commit saved. No published base found on origin.');
    const ref = 'refs/remotes/origin/' + base;
    const tip = await git('rev-parse', ref);
    const commits = await git('log', '--oneline', tip + '..' + commit);
    const summary = repo + ' · ' + plan.branch + ' → ' + base + '\n' + commits +
      (tip !== plan.head ? '\nIncludes earlier commits from ' + plan.base + '.' : '');
    const send = async (report: (text: string) => void) => {
      await verify();
      if (tip !== await git('rev-parse', ref) || remote !== await git('remote', 'get-url', '--push', '--all', 'origin')) {
        throw new Error('Destination changed. Publishing cancelled.');
      }
      const auth = remote.startsWith('https:') ? ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential'] : [];
      await git(...auth, 'push', '--set-upstream', 'origin', plan.branch);
      pushed = true;
      report('Pushed ' + plan.branch + ' to ' + repo + '. Opening draft PR…');
      return draft(base, repo);
    };
    return { summary, send };
  }
  function draft(base: string, repo?: string) {
    return run(cwd, 'gh', ['pr', 'create', '--draft', ...(repo ? ['--repo', repo] : []),
      '--base', base, '--head', plan.branch, '--title', title,
      '--body', 'Reviewed change to ' + file + '. Local tests passed.']);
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
    if (command === '/pr' && pushed) return draft(plan.base);
    throw new Error('Unavailable at this stage. Use /test, /commit, /push and /pr in order.');
  }
  return { ...proposal, apply, action, publication, branch: plan.branch, base: plan.base };
}

export async function gitStatus(cwd = root) {
  return run(cwd, 'git', ['status', '--short', '--branch']);
}

type Session = Awaited<ReturnType<typeof develop>>;
export type Approval = (stage: 'Share source' | 'Apply & test' | 'Publish PR', detail: string) => Promise<boolean>;

export async function guidedDevelopment(plan: DevelopmentPlan, options: {
  agents: Parameters<typeof improve>[2];
  labels: string[];
  status: Parameters<typeof improve>[3];
  approve: Approval;
  report: (text: string) => void;
  applied: (session: Session) => void;
  signal: AbortSignal;
}, cwd = root) {
  const { agents, labels, status, approve, report, applied, signal } = options;
  if (agents.length < 2) throw new Error('Select two local agents for development. No source shared.');
  const slug = plan.slug + '-' + randomBytes(3).toString('hex');
  const branch = await planBranch(slug, cwd);
  signal.throwIfAborted();
  if (!await approve('Share source', plan.goal + '\n' + branch.base + ' → ' + branch.branch +
      '\nSend ' + plan.file + ' to ' + labels.join(' and ') + ' for editing and review?')) {
    return 'Cancelled. No source shared.';
  }
  signal.throwIfAborted();
  await branch.checkBase();
  const proposal = await prepare(branch, plan.slug, plan.file, plan.file + ' ' + plan.goal, agents, status, cwd, signal);
  signal.throwIfAborted();
  report(proposal.diff + '\n\nReview · ' + proposal.review);
  if (!await approve('Apply & test', 'Create ' + proposal.branch + ', apply ' + proposal.file +
      ', run local tests with the edited code and commit only if they pass?')) {
    return 'Proposal discarded. No files changed.';
  }
  signal.throwIfAborted();
  const backup = await proposal.apply(proposal.id);
  applied(proposal);
  report('Saved ' + proposal.file + '. Backup: ' + backup + '\nRunning local tests…');
  signal.throwIfAborted();
  report(await proposal.action('/test', signal));
  signal.throwIfAborted();
  const saved = await proposal.action('/commit');
  report(saved);
  signal.throwIfAborted();
  const release = await proposal.publication();
  signal.throwIfAborted();
  if (!await approve('Publish PR', release.summary + '\nPush these commits to GitHub and open a draft pull request?')) {
    return saved + '. Kept locally.';
  }
  signal.throwIfAborted();
  return 'Draft pull request · ' + await release.send(report);
}
