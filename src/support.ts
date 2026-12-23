import { sources } from './improve.ts';
import { verify } from 'node:crypto';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { request } from 'node:https';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkCodex, ProviderError, type Check } from './agent.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const files = [...sources, 'Start-Windows.cmd', 'Diagnose.cmd', 'Update.cmd', 'package.json', 'package-lock.json',
  'studio/app.tsx', 'studio/visuals.tsx', 'studio/studio.css', 'studio/index.html', 'tests/studio.test.ts',
  'cli.mjs', 'scripts/setup.mjs', 'tsconfig.json', 'README.md', 'LICENSE'];

export function verifiedFiles(payload: string, signature: string, cert: string) {
  if (!verify('sha256', Buffer.from(payload), cert, Buffer.from(signature, 'base64'))) {
    throw new Error('Signature verification failed.');
  }
  const data: unknown = JSON.parse(payload);
  if (!data || typeof data !== 'object' || Object.keys(data).length !== files.length) throw new Error('Package incomplete.');
  return files.map(name => {
    const value: unknown = Object.getOwnPropertyDescriptor(data, name)?.value;
    if (typeof value !== 'string' || !value) throw new Error('Missing file.');
    return { name, value };
  });
}

async function exchange(cert: string, report?: string, pairing = false) {
  const host = process.env.AGENTFABRIC_SUPPORT_IP;
  if (!host || !isIPv4(host)) throw new Error('Set AGENTFABRIC_SUPPORT_IP to a trusted support host.');
  return new Promise<{ body: string; signature: string }>((resolve, reject) => {
    const req = request({
      host, port: 8443, ca: cert, agent: false,
      path: pairing ? '/pair' : report ? '/report' : '/release', method: report ? 'POST' : 'GET',
      timeout: 10000,
    }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('error', reject);
      res.on('data', chunk => {
        body += chunk;
        if (body.length > 512000) res.destroy(new Error('Response too large.'));
      });
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('Session expired or report already received.'));
        resolve({ body, signature: String(res.headers['x-signature'] ?? '') });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end(report);
  });
}

// Only the Windows launcher opts into this short-lived support session.
export async function shareSession(code: string) {
  const cert = await readFile(join(root, 'support.pem'), 'utf8');
  await exchange(cert, code, true);
}

async function diagnose(cert: string) {
  let state: Check = { version: '?', login: 'unknown', step: 'version' };
  let result = 'OK';
  try {
    await checkCodex(next => { state = next; });
  } catch (error) {
    result = error instanceof ProviderError ? error.message.match(/\b[A-Z]\d{2}\b/)?.[0] ?? 'X01' : 'X02';
  }
  const report = JSON.stringify({ ...state, result, node: process.versions.node });
  console.log('Report:', report);
  await exchange(cert, report);
  console.log('Report received. Diagnostics complete.');
}

async function update(cert: string) {
  const { body, signature } = await exchange(cert);
  const entries = verifiedFiles(body, signature, cert);
  const changed = await Promise.all(entries.map(async ({ name, value }) =>
    await readFile(join(root, name), 'utf8') !== value));
  if (!changed.includes(true)) return console.log('Already up to date.');
  const folder = await mkdtemp(join(root, '..', 'AgentFabric-'));
  for (const dir of ['src', 'tests', 'scripts', 'studio']) await mkdir(join(folder, dir));
  for (const { name, value } of entries) await writeFile(join(folder, name), value, { flag: 'wx' });
  await writeFile(join(folder, 'support.pem'), cert, { flag: 'wx' });
  console.log('Update verified. Open Start-Windows.cmd in the new folder:', folder);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const cert = await readFile(join(root, 'support.pem'), 'utf8');
    if (process.argv[2] === 'diagnose') await diagnose(cert);
    else if (process.argv[2] === 'update') await update(cert);
  } catch {
    console.error('Operation failed. Check the network, system clock and support session.');
    process.exitCode = 1;
  }
}
