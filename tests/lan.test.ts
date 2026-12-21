import test from 'node:test';
import assert from 'node:assert/strict';
import { announce, discover } from '../src/discovery.ts';
import { pair, serve } from '../src/lan.ts';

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
  const { takeSession } = await import('../src/lan.ts');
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

test('remote endpoints require explicit unicast IPv4 and valid port and password', async () => {
  const { endpoint, validPassword, pairRemote } = await import('../src/lan.ts');
  assert.deepEqual(endpoint('192.0.2.8'), { ip: '192.0.2.8', port: 7483 });
  assert.deepEqual(endpoint('100.64.1.1:443'), { ip: '100.64.1.1', port: 443 });
  for (const bad of ['0.0.0.0', '224.0.0.1', '169.254.169.254', 'localhost', '1.2.3.4:0',
    '1.2.3.4:65536', '1.2.3.4:80:X', '1.2.3.4:', '1.2.3.4:1e2']) assert.throws(() => endpoint(bad));
  for (const bad of ['short', ' '.repeat(20), 'x'.repeat(129), 'x'.repeat(20) + '\n']) assert.equal(validPassword(bad), false);
  await assert.rejects(pairRemote(ip, 'short'), /password/);
});

test('remote pairing rejects wrong passwords and authenticates independent multi-slot workers', async () => {
  const { serveRemote, pairRemote } = await import('../src/lan.ts');
  const { randomBytes } = await import('node:crypto');
  const password = () => randomBytes(24).toString('base64url');
  const a = password(), b = password();
  const first = await serveRemote(ip, 2, a, async (task, feedback) => { feedback?.('started'); return task; }, 0);
  try {
    const address = ip + ':' + await first.ready;
    await assert.rejects(pairRemote(address, b), /Pairing/);
    const one = await pairRemote(address, a);
    try {
      assert.equal(one.slots, 2);
      assert.equal(one.largeTasks, true);
      const payload = JSON.stringify({ path: 'car.py', text: 'print(1)\n'.repeat(1200) });
      assert.equal(await one.worker(0)(payload), payload);
      assert.equal(one.canCancel, true);
      const second = await serveRemote(ip, 1, b, async task => task, 0);
      try {
        const two = await pairRemote(ip + ':' + await second.ready, b);
        try {
          assert.equal(two.slots, 1);
          const events: string[] = [];
          assert.deepEqual(await Promise.all([one.worker(0)('first', e => events.push(e)),
            one.worker(1)('second'), two.worker(0)('third')]), ['first', 'second', 'third']);
          assert.deepEqual(events, ['received', 'started']);
        } finally { two.close(); }
        await second.closed;
      } finally { second.close(); }
    } finally { one.close(); }
    await first.closed;
  } finally { first.close(); }
});
