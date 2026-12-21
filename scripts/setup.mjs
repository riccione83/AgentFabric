import { mkdir, readlink, symlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const bin = join(homedir(), '.local', 'bin');
const path = join(bin, 'agentfabric');
const target = fileURLToPath(new URL('../cli.mjs', import.meta.url));
await mkdir(bin, { recursive: true });
try {
  await symlink(target, path);
} catch (error) {
  if (error.code !== 'EEXIST' || await readlink(path).catch(() => '') !== target) {
    throw new Error('Cannot create ' + path + '. Existing commands are never overwritten.', { cause: error });
  }
}
console.log('Installed ' + path);
if (!process.env.PATH?.split(delimiter).includes(bin)) console.log('Add ~/.local/bin to your PATH to use agentfabric.');
