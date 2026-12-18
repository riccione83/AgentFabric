import { randomBytes } from 'node:crypto';
import { readFile, unlink } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { connect, createServer, type TLSSocket } from 'node:tls';
import { bounded, workerTimeout, ProviderError, type ProcessFeedback, type ProcessEvent } from './agent.ts';

const options = {
  minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2', ciphers: 'DHE-PSK-AES128-GCM-SHA256',
} as const;

export function local(ip: string) {
  return isIPv4(ip) && /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
}

export type Signal = 'received' | ProcessEvent | 'heartbeat';
type Call = (task: string, feedback?: (event: Signal) => void, signal?: AbortSignal) => Promise<string>;

// One JSON line per request or response. Reject oversized or incomplete frames.
function receive(socket: TLSSocket, limit: number, handle: (id: number, frame: object) => void) {
  let buffer = '';
  socket.setEncoding('utf8');
  socket.setTimeout(30 * 60_000, () => socket.destroy());
  socket.on('error', () => socket.destroy());
  socket.on('data', (chunk: string) => {
    try {
      buffer += chunk;
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      if (buffer.length > limit) throw new Error();
      for (const line of lines) {
        if (line.length > limit) throw new Error();
        const frame: unknown = JSON.parse(line);
        if (!frame || typeof frame !== 'object' || !('id' in frame) ||
            typeof frame.id !== 'number' || !Number.isInteger(frame.id) || frame.id < 0 || frame.id > 3) {
          throw new Error();
        }
        handle(frame.id, frame);
      }
    } catch {
      socket.destroy();
    }
  });
}

export function serve(ip: string, slots: number, execute: (task: string, feedback?: ProcessFeedback, signal?: AbortSignal) => Promise<string>, port = 7482, interval = 3000) {
  if (!local(ip) || !Number.isInteger(slots) || slots < 1 || slots > 4) throw new Error('Invalid node.');
  const key = randomBytes(16);
  const server = createServer({
    ...options, dhparam: 'auto', handshakeTimeout: 5000,
    pskCallback: (_, id) => id === 'fabric' ? key : null,
  });
  server.maxConnections = 8;
  const ready = new Promise<number>((resolve, reject) => {
    server.on('error', () => reject(new Error('Cannot bind the LAN port.')));
    server.listen(port, ip, () => {
      const address = server.address();
      if (address && typeof address !== 'string') resolve(address.port);
    });
  });
  let taken = false;
  const closed = new Promise<void>(resolve => {
    server.on('secureConnection', socket => {
      if (taken) return socket.destroy();
      taken = true;
      server.close();
      socket.once('close', resolve);
      const active = new Map<number, AbortController>();
      socket.once('close', () => {
        for (const task of active.values()) task.abort();
      });
      receive(socket, 40000, (id, frame) => {
        if ('cancel' in frame && frame.cancel === true && !('task' in frame)) {
          active.get(id)?.abort();
          return;
        }
        if (id >= slots || active.has(id) || !('task' in frame)) throw new Error();
        const task = bounded(frame.task, 6000);
        const controller = new AbortController();
        active.set(id, controller);
        console.error(`Codex #${id + 1} · starting`);
        // Preserve the original wire values for already deployed workers and controllers.
        const send = (event: Signal) => {
          const signal = event === 'received' ? 'ricevuto' : event === 'started' ? 'avviato' : event;
          if (!socket.destroyed && !socket.writableNeedDrain) socket.write(JSON.stringify({ id, signal }) + '\n');
        };
        const live = 'feedback' in frame && frame.feedback === true;
        if (live) send('received');
        const timer = live ? setInterval(() => send('heartbeat'), interval) : undefined;
        const stop = () => clearInterval(timer);
        socket.once('close', stop);
        void Promise.resolve().then(() => execute(task, live ? send : undefined, controller.signal)).then(answer => {
          controller.signal.throwIfAborted();
          socket.write(JSON.stringify({ id, answer: bounded(answer, 32000) }) + '\n');
          console.error(`Codex #${id + 1} · completed`);
        }).catch(error => {
          if (controller.signal.aborted) {
            console.error(`Codex #${id + 1} · stopped`);
            if (!socket.destroyed) socket.write(JSON.stringify({ id, cancelled: true }) + '\n');
            return;
          }
          const reason = error instanceof ProviderError ? error.message : 'Local worker error.';
          console.error(`Codex #${id + 1} · ${reason}`);
          socket.write(JSON.stringify({ id, failed: true }) + '\n');
        }).finally(() => {
          stop();
          socket.off('close', stop);
          active.delete(id);
        });
      });
      socket.write(JSON.stringify({ id: 0, slots, feedback: true, cancel: true }) + '\n');
    });
  });
  return { ready, closed, code: key.toString('base64url'), available: () => !taken, close: () => server.close() };
}

