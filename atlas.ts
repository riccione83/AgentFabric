import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { bounded, diagnosis } from './agent.ts';
import type { Call } from './fabric.ts';

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {};
}

// One stdio server per terminal. Separate ephemeral threads keep /reset, source
// inspection and the bounded chat history under AgentFabric's control.
export async function liveAtlas(fallback: Call, model?: string) {
  let server = await start(fallback, model);
  const call: Call = async (...args) => {
    try {
      return await server.call(...args);
    } catch (error) {
      if (args[2]?.aborted) {
        await server.close();
        server = await start(fallback, model);
      }
      throw error;
    }
  };
  return { call, close: () => server.close() };
}

async function start(fallback: Call, model?: string) {
  const cwd = await mkdtemp(join(tmpdir(), 'agentfabric-atlas-'));
  const child = spawn('codex', ['app-server', '-c', 'web_search="disabled"', '-c', 'mcp_servers={}',
    ...['apps', 'plugins', 'hooks', 'shell_tool', 'unified_exec', 'multi_agent', 'multi_agent_v2', 'memories']
      .flatMap(feature => ['-c', 'features.' + feature + '=false'])], { cwd, stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let closed = false, id = 0;
  function stop() {
    if (closed) return;
    closed = true;
    child.stdin.end();
    child.kill();
    const timer = setTimeout(() => child.kill('SIGKILL'), 2000).unref();
    child.once('close', () => clearTimeout(timer));
  }
  child.on('error', stop);
  child.stdin.on('error', stop);
  const exited = new Promise<void>(resolve => child.once('close', () => { closed = true; resolve(); }));
  function send(message: object) {
    child.stdin.write(JSON.stringify(message) + '\n');
  }
  async function next() {
    while (!closed) {
      const line = await lines.next();
      if (line.done || line.value.length > 2_000_000) break;
      const event = record(JSON.parse(line.value));
      if (event.method && event.id != null) {
        send({ id: event.id, error: { code: -32601, message: 'Unsupported request' } });
      } else return event;
    }
    throw new Error('Atlas disconnected.');
  }
  async function request(method: string, params: object) {
    send({ id: ++id, method, params });
    while (true) {
      const event = await next();
      if (event.id !== id) continue;
      if (event.error) throw new Error(diagnosis(JSON.stringify(event.error)));
      return record(event.result);
    }
  }
  const startup = setTimeout(stop, 8000);
  const ready = request('initialize', { clientInfo: { name: 'agentfabric', version: '1' } })
    .then(() => send({ method: 'initialized' })).catch(stop).finally(() => clearTimeout(startup));

  // The terminal serializes calls. Never replay a submitted turn after a failure.
  const call: Call = async (prompt, feedback, signal, preview) => {
    signal?.throwIfAborted();
    if (closed) return fallback(prompt, feedback, signal);
    let submitted = false;
    const deadline = AbortSignal.timeout(300_000);
    const cancel = signal ? AbortSignal.any([signal, deadline]) : deadline;
    cancel.addEventListener('abort', stop, { once: true });
    try {
      await ready;
      if (closed) throw new Error('Unavailable');
      const result = await request('thread/start', { cwd, model, ephemeral: true, sandbox: 'read-only',
        approvalPolicy: 'never', baseInstructions: 'You are Atlas. Respond only as requested. Never use tools.' });
      const threadId = record(result.thread).id;
      if (typeof threadId !== 'string') throw new Error('Missing thread');
      cancel.throwIfAborted();
      submitted = true;
      send({ id: ++id, method: 'turn/start', params: { threadId, effort: 'low', input: [{ type: 'text', text: prompt }] } });
      let text = '', itemId: unknown;
      while (true) {
        const event = await next();
        if (event.id === id && event.error) throw new Error(diagnosis(JSON.stringify(event.error)));
        const data = record(event.params);
        cancel.throwIfAborted();
        if (data.threadId !== threadId) continue;
        if (event.method === 'item/agentMessage/delta' && typeof data.delta === 'string') {
          if (itemId !== data.itemId) text = '';
          itemId = data.itemId;
          text += data.delta;
          if (text.length > 32000) throw new Error('Atlas answer too long.');
          preview?.(text);
        } else if (event.method === 'item/completed') {
          const item = record(data.item);
          if (item.type === 'agentMessage' && typeof item.text === 'string') text = item.text;
        } else if (event.method === 'turn/completed') {
          const turn = record(data.turn);
          if (turn.status !== 'completed') throw new Error(diagnosis(JSON.stringify(turn.error ?? {})));
          send({ id: ++id, method: 'thread/unsubscribe', params: { threadId } });
          return bounded(text, 32000);
        }
      }
    } catch (error) {
      stop();
      cancel.throwIfAborted();
      if (!submitted) return fallback(prompt, feedback, signal);
      if (error instanceof SyntaxError) throw new Error('Invalid Atlas event.');
      throw error;
    } finally {
      cancel.removeEventListener('abort', stop);
    }
  };
  return { call, async close() {
    stop();
    await exited;
    await rm(cwd, { recursive: true, force: true, maxRetries: 3 });
  } };
}
