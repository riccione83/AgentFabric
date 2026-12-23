import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { bounded, probe } from './agent.ts';
import { liveAtlas } from './atlas.ts';
import { guidedDevelopment, type Approval } from './developer.ts';
import { discover, type NodeInfo } from './discovery.ts';
import { orchestrate, type Call, type Update } from './fabric.ts';
import { sources } from './improve.ts';
import { endpoint, pair, pairRemote } from './lan.ts';
import { inspectionOptions, openProject } from './project.ts';
import type { Member } from './tui.ts';

const assets = new URL('../studio/', import.meta.url);
async function bundle() {
  const result = await build({
    entryPoints: [fileURLToPath(new URL('app.tsx', assets))],
    bundle: true,
    write: false,
    minify: true,
    jsx: 'automatic',
    target: 'es2022',
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  return new Map([
    ['/', { mime: 'text/html', body: await readFile(new URL('index.html', assets), 'utf8') }],
    ['/studio.js', { mime: 'text/javascript', body: result.outputFiles[0].text }],
    ['/studio.css', { mime: 'text/css', body: await readFile(new URL('studio.css', assets), 'utf8') }],
  ]);
}

async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 80000) throw new Error('Request too large.');
    chunks.push(chunk);
  }
  const data: unknown = JSON.parse(Buffer.concat(chunks).toString());
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid request.');
  return data as Record<string, unknown>;
}

type Active = { id: string; stop: AbortController; pending?: { id: string; decide: (ok: boolean) => void } };

