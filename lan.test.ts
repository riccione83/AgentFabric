import test from 'node:test';
import assert from 'node:assert/strict';
import { announce, discover } from './discovery.ts';
import { pair, serve } from './lan.ts';

const ip = '127.0.0.1';

test('discover a worker over UDP loopback', async () => {
  const stop = announce(ip, 4, () => true);
  try {
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.deepEqual(await discover([ip], 800), [{ ip, slots: 4 }]);
  } finally { stop(); }
});

test('reject invalid TLS keys and support four slots, failures and reuse', async () => {
  const node = serve(ip, 4, async task => {
    if (task === 'error') throw new Error();
    await new Promise(resolve => setTimeout(resolve, task === 'a' ? 70 : 5));
    return task.toUpperCase();
  }, 0);
  const port = await node.ready;
  try {
    await assert.rejects(pair(ip, 'A'.repeat(22), 4, port), /Pairing/);
    const session = await pair(ip, node.code, 4, port);
    try {
      assert.throws(() => session.worker(4));
      const answers = await Promise.all(['a','b','c','d'].map((task, i) => session.worker(i)(task)));
      assert.deepEqual(answers, ['A','B','C','D']);
      await assert.rejects(session.worker(1)('error'), /failed/);
      assert.equal(await session.worker(1)('again'), 'AGAIN');
    } finally { session.close(); }
    await node.closed;
  } finally { node.close(); }
});

test('expire single-use pairing keys and fall back to manual entry', async () => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { pathToFileURL } = await import('node:url');
  const { takeSession } = await import('./lan.ts');
  const dir = pathToFileURL(await mkdtemp(tmpdir() + '/af-pair-') + '/');
  const file = new URL(ip, dir);
  try {
    const node = serve(ip, 1, async () => 'OK', 0);
    const port = await node.ready;
    try {
      await writeFile(file, (Date.now() + 60000) + ' ' + node.code);
      assert.equal(await takeSession('127.0.0.2', dir), undefined);
      const session = await pair(ip, (await takeSession(ip, dir))!, 1, port);
      try {
        assert.equal(await session.worker(0)('test'), 'OK');
        assert.equal(await takeSession(ip, dir), undefined);
      } finally { session.close(); }
      await writeFile(file, (Date.now() - 1) + ' ' + node.code);
      assert.equal(await takeSession(ip, dir), undefined);
    } finally { node.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('deliver TLS acknowledgement, start, heartbeat and output before the answer', async () => {
  const events: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const node = serve(ip, 1, async (_, signal) => {
    signal?.('started');
    await gate;
    signal?.('output');
    return 'final text';
  }, 0, 20);
  const port = await node.ready;
  const timeout = setTimeout(release, 2000);
  try {
    const session = await pair(ip, node.code, 1, port);
    try {
      assert.equal(session.live, true);
      assert.equal(session.connected(), true);
      const answer = await session.worker(0)('example', event => {
        events.push(event);
        if (event === 'heartbeat') release();
      });
      assert.equal(answer, 'final text');
      assert.deepEqual(events.slice(0, 3), ['received', 'started', 'heartbeat']);
      assert.equal(events.at(-1), 'output');
      const length = events.length;
      assert.equal(await session.worker(0)('without events'), 'final text');
      assert.equal(events.length, length);
    } finally { session.close(); }
    assert.equal(session.connected(), false);
    await node.closed;
  } finally { clearTimeout(timeout); node.close(); }
});

test('acknowledge remote cancellation and reuse the slot', async () => {
  const control = new AbortController();
  let cancelled = false;
  const node = serve(ip, 1, async (task, feedback, signal) => {
    if (task === 'new') return 'ok';
    feedback?.('started');
    return new Promise<string>((_, reject) => {
      signal?.addEventListener('abort', () => { cancelled = true; reject(signal.reason); }, { once: true });
    });
  }, 0);
  try {
    const session = await pair(ip, node.code, 1, await node.ready);
    try {
      assert.equal(session.canCancel, true);
      await assert.rejects(session.worker(0)('waiting', event => {
        if (event === 'started') control.abort();
      }, control.signal), /stopped/);
      assert.equal(cancelled, true);
      assert.equal(await session.worker(0)('new'), 'ok');
    } finally { session.close(); }
    await node.closed;
  } finally { node.close(); }
});