export async function pair(ip: string, code: string, slots: number, port = 7482) {
  if (!local(ip) || !/^[\w-]{22}$/.test(code) || !Number.isInteger(slots) || slots < 1 || slots > 4) {
    throw new Error('Invalid IP address, key or slot count.');
  }
  const socket = connect({
    ...options, host: ip, port,
    pskCallback: () => ({ identity: 'fabric', psk: Buffer.from(code, 'base64url') }),
    // Only the authenticated DHE-PSK cipher is allowed, without X.509 certificates.
    checkServerIdentity: () => undefined,
  });
  let live = false, canCancel = false;
  const pending = new Map<number, { feedback?: (event: Signal) => void; resolve: (value: string) => void; reject: (error: Error) => void }>();
  const timer = setTimeout(() => socket.destroy(), 10000);
  await new Promise<void>((resolve, reject) => {
    let confirmed = false;
    socket.on('close', () => {
      reject(new Error('Pairing failed. Check the key, firewall and node.'));
      for (const entry of pending.values()) entry.reject(new Error('Worker disconnected.'));
      pending.clear();
    });
    receive(socket, 200000, (id, frame) => {
      if (!confirmed) {
        if (!('slots' in frame) || frame.slots !== slots) throw new Error();
        canCancel = 'cancel' in frame && frame.cancel === true;
        live = 'feedback' in frame && frame.feedback === true;
        confirmed = true;
        return resolve();
      }
      const entry = pending.get(id);
      if (!entry) throw new Error();
      if ('signal' in frame) {
        const signal = frame.signal === 'ricevuto' ? 'received' : frame.signal === 'avviato' ? 'started' : frame.signal;
        if (!live || !entry.feedback || 'answer' in frame || 'failed' in frame ||
            (signal !== 'received' && signal !== 'started' && signal !== 'output' && signal !== 'heartbeat')) {
          throw new Error();
        }
        return entry.feedback(signal);
      }
      if ('cancelled' in frame && frame.cancelled === true) entry.reject(new Error('Worker stopped.'));
      else if ('answer' in frame) entry.resolve(bounded(frame.answer, 32000));
      else entry.reject(new Error('Remote Codex failed. Check the worker terminal.'));
      pending.delete(id);
    });
  }).finally(() => clearTimeout(timer));
  function worker(id: number): Call {
    if (!Number.isInteger(id) || id < 0 || id >= slots) throw new Error('Invalid slot.');
    return (task, feedback, signal) => new Promise<string>((resolve, reject) => {
      signal?.throwIfAborted();
      if (socket.destroyed || pending.has(id)) return reject(new Error('Slot busy or disconnected.'));
      let deadline = setTimeout(() => socket.destroy(), workerTimeout);
      const cancel = () => {
        if (!canCancel) {
          // Legacy nodes may finish later. Reserve the slot until the old reply arrives.
          reject(new Error('This node does not support remote cancellation.'));
          return;
        }
        socket.write(JSON.stringify({ id, cancel: true }) + '\n');
        clearTimeout(deadline);
        deadline = setTimeout(() => socket.destroy(), 8000);
      };
      signal?.addEventListener('abort', cancel, { once: true });
      const cleanup = () => {
        clearTimeout(deadline);
        signal?.removeEventListener('abort', cancel);
      };
      pending.set(id, {
        feedback: feedback && (event => { if (!signal?.aborted) feedback(event); }),
        resolve: value => { cleanup(); resolve(value); },
        reject: error => { cleanup(); reject(error); },
      });
      socket.write(JSON.stringify({ id, task, feedback: live && !!feedback }) + '\n');
    });
  }
  return { worker, live, canCancel, connected: () => !socket.destroyed, close: () => socket.destroy() };
}

// One session per host. The support service writes a private file outside the release.
export async function takeSession(ip: string, dir = new URL('./.pairing/', import.meta.url)) {
  if (!local(ip)) return;
  const file = new URL(ip, dir);
  const raw = await readFile(file, 'utf8').catch(() => undefined);
  if (!raw) return;
  const [expiry, code] = raw.split(' ');
  if (!await unlink(file).then(() => true, () => false)) return;
  const remaining = Number(expiry) - Date.now();
  if (remaining > 0 && remaining <= 600000 && /^[\w-]{22}$/.test(code)) return code;
}