export async function startStudio(atlas: Call, members: Member[], model?: string, self = false, port = 7480) {
  const files = await bundle();
  const key = randomBytes(32).toString('hex');
  let initial = await openProject(process.cwd());
  const links = new Map<string, Awaited<ReturnType<typeof pair>>>();
  const seen = new Map<string, Set<string>>();
  let nodes: NodeInfo[] = [],
    active: Active | undefined;
  let origin = '';
  const info = () => ({
    project: basename(initial.cwd),
    directory: initial.cwd,
    count: initial.readable.length,
    model: model ?? 'Codex',
    members: members.map((m) => ({ label: m.label, online: m.connected?.() ?? true })),
  });

  async function route(req: IncomingMessage, res: ServerResponse) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; img-src 'self' data:",
    );
    const url = req.url ?? '';
    const fail = (status: number, message: string) => res.writeHead(status).end(message);
    if ('http://' + req.headers.host !== origin) return fail(403, 'Invalid host.');
    const asset = files.get(url);
    if (req.method === 'GET' && asset)
      return res.writeHead(200, { 'Content-Type': asset.mime + '; charset=utf-8' }).end(asset.body);
    if (
      req.method !== 'POST' ||
      req.headers.origin !== origin ||
      req.headers.authorization !== 'Bearer ' + key ||
      req.headers['content-type'] !== 'application/json'
    )
      return fail(403, 'Open Studio using the link from AgentFabric.');
    const data = await body(req);
    const json = (value: unknown) =>
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (url === '/info') return json(info());
    if (url === '/stop' || url === '/decide') {
      if (!active || data.turn !== active.id) return fail(409, 'Turn ended.');
      if (url === '/stop') active.stop.abort();
      else if (active.pending && data.id === active.pending.id && typeof data.ok === 'boolean')
        active.pending.decide(data.ok);
      else return fail(409, 'Approval expired.');
      return json({});
    }
    if (active) return fail(409, 'Atlas is busy.');
    if (url === '/scan') {
      nodes = await discover();
      return json(nodes);
    }
    if (url === '/connect') {
      const node = nodes.find((n) => n.ip === data.ip);
      const address = typeof data.address === 'string' ? endpoint(data.address) : undefined;
      if (!address && !node) return fail(400, 'Select a node.');
      const host = address ? address.ip + ':' + address.port : node!.ip;
      if (links.get(host)?.connected() || links.size >= 16)
        return fail(409, 'Already connected or node limit reached.');
      if (typeof data.secret !== 'string') return fail(400, 'Missing password.');
      const link = address ? await pairRemote(host, data.secret) : await pair(host, data.secret, node!.slots);
      if (links.get(host)?.connected() || res.destroyed) {
        link.close();
        return fail(409, 'Connection cancelled.');
      }
      links.set(host, link);
      for (let i = 0; i < link.slots; i++) {
        const label = 'codex@' + host + ' #' + (i + 1);
        const member = {
          label,
          execute: link.worker(i),
          connected: link.connected,
          largeTasks: link.largeTasks,
        };
        const index = members.findIndex((m) => m.label === label);
        if (index < 0) members.push(member);
        else members[index] = member;
      }
      return json(info());
    }
    if (url !== '/chat') return fail(404, 'Not found.');
    const question = bounded(data.question, 4000);
    const history = typeof data.history === 'string' ? data.history.slice(-8000) : '';
    const chat = bounded(data.chat, 64);
    const ids: unknown = data.team;
    if (
      !Array.isArray(ids) ||
      ids.length > 4 ||
      new Set(ids).size !== ids.length ||
      !ids.every((i) => Number.isInteger(i) && members[i] && members[i].connected?.() !== false)
    )
      return fail(400, 'Invalid team.');
    const team = ids.map((i: number) => members[i]);
    const run: Active = { id: randomUUID(), stop: new AbortController() };
    active = run;
    const { signal } = run.stop;
    res.on('close', () => {
      if (!res.writableEnded) run.stop.abort();
    });
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    const send = (event: object) => {
      if (!res.destroyed && !signal.aborted) res.write(JSON.stringify(event) + '\n');
    };
    send({ turn: run.id });
    const approve: Approval = (stage, text) =>
      new Promise((resolve) => {
        if (signal.aborted) return resolve(false);
        const id = randomUUID();
        const cancel = () => decide(false);
        const decide = (ok: boolean) => {
          signal.removeEventListener('abort', cancel);
          run.pending = undefined;
          resolve(ok);
        };
        run.pending = { id, decide };
        signal.addEventListener('abort', cancel, { once: true });
        send({ approval: { id, stage, text } });
      });
    const update: Update = (index, phase, name, task, answer) => send({ index, phase, name, task, answer });
    const report = (text: string) => send({ report: text });
    try {
      const project = await openProject(initial.cwd);
      if (project.root !== initial.root) throw new Error('Workspace changed. Restart Studio.');
      initial = project;
      if (!seen.has(chat)) {
        if (seen.size >= 100) seen.delete(seen.keys().next().value!);
        seen.set(chat, new Set());
      }
      const editors = team.flatMap((m, i) =>
        m.edit ? [{ call: m.edit, label: m.label, index: i + 1 }] : [],
      );
      const result = await orchestrate(
        question,
        atlas,
        team.map((m) => m.execute),
        update,
        {
          labels: team.map((m) => m.label),
          history,
          signal,
          markdown: true,
          preview: (preview) => send({ preview }),
          ...inspectionOptions(
            project,
            question,
            seen.get(chat)!,
            signal,
            approve,
            () => send({ phase: 'reading', index: 0 }),
            report,
          ),
          largeTasks: team.map((m) => !!m.edit || !!m.largeTasks),
          onDevelopment: async (plan) =>
            guidedDevelopment(plan, {
              agents: editors.map((e) => e.call),
              labels: editors.map((e) => e.label),
              signal,
              approve,
              report,
              project: self && sources.includes(plan.file) ? undefined : project,
              status: (phase) => {
                send({ index: 0, phase });
                if (phase === 'checking') update(editors[0].index, 'completed');
                else
                  update(
                    editors[phase === 'writing' ? 0 : 1].index,
                    'working',
                    phase === 'writing' ? 'Author' : 'Reviewer',
                    plan.goal,
                  );
              },
              applied: () => report('Changes applied. Running local tests…'),
            }),
        },
      );
      send({ result });
    } catch (error) {
      if (!signal.aborted) send({ error: error instanceof Error ? error.message : 'Turn failed.' });
    } finally {
      active = undefined;
      res.end();
    }
  }
  const server = createServer((req, res) => {
    void route(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(400);
      res.end('Request failed. Check your input or connection.');
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Cannot start Studio.');
  origin = 'http://127.0.0.1:' + address.port;
  return {
    origin,
    key,
    close() {
      active?.stop.abort();
      for (const link of links.values()) link.close();
      server.close();
      server.closeAllConnections();
    },
  };
}

export async function launchStudio(
  fallback: Call,
  model: string | undefined,
  local: (spec: string) => Member[],
  self: boolean,
) {
  await probe('codex');
  const team = local('codex');
  if (
    await probe('claude').then(
      () => true,
      () => false,
    )
  )
    team.push(...local('claude'));
  const session = await liveAtlas(fallback, model);
  try {
    const studio = await startStudio(session.call, team, model, self);
    const url = studio.origin + '/#' + studio.key;
    console.error('AgentFabric Studio · ' + studio.origin + ' · Ctrl+C to stop');
    const command =
      process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'rundll32.exe' : 'xdg-open';
    const open = () =>
      execFile(
        command,
        process.platform === 'win32' ? ['url.dll,FileProtocolHandler', url] : [url],
        (error) => {
          if (error) console.error('Open this private link in a local browser: ' + url);
        },
      );
    open();
    if (process.stdin.isTTY) {
      console.error('Press Enter to reopen Studio in the browser.');
      process.stdin.on('data', open);
    }
    await new Promise<void>((resolve) => {
      process.once('SIGINT', resolve);
      process.once('SIGTERM', resolve);
    });
    process.stdin.off('data', open);
    process.stdin.pause();
    studio.close();
  } finally {
    await session.close();
  }
}
