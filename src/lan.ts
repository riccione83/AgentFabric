import { randomBytes, scrypt } from 'node:crypto';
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

type Execute = (task: string, feedback?: ProcessFeedback, signal?: AbortSignal) => Promise<string>;
export const remotePort = 7483;

export function endpoint(input: string) {
  const [ip, rawPort, ...extra] = input.trim().split(':');
  const port = rawPort === undefined ? remotePort : Number(rawPort);
  if (!isIPv4(ip) || /^(0\.|169\.254\.)/.test(ip) || Number(ip.split('.')[0]) >= 224 ||
      extra.length || (rawPort !== undefined && !/^[1-9]\d{0,4}$/.test(rawPort)) || port > 65535) {
    throw new Error('Enter an IPv4 address or IPv4:port.');
  }
  return { ip, port };
}

export function validPassword(password: string) {
  return password.trim().length >= 16 && password.length <= 128 && !/[\x00-\x1f\x7f]/.test(password);
}

function derive(password: string, salt: string) {
  if (!validPassword(password)) throw new Error('Use a unique password of 16–128 characters.');
  return new Promise<Buffer>((resolve, reject) => {
    scrypt(password, salt, 32, { N: 131072, r: 8, p: 1, maxmem: 160 * 1024 * 1024 },
      (error, key) => error ? reject(error) : resolve(key));
  });
}

export async function serveRemote(ip: string, slots: number, password: string, execute: Execute, port = remotePort) {
  endpoint(port === 0 ? ip : ip + ':' + port);
  const hint = 'AF2-' + randomBytes(16).toString('base64url');
  const key = await derive(password, hint);
  const { ready, closed, close } = listen(ip, slots, execute, port, 3000, key, hint);
  return { ready, closed, close };
}

export function serve(ip: string, slots: number, execute: Execute, port = 7482, interval = 3000) {
  if (!local(ip)) throw new Error('Invalid node.');
  const key = randomBytes(16);
  return { ...listen(ip, slots, execute, port, interval, key), code: key.toString('base64url') };
}

function listen(ip: string, slots: number, execute: Execute, port: number, interval: number, key: Buffer, hint?: string) {
  if (!Number.isInteger(slots) || slots < 1 || slots > 4) throw new Error('Invalid node.');
  const server = createServer({
    ...options, dhparam: 'auto', handshakeTimeout: 5000,
    pskIdentityHint: hint,
    pskCallback: (_, id) => id === (hint ? 'fabric-remote' : 'fabric') ? key : null,
  });
  server.maxConnections = 8;
  if (hint) {
    let start = Date.now(), attempts = 0;
    server.prependListener('connection', socket => {
      if (Date.now() - start >= 60000) { start = Date.now(); attempts = 0; }
      if (++attempts > 24) socket.destroy();
    });
  }
  const ready = new Promise<number>((resolve, reject) => {
    server.on('error', () => reject(new Error('Cannot bind the worker port.')));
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
      receive(socket, 1000000, (id, frame) => {
        if ('cancel' in frame && frame.cancel === true && !('task' in frame)) {
          active.get(id)?.abort();
          return;
        }
        if (id >= slots || active.has(id) || !('task' in frame)) throw new Error();
        const task = bounded(frame.task, 160000);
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
      socket.write(JSON.stringify({ id: 0, slots, feedback: true, cancel: true, largeTasks: true }) + '\n');
    });
  });
  return { ready, closed, available: () => !taken, close: () => server.close() };
}

export async function pair(ip: string, code: string, slots: number, port = 7482) {
  if (!local(ip) || !/^[\w-]{22}$/.test(code) || !Number.isInteger(slots) || slots < 1 || slots > 4) {
    throw new Error('Invalid IP address, key or slot count.');
  }
  return open(ip, port, Buffer.from(code, 'base64url'), slots);
}

// TLS PSK callbacks are synchronous. Read the public salt in a first handshake
// without sending credentials, then derive the key off the event loop.
export async function pairRemote(address: string, password: string) {
  const { ip, port } = endpoint(address);
  if (!validPassword(password)) throw new Error('Use a unique password of 16–128 characters.');
  const hint = await new Promise<string>((resolve, reject) => {
    const probe = connect({ ...options, host: ip, port, pskCallback: salt => {
      if (salt && /^AF2-[A-Za-z0-9_-]{22}$/.test(salt)) resolve(salt);
      return null;
    } });
    const timeout = setTimeout(() => probe.destroy(), 8000);
    probe.on('error', () => probe.destroy());
    probe.once('close', () => {
      clearTimeout(timeout);
      reject(new Error('Remote worker unavailable. Check IP, port and network.'));
    });
  });
  return open(ip, port, await derive(password, hint), undefined, hint);
}

async function open(ip: string, port: number, key: Buffer, expected?: number, hint?: string) {
  let slots = 0;
  const socket = connect({
    ...options, host: ip, port,
    pskCallback: salt => hint && salt !== hint ? null : { identity: hint ? 'fabric-remote' : 'fabric', psk: key },
    // Only the authenticated DHE-PSK cipher is allowed, without X.509 certificates.
    checkServerIdentity: () => undefined,
  });
  let live = false, canCancel = false, largeTasks = false;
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
        if (!('slots' in frame) || typeof frame.slots !== 'number' || !Number.isInteger(frame.slots) ||
            frame.slots < 1 || frame.slots > 4 || (expected !== undefined && frame.slots !== expected)) throw new Error();
        slots = frame.slots;
        largeTasks = 'largeTasks' in frame && frame.largeTasks === true;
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
  return { slots, worker, live, canCancel, largeTasks, connected: () => !socket.destroyed, close: () => socket.destroy() };
}

// One session per host. The support service writes a private file outside the release.
export async function takeSession(ip: string, dir = new URL('../.pairing/', import.meta.url)) {
  if (!local(ip)) return;
  const file = new URL(ip, dir);
  const raw = await readFile(file, 'utf8').catch(() => undefined);
  if (!raw) return;
  const [expiry, code] = raw.split(' ');
  if (!await unlink(file).then(() => true, () => false)) return;
  const remaining = Number(expiry) - Date.now();
  if (remaining > 0 && remaining <= 600000 && /^[\w-]{22}$/.test(code)) return code;
}
