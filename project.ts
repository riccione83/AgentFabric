import { execFile } from 'node:child_process';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, extname, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
export type Project = {
  cwd: string;
  root: string;
  files: string[];
  runner: string[];
  override: string[];
  testDir: string;
};

function eligible(path: string) {
  return path.length <= 300 && path.split('/').every(part =>
    /^[a-zA-Z0-9_@][a-zA-Z0-9_@. -]*$/.test(part) &&
    !/^(node_modules|vendor|dist|build|coverage|target|venv|__pycache__)$/i.test(part)) &&
    !/(secret|credential|password|private[-_]?key|token|^id_rsa|^env\.|\.min\.|lock\.)/i.test(basename(path)) &&
    /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|swift|cs|scala|php|sh|c|cc|cpp|h|hpp|m|mm|dart|lua|exs?|vue|svelte|html|css|scss|sql|r|clj|zig|hs|erl|fs|jl|pl)$/i.test(path);
}

export async function projectSource(project: Project, path: string) {
  if (!project.files.includes(path) || !eligible(path)) throw new Error('Choose a tracked source file in the current folder.');
  const full = join(project.root, path);
  const stat = await lstat(full);
  if (!stat.isFile() || stat.size > 128000 || await realpath(full) !== full) throw new Error('Invalid or oversized source file.');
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
  const empty = { cwd, override, root: cwd, testDir: cwd, files: [], runner: [] };
  let root: string;
  try { root = await realpath((await git('rev-parse', '--show-toplevel')).trimEnd()); }
  catch { return empty; }
  const prefix = relative(root, cwd).split(sep).join('/');
  if (prefix === '..' || prefix.startsWith('../') || prefix.includes(':')) return empty;
  const entries = (await git('ls-files', '--stage', '-z', '--', '.')).split('\0')
    .filter(line => /^100(?:644|755) [a-f0-9]+ 0\t/.test(line)).map(line => line.slice(line.indexOf('\t') + 1));
  const files = entries.map(path => prefix ? prefix + '/' + path : path).filter(eligible);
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
  return { cwd, root, files, testDir, runner, override };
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
