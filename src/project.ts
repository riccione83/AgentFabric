import { execFile } from 'node:child_process';
import { lstat, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';

const execute = promisify(execFile);
export type Project = {
  cwd: string;
  root: string;
  files: string[];
  readable: string[];
  runner: string[];
  override: string[];
  testDir: string;
};

function eligible(path: string, inspect = false) {
  return path.length <= 300 && path.split('/').every(part =>
    (inspect ? /^[\p{L}\p{N}_@][\p{L}\p{M}\p{N}_@. ()-]*$/u : /^[a-zA-Z0-9_@][a-zA-Z0-9_@. -]*$/).test(part) &&
    !(inspect && /^(?:secrets?|credentials?|private|env|site-packages)$/i.test(part)) &&
    !/^(node_modules|vendor|dist|build|coverage|target|venv|__pycache__)$/i.test(part)) &&
    !/(secret|credential|password|private[-_]?key|token|^id_rsa|^env\.|\.min\.|lock\.)/i.test(basename(path)) &&
    ((inspect && /^(README(?:\.md|\.rst)?|pyproject\.toml|requirements\.txt|package\.json|Cargo\.toml|go\.mod)$/i.test(basename(path))) ||
    /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|swift|cs|scala|php|sh|c|cc|cpp|h|hpp|m|mm|dart|lua|exs?|vue|svelte|html|css|scss|sql|r|clj|zig|hs|erl|fs|jl|pl)$/i.test(path));
}

export async function projectSource(project: Project, path: string) {
  if (!project.files.includes(path) || !eligible(path)) throw new Error('Choose a tracked source file in the current folder.');
  return readText(project, path, 128000);
}

async function readText(project: Project, path: string, limit: number) {
  const full = join(project.root, path);
  const scoped = relative(project.cwd, full);
  if (scoped === '..' || scoped.startsWith('..' + sep)) throw new Error('Outside the project.');
  const stat = await lstat(full);
  if (!stat.isFile() || stat.size > limit || await realpath(full) !== full) throw new Error('Invalid or oversized source file.');
  const text = await readFile(full, 'utf8');
  if (text.includes('\0') || text.includes('\uFFFD')) throw new Error('Expected a UTF-8 source file.');
  return text;
}

async function detect(dir: string, files: string[], infer = false) {
  const has = (name: string) => files.includes(name);
  if (has('package.json')) {
    try {
      const path = join(dir, 'package.json');
      if (await realpath(path) !== path || (await lstat(path)).size > 256000) return [];
      const manifest = JSON.parse(await readFile(path, 'utf8'));
      if (typeof manifest?.scripts?.test === 'string') {
        const manager = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lock') ? 'bun' : 'npm';
        return [manager, 'test'];
      }
    } catch { return []; }
  }
  if (has('Cargo.toml')) return ['cargo', 'test'];
  if (has('go.mod')) return ['go', 'test', './...'];
  if (has('pom.xml')) return ['mvn', 'test'];
  if (has('build.gradle') || has('build.gradle.kts')) return ['gradle', 'test'];
  if (has('pyproject.toml') || has('pytest.ini') || (infer && files.some(f => f.endsWith('.py')))) return ['python3', '-m', 'pytest'];
  if (infer && files.some(f => /\.[cm]?js$/.test(f))) return ['node', '--test'];
  return [];
}

export async function openProject(directory: string, override: string[] = []): Promise<Project> {
  const cwd = await realpath(directory);
  const git = async (...args: string[]) => (await execute('git', args, { cwd, maxBuffer: 16 * 1024 * 1024 })).stdout;
  const empty: Project = { cwd, override, root: cwd, testDir: cwd, files: [], readable: [], runner: [] };
  let root: string;
  try { root = await realpath((await git('rev-parse', '--show-toplevel')).trimEnd()); }
  catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 128)) return empty;
    // A temporary index lets Git apply nested ignore rules without touching the user's folder.
    const dir = await mkdtemp(join(tmpdir(), 'af-index-'));
    try {
      await git('init', '--bare', '--quiet', dir);
      const paths = await git('--git-dir=' + dir, '--work-tree=' + cwd, 'ls-files', '--others', '--exclude-standard', '-z');
      empty.readable = paths.split('\0').filter(path => eligible(path, true));
      return empty;
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  const prefix = relative(root, cwd).split(sep).join('/');
  if (prefix === '..' || prefix.startsWith('../') || prefix.includes(':')) return empty;
  const entries = (await git('ls-files', '--stage', '-z', '--', '.')).split('\0')
    .filter(line => /^100(?:644|755) [a-f0-9]+ 0\t/.test(line)).map(line => line.slice(line.indexOf('\t') + 1));
  const fromRoot = (path: string) => prefix ? prefix + '/' + path : path;
  const files = entries.map(fromRoot).filter(path => eligible(path));
  const others = (await git('ls-files', '--others', '--exclude-standard', '-z', '--', '.')).split('\0');
  const readable = [...new Set([...entries, ...others].map(fromRoot).filter(path => eligible(path, true)))];
  let testDir = cwd;
  let runner = override;
  while (!runner.length) {
    const paths = testDir === cwd ? entries :
      (await execute('git', ['ls-files', '-z', '--', '.'], { cwd: testDir, maxBuffer: 16 * 1024 * 1024 })).stdout.split('\0');
    runner = await detect(testDir, paths.filter(path => !path.includes('/')));
    if (runner.length || testDir === root) break;
    testDir = dirname(testDir);
  }
  if (!runner.length) { testDir = cwd; runner = await detect(cwd, entries, true); }
  return { cwd, root, files, readable, testDir, runner, override };
}

export function testPath(project: Project, file: string, suggested?: string) {
  if (!project.files.includes(file) || !eligible(file)) throw new Error('Invalid project file.');
  const ext = extname(file);
  const stem = basename(file, ext);
  const dir = dirname(file);
  const sibling = (dir === '.' ? '' : dir + '/') +
    (ext === '.py' ? 'test_' + stem + ext : ext === '.go' ? stem + '_test.go' : stem + '.test' + ext);
  const existing = project.files.filter(f => f !== file && (/(^|[./_-])(?:tests?|specs?)(?:[./_-]|$)/i.test(f) || /Test\./.test(f)));
  if (suggested && existing.includes(suggested)) return suggested;
  if (project.files.includes(sibling)) return sibling;
  return existing.find(f => extname(f) === ext && basename(f).includes(stem)) ??
    existing.find(f => extname(f) === ext) ?? sibling;
}

export const batchSize = 24;

// Rank the entire inventory before bounding the prompt. Follow-ups prefer new files.
export function rankedPaths(paths: string[], question: string, seen: Set<string>) {
  const query = question.toLowerCase();
  const words = new Set(query.match(/[\p{L}\p{N}]+/gu));
  return paths.map(path => {
    const name = basename(path).toLowerCase();
    const stem = basename(name, extname(name));
    const score = (query.includes(path.toLowerCase()) ? 200 : query.includes(name) ? 150 : 0) +
      (seen.has(path) ? 0 : 100) + (words.has(stem) ? 30 : 0) +
      (/^(readme|main|app|index|__main__|pyproject|package|requirements)$/.test(stem) ? 10 : 0);
    return { path, score };
  }).sort((a, b) => b.score - a.score).map(item => item.path);
}

export type Inspection = { files: { path: string; text: string; excerpt: boolean }[]; skipped: string[] };

export async function inspectSources(project: Project, paths: string[], signal?: AbortSignal) {
  const unique = [...new Set(paths)];
  if (!unique.length || unique.length > batchSize ||
      unique.some(path => !project.readable.includes(path) || !eligible(path, true))) throw new Error('Invalid inspection scope.');
  const files: Inspection['files'] = [];
  const skipped: string[] = [];
  let remaining = 96000;
  for (const path of unique) {
    signal?.throwIfAborted();
    try {
      const source = await readText(project, path, 1024 * 1024);
      const limit = Math.floor(remaining / (unique.length - files.length - skipped.length));
      const excerpt = source.length > limit;
      const text = excerpt ? source.slice(0, Math.floor(limit * 0.75)) + '\n…\n' + source.slice(-Math.floor(limit * 0.25)) : source;
      files.push({ path, text, excerpt });
      remaining -= text.length;
    } catch { skipped.push(path); }
  }
  signal?.throwIfAborted();
  return { files, skipped };
}

export function inspectionOptions(active: Project | undefined, question: string, inspected: Set<string>,
  signal: AbortSignal, approve: import('./developer.ts').Approval, reading: () => void, report: (text: string) => void) {
  return {
    projectFiles: active && rankedPaths(active.files, question, inspected).slice(0, 400),
    readableCount: active?.readable.length,
    mentionedFiles: active?.readable.filter(path => question.includes(path.split('/').at(-1)!)).slice(0, batchSize),
    approveWorkers: (detail: string) => approve('Share source', 'Send these files to the listed workers for analysis?\n' + detail),
    onInspect: active && (async (requested: string[]) => {
      if (!active.readable.length) throw new Error('No eligible source files in this directory. Check the folder and Git ignore rules.');
      const paths = requested.length ? requested : rankedPaths(active.readable, question, inspected).slice(0, batchSize);
      if (paths.some(path => !active.readable.includes(path))) throw new Error('File outside inspection scope.');
      const tracked = new Set(active.files);
      const list = paths.map(path => path + (tracked.has(path) ? '' : ' (read only)')).join('\n');
      if (!await approve('Read source', 'Send ' + paths.length + ' of ' + active.readable.length +
        ' candidates to Atlas (local Codex) for analysis? Large files may be excerpted.\n' + list)) return;
      signal.throwIfAborted();
      reading();
      const inspection = await inspectSources(active, paths, signal);
      if (!inspection.files.length) throw new Error('No readable files in this batch. Check file sizes and permissions.');
      for (const file of inspection.files) inspected.add(file.path);
      const excerpts = inspection.files.filter(file => file.excerpt).map(file => file.path);
      report(inspection.files.length + '/' + active.readable.length + ' files this turn' +
        (excerpts.length ? '\nExcerpts · ' + excerpts.join(', ') : '') +
        (inspection.skipped.length ? '\nSkipped · ' + inspection.skipped.join(', ') : ''));
      return inspection;
    }),
  };
}
