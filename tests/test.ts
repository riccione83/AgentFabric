import { basename } from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { diagnosis, execArgs, isolatedArgs, run } from '../src/agent.ts';
import { delegation, orchestrate, selection, targets, workerCommand } from '../src/fabric.ts';

test('validate assignments without accepting model-supplied commands', () => {
  const plan = { name: 'Apollo', task: 'Write a motto' };
  assert.deepEqual(delegation({ ...plan, host: 'extra' }), plan);
  for (const raw of ['null', '{}', 'oops', '{"name":"-bad","task":"x"}',
    '{"name":"A","task":null}', '{"name":"A","task":" "}', JSON.stringify({ ...plan, task: 'x'.repeat(5001) })]) {
    assert.throws(() => delegation(JSON.parse(raw)));
  }
});

test('only the operator chooses providers and hosts', () => {
  for (const host of ['', '-V', 'a b', 'x;id', 'x\n']) assert.throws(() => workerCommand('codex', host));
  assert.throws(() => workerCommand('claude;id', 'lab'));
  const [cmd, args] = workerCommand('claude', 'lab');
  assert.equal(cmd, 'ssh');
  assert.ok(args.includes('-oStrictHostKeyChecking=yes'));
  assert.deepEqual(args.slice(-4), ['lab', 'node', 'agentfabric/src/worker.ts', 'claude']);
  assert.equal(workerCommand('codex')[0], process.execPath);
});

test('pass the assignment through stdin and synthesize the answer', async () => {
  const logs: string[] = [];
  let calls = 0;
  const result = await orchestrate('motto', async prompt => {
    assert.match(prompt, /motto/);
    if (++calls === 1) return '[{"name":"Ada","task":"test $(echo hello)"}]';
    assert.ok(prompt.includes('Your name is Ada.'));
    assert.ok(prompt.includes('$(echo hello)'));
    return 'finished';
  }, [task => run(process.execPath, ['-e', 'process.stdin.pipe(process.stdout)'], task)],
  (_index, phase) => logs.push(phase));
  assert.equal(result, 'finished');
  assert.equal(calls, 2);
  assert.equal(logs.length, 5);
});

test('skip invalid plans and skip synthesis after a worker failure', async () => {
  await assert.rejects(orchestrate('x', async () => 'null', [async () => assert.fail()], () => {}), /assignment/);
  let calls = 0;
  await assert.rejects(orchestrate('x', async () => {
    calls++;
    return '[{"name":"A","task":"test"}]';
  }, [async () => { throw new Error('offline'); }], () => {}), /offline/);
  assert.equal(calls, 1);
});

test('keep provider stderr private', async () => {
  await assert.rejects(run(process.execPath, ['-e', 'console.error("PRIVATE"); process.exit(1)'], 'x'),
    error => error instanceof Error && !error.message.includes('PRIVATE'));
});

test('distinguish missing executables, failed commands and empty replies', async () => {
  await assert.rejects(run('/missing/agentfabric-cli', [], 'x'), /agentfabric-cli not found/);
  await assert.rejects(run(process.execPath, ['-e', 'process.exit(7)'], 'x'), /exit 7/);
  await assert.rejects(run(process.execPath, ['-e', 'console.log("")'], 'x'), /Empty/);
});

test('skip workers if the coordinator cannot start', async () => {
  await assert.rejects(orchestrate('test', prompt => run('/missing/agentfabric-cli', [], prompt),
    [async () => assert.fail()], () => {}), /not found/);
});

test('support mixed SSH teams and enforce the four-worker limit', () => {
  const team = targets('codex,claude,codex@win,claude');
  assert.equal(team[2].command[0], 'ssh');
  assert.deepEqual(team[2].command, targets('codex', 'win')[0].command);
  for (const spec of ['codex@-x', 'codex,', 'codex@win@lab', 'codex,'.repeat(4) + 'codex']) {
    assert.throws(() => targets(spec));
  }
});

test('start four workers concurrently and preserve assignment order', async () => {
  const plans = ['Ada', 'Bob', 'Cleo', 'Dan'].map(name => ({ name, task: 'x' }));
  const pending: Array<(answer: string) => void> = [];
  const phases: string[] = [];
  let calls = 0;
  const result = orchestrate('x', async prompt => {
    if (++calls === 1) return JSON.stringify(plans);
    assert.match(prompt, /answer0.*answer1.*answer2.*answer3/);
    return 'ok';
  }, plans.map(() => () => new Promise<string>(resolve => pending.push(resolve))),
  (i, phase) => phases.push(i + phase));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending.length, 4);
  assert.equal(calls, 1);
  pending.reverse().forEach((resolve, i) => resolve('answer' + (3 - i)));
  assert.equal(await result, 'ok');
  assert.deepEqual(phases.slice(-2), ['0synthesis', '0completed']);
});

test('reject incomplete plans and duplicate names before execution', async () => {
  const worker = async () => assert.fail();
  for (const names of [['A'], ['A', 'a'], ['Atlas', 'B']]) {
    await assert.rejects(orchestrate('x', async () => JSON.stringify(names.map(name => ({ name, task: 'x' }))),
      [worker, worker], () => {}), /assignment|Duplicate/);
  }
});

test('wait for remaining workers after a failure', async () => {
  const events: string[] = [];
  let calls = 0;
  await assert.rejects(orchestrate('x', async () => {
    calls++;
    return '[{"name":"A","task":"x"},{"name":"B","task":"y"}]';
  }, [
    async () => { throw new Error('offline'); },
    async () => {
      await new Promise(resolve => setImmediate(resolve));
      return 'ok';
    },
  ], (index, phase) => events.push(index + phase)), /offline/);
  assert.deepEqual(events.slice(-2), ['1error', '2completed']);
  assert.equal(calls, 1);
});

test('preserve selection order and reject invalid or repeated slots', () => {
  assert.deepEqual(selection('3, 1', 5), [2, 0]);
  for (const input of ['', '1,1', '0', '6', '1,2,3,4,5', '-1']) assert.throws(() => selection(input, 5));
});

test('standalone greetings skip planning, the model and every worker', async () => {
  const unexpected = async () => assert.fail('unexpected model call');
  for (const input of ['Ciao', ' CIAO, Atlas! 😊 ', 'Buongiorno!', 'Hello 👋']) {
    const events: string[] = [];
    const answer = await orchestrate(input, unexpected, [unexpected], (index, phase) =>
      events.push(index + ' ' + phase), { labels: ['codex'], history: 'earlier turn' });
    assert.match(answer, input.startsWith('Hello') ? /How can I help/ : /Come posso aiutarti/);
    assert.deepEqual(events, ['0 completed']);
  }
});

test('Atlas replies directly in one call with or without available workers', async () => {
  for (const labels of [[], ['codex', 'claude']]) {
    let calls = 0;
    const events: string[] = [];
    const answer = await orchestrate('Ciao, come stai?', async prompt => {
      calls++;
      assert.match(prompt, /"mode":"direct"/);
      assert.match(prompt, /Ciao/);
      return '{"mode":"direct","answer":"Ciao!"}';
    }, labels.map(() => async () => assert.fail('unexpected delegation')),
    (index, phase) => events.push(index + ' ' + phase), { labels, history: '' });
    assert.equal(answer, 'Ciao!');
    assert.equal(calls, 1);
    assert.deepEqual(events, ['0 planning', '0 completed']);
  }
});

test('Atlas rejects malformed direct answers and cannot bypass an explicit CLI team', async () => {
  const worker = async () => assert.fail('unexpected delegation');
  for (const answer of [undefined, 1, ' ', 'x'.repeat(32001)]) {
    await assert.rejects(orchestrate('How are you?', async () => JSON.stringify({ mode: 'direct', answer }),
      [worker], () => {}, { labels: ['codex'], history: '' }), /Empty or oversized/);
  }
  await assert.rejects(orchestrate('Hi', async () => '{"mode":"direct","answer":"Hi"}',
    [worker], () => {}), /Incomplete assignment/);
});

test('Atlas model selection leaves worker arguments unchanged', () => {
  const original = execArgs();
  assert.deepEqual(execArgs('gpt-6.2-sol'), [...original, '--model', 'gpt-6.2-sol']);
  assert.deepEqual(execArgs(), original);
  for (const invalid of ['', '--help', 'two words']) assert.throws(() => execArgs(invalid), /Invalid Atlas model/);
});

test('chat uses the assigned slot and passes context', async () => {
  const chat = { labels: ['one', 'two'], history: 'Rome' };
  let calls = 0;
  const answer = await orchestrate('When?', async prompt => {
    assert.match(prompt, /Rome/);
    return ++calls === 1 ? '[{"slot":2,"name":"Ada","task":"data"}]' : 'tomorrow';
  }, [async () => assert.fail(), async () => 'tomorrow'], () => {}, chat);
  assert.equal(answer, 'tomorrow');
  for (const slots of [[3], [1,1]]) {
    await assert.rejects(orchestrate('x', async () => JSON.stringify(slots.map((slot,i) =>
      ({ slot, name: 'Ada' + i, task: 'x' }))), [async () => assert.fail(), async () => assert.fail()],
    () => {}, chat), /Slot/);
  }
});

test('classify provider failures without exposing stderr', async () => {
  await assert.rejects(run(process.execPath, ['-e', 'console.error("401 Unauthorized PRIVATE"); process.exit(1)'], 'x'),
    error => error instanceof Error && error.message.includes('Authentication') && !error.message.includes('PRIVATE'));
});

test('keep multiline paste separate from the next turn', async () => {
  const { PassThrough } = await import('node:stream');
  const { createInterface } = await import('node:readline/promises');
  const { readPrompt } = await import('../src/prompt.ts');
  const input = new PassThrough();
  const output = new PassThrough();
  const terminal = createInterface({ input, output, terminal: true });
  try {
    const question = readPrompt(terminal, input, output);
    input.write('\x1b[200~Use all slots\n\nSlot 1: budget\n');
    input.write('Slot 4: network\x1b[201~\r');
    assert.equal(await question, 'Use all slots\n\nSlot 1: budget\nSlot 4: network');
    const next = readPrompt(terminal, input, output);
    input.write('Second turn\r');
    assert.equal(await next, 'Second turn');
    const manual = readPrompt(terminal, input, output);
    input.write('/paste\rone\rtwo\r/end\r');
    assert.equal(await manual, 'one\ntwo');
  } finally { terminal.close(); }
});

test('distinguish model refresh warnings from authentication failures', () => {
  const warning = 'failed to refresh available models';
  assert.match(diagnosis(warning), /^M02/);
  assert.match(diagnosis('failed to refresh access token'), /^A04/);
  const failed = JSON.stringify({ type: 'turn.failed', error: { message: '429 Too Many Requests PRIVATE' } });
  const result = diagnosis('401 Unauthorized', 'invalid\n' + failed);
  assert.match(result, /^Q01/);
  assert.ok(!result.includes('PRIVATE'));
});

test('parse login status and JSON results without exposing private data', async () => {
  const fake = (script: string, mode: 'check' | 'login') => run(process.execPath, ['-e', script], '', 5000, mode);
  assert.equal(await fake('console.error("Logged in using an API key - PRIVATE")', 'login'), 'API');
  assert.equal(await fake('console.log(JSON.stringify({type:"turn.completed"}))', 'check'), 'OK');
  await assert.rejects(fake('console.log(JSON.stringify({type:"turn.failed",error:{message:"model_not_found"}}));process.exitCode=1', 'check'), /M01/);
  await assert.rejects(fake('console.log("PRIVATE")', 'check'), /X00/);
});

test('reject invalid signatures and unexpected update files', async () => {
  const { generateKeyPairSync, sign } = await import('node:crypto');
  const { verifiedFiles } = await import('../src/support.ts');
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const publicPem = publicKey.export({ format: 'pem', type: 'spki' }).toString();
  const payload = JSON.stringify({ '../test': 'x' });
  const signature = sign('sha256', Buffer.from(payload), privateKey).toString('base64');
  assert.throws(() => verifiedFiles(payload + ' ', signature, publicPem), /Signature/);
  assert.throws(() => verifiedFiles(payload, signature, publicPem), /Package/);
});

test('Windows CLI uses consistent execution flags and preserves login', () => {
  for (const tail of [['-'], ['--json', '-']]) {
    const args = ['exec', '--ephemeral', '--sandbox', 'read-only', ...tail];
    assert.deepEqual(isolatedArgs(args), ['exec', '--ignore-user-config', ...args.slice(1)]);
  }
  for (const args of [['--version'], ['login','status'], ['exec','--help']]) {
    assert.deepEqual(isolatedArgs(args), args);
  }
});

test('picker supports ordering, removal, capacity and select all', async () => {
  const { toggle, selectAll } = await import('../src/tui.ts');
  assert.deepEqual(toggle([2, 0], 1), [2, 0, 1]);
  assert.deepEqual(toggle([2, 0], 2), [0]);
  assert.deepEqual(toggle([2, 0, 1, 3], 4), [2, 0, 1, 3]);
  assert.deepEqual(selectAll([], 2), [0, 1]);
  assert.deepEqual(selectAll([0, 1], 2), []);
  assert.deepEqual(selectAll([2], 5), [2]);
});

test('wrap long words, preserve lines and strip terminal controls', async () => {
  const { wrap, activity } = await import('../src/tui.ts');
  assert.deepEqual(wrap('chat\n\x1b[2J123456', 4), ['chat', '1234', '56']);
  const row = { name: 'Ada', phase: 'started', task: 'x', started: 0, pulse: 4000 };
  assert.doesNotMatch(activity(row, 13000), /silent/);
  assert.match(activity(row, 14000), /silent 10s/);
  assert.doesNotMatch(activity({ ...row, ended: 5000 }, 20000), /silent/);
});

test('report process start and first output without sharing content', async () => {
  const events: string[] = [];
  const answer = await run(process.execPath, ['-e', 'console.log("text")'], 'x', 5000, 'text', event => events.push(event));
  assert.equal(answer, 'text');
  assert.deepEqual(events, ['started', 'output']);
});

test('deliver slot events and contributions before synthesis', async () => {
  const events: string[] = [];
  let calls = 0;
  await orchestrate('test', async () => ++calls === 1 ? '[{"slot":2,"name":"Ada","task":"x"}]' : 'done',
    [async () => assert.fail(), async (_, feedback) => {
      feedback?.('received');
      feedback?.('heartbeat');
      return 'contribution';
    }], (i, event, _name, _task, answer) => events.push(i + event + (answer ?? '')),
    { labels: ['A','B'], history: '' });
  assert.deepEqual(events, ['0planning','2working','2received','2heartbeat','2completedcontribution','0synthesis','0completed']);
});

test('cancel a local process and skip synthesis', async () => {
  const control = new AbortController();
  let calls = 0;
  const events: string[] = [];
  await assert.rejects(orchestrate('x', async () => {
    calls++;
    return '[{"name":"Ada","slot":1,"task":"test"}]';
  }, [(_, feedback, signal) => run(process.execPath, ['-e', 'setTimeout(()=>{},30000)'], '',
    10000, 'text', feedback, signal)], (_, phase) => {
    events.push(phase);
    if (phase === 'started') control.abort();
  }, { history: '', labels: ['mock'], signal: control.signal }), { name: 'AbortError' });
  assert.equal(calls, 1);
  assert.equal(events.at(-1), 'stopped');
});

test('stop during planning prevents delegation', async () => {
  const control = new AbortController();
  await assert.rejects(orchestrate('x', async () => {
    control.abort();
    return '[]';
  }, [async () => assert.fail()], () => {}, { history: '', labels: ['mock'], signal: control.signal }),
  { name: 'AbortError' });
});

test('reject traversal, ambiguous edits, overlaps and invisible controls', async () => {
  const { parseRequest, editSource } = await import('../src/improve.ts');
  for (const path of ['../tui.ts', '/tmp/test.ts', '.env', 'package.json', 'node_modules/x.ts']) {
    assert.throws(() => parseRequest(path + ' change'));
  }
  assert.throws(() => editSource('a a', '[{"before":"a","after":"b"}]'), /ambiguous/);
  assert.throws(() => editSource('abc', '[{"before":"ab","after":"A"},{"before":"bc","after":"C"}]'), /Overlapping/);
  assert.throws(() => editSource('x', JSON.stringify([{ before: 'x', after: '\x1b[2J' }])));
  assert.equal(editSource('a b', '[{"before":"b","after":"B"},{"before":"a","after":"A"}]').result, 'A B');
});

test('review, preview, confirm and back up an edit', async () => {
  const { improve } = await import('../src/improve.ts');
  const { mkdtemp, readFile, writeFile, cp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'af-review-'));
  try {
    for (const folder of ['src', 'tests']) await cp(folder, join(dir, folder), { recursive: true });
    const path = join(dir, 'src/prompt.ts');
    const before = await readFile(path, 'utf8');
    const patch = async () => JSON.stringify([{ before: 'export function readPrompt', after: '// Example\nexport function readPrompt' }]);
    const review = async () => '{"approved":true,"reason":"ok"}';
    const ask = (author = patch, reviewer = review) =>
      improve('prompt.ts example', '', [author, reviewer], () => {}, dir);
    await assert.rejects(ask(patch, async () => '{"approved":false,"reason":"no"}'), /Review/);
    await assert.rejects(ask(async () => '[{"before":"export function readPrompt","after":"???"}]'), /TypeScript/);
    const proposal = await ask();
    assert.equal(await readFile(path, 'utf8'), before);
    await assert.rejects(proposal.apply('wrong'), /confirmation/);
    await writeFile(path, before + '// independent');
    await assert.rejects(proposal.apply(proposal.id), /changed/);
    await writeFile(path, before);
    const backup = await proposal.apply(proposal.id);
    assert.equal(await readFile(backup, 'utf8'), before);
    assert.match(await readFile(path, 'utf8'), /\/\/ Example/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('report both local timeouts without exposing stderr', async () => {
  const slow = () => run(process.execPath, ['-e', 'console.error("PRIVATE"); setTimeout(()=>{},30000)'], '', 250);
  const plan = '[{"slot":2,"name":"Hermes","task":"x"},{"slot":1,"name":"Apollo","task":"y"}]';
  await assert.rejects(orchestrate('test', async () => plan, [slow, slow], () => {},
    { labels: ['codex', 'claude'], history: '' }), {
    message: ['Hermes', 'Apollo'].map(name => name + ' · ' + basename(process.execPath) + ' · timeout after 0.25 s.').join('\n'),
  });
});

async function withProject(check: (dir: string, git: (...args: string[]) => Promise<string>) => Promise<void>) {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { mkdtemp, writeFile, cp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'af-dev-'));
  const git = async (...args: string[]) => (await promisify(execFile)('git', args, { cwd: dir })).stdout.trim();
  try {
    for (const folder of ['src', 'tests']) await cp(folder, join(dir, folder), { recursive: true });
    await cp('.gitignore', join(dir, '.gitignore'));
    // Never recursively invoke this suite from the test repository.
    await writeFile(join(dir, 'tests/test.ts'), "import test from 'node:test'; import assert from 'node:assert/strict'; test('fixture', () => {});\n");
    await git('init', '-b', 'main');
    await git('config', 'user.email', 'test@example.invalid');
    await git('config', 'user.name', 'AgentFabric Test');
    await git('config', 'commit.gpgsign', 'false');
    await git('add', '.');
    await git('commit', '-m', 'Initial fixture');
    await check(dir, git);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

function fixtureProposal(before: string, after: string, name = 'prompt is exported') {
  return JSON.stringify({
    edits: [{ before, after }],
    tests: [{ name, body: "const { readPrompt } = await import('../src/prompt.ts'); assert.equal(typeof readPrompt, 'function');" }],
  });
}

test('developer mode protects the base, checks review and commits only the tested edit', async () => {
  const { develop, planBranch, gitStatus } = await import('../src/developer.ts');
  const { readFile, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  await withProject(async (dir, git) => {
    const base = await git('rev-parse', 'HEAD');
    let n = 0;
    const author = async () => fixtureProposal('export function readPrompt', '// Example\nexport function readPrompt', 'exports prompt ' + (++n));
    const review = async () => '{"approved":true,"reason":"OK"}';
    const propose = (slug: string) => develop(slug + ' prompt.ts add comment', [author, review], () => {}, dir);
    await assert.rejects(planBranch('../main', dir), /lowercase/);
    await assert.rejects(develop('demo prompt.ts test', [author], () => {}, dir), /two local/);
    const proposal = await propose('demo');
    await assert.rejects(proposal.apply('bad'), /confirmation/);
    assert.equal(await gitStatus(dir), '## main');
    const path = join(dir, 'src/prompt.ts');
    const original = await readFile(path, 'utf8');
    await writeFile(path, original + '// user edit');
    await assert.rejects(proposal.apply(proposal.id), /clean/);
    await writeFile(path, original);
    await proposal.apply(proposal.id);
    assert.equal(await git('branch', '--show-current'), 'feature/demo');
    await assert.rejects(proposal.action('/commit'), /test/);
    await assert.rejects(proposal.action('/push'), /Unavailable/);
    await assert.rejects(proposal.action('/pr'), /Unavailable/);
    await proposal.action('/test');
    const tests = join(dir, 'tests/test.ts');
    const reviewed = await readFile(tests, 'utf8');
    assert.match(reviewed, /exports prompt 1/);
    await writeFile(tests, reviewed + '// unrelated change');
    await assert.rejects(proposal.action('/commit'), /changed/);
    await assert.rejects(proposal.action('/rollback'), /changed/);
    await writeFile(tests, reviewed);
    await writeFile(path, original + '// unrelated edit');
    await assert.rejects(proposal.action('/commit'), /changed/);
    await assert.rejects(proposal.action('/rollback'), /changed/);
    await writeFile(path, proposal.result);
    await proposal.action('/commit');
    assert.equal(await git('diff', '--name-only', 'main', 'HEAD'), 'src/prompt.ts\ntests/test.ts');
    assert.equal(await git('rev-parse', 'main'), base);
    const remote = join(dir, '.git', 'test-remote.git');
    await git('init', '--bare', remote);
    await git('remote', 'add', 'origin', remote);
    await proposal.action('/push');
    assert.equal(await git('rev-parse', 'origin/feature/demo'), await git('rev-parse', 'HEAD'));
    await assert.rejects(planBranch('demo', dir), /already exists/);
    const rollback = await propose('rollback');
    await rollback.apply(rollback.id);
    await rollback.action('/rollback');
    assert.equal(await readFile(tests, 'utf8'), reviewed);
    assert.equal(await git('status', '--porcelain'), '');
  });
});

test('F6 opens compact Radar for four slots and restores the chat draft', async () => {
  // Isolate terminal event handlers from the test runner and force immediate redraws.
  const { execFile } = await import('node:child_process');
  const { promisify, stripVTControlCharacters } = await import('node:util');
  const { stderr } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import { chat } from './src/tui.ts';
    process.stdin.setRawMode = () => {};
    Object.assign(process.stderr, { columns: 48, rows: 15 });
    const slots = Array.from({length: 4}, () => ({ label: 'codex@localhost', execute: async () => 'ok' }));
    const done = chat(slots, async () => 'ok');
    const press = (name, text = '') => process.stdin.emit('keypress', text, { name });
    press('d', 'draft');
    press('f6');
    process.stderr.emit('resize');
    press('f6');
    process.stderr.emit('resize');
    press('f10');
    await done;
  `], { timeout: 5000 });
  const frames = stripVTControlCharacters(stderr);
  assert.match(frames, /Agent Radar.*0 running.*Slot 4.*F6 Chat.*Chat.*draft/s);
});

test('Atlas routes validated edits locally and keeps ordinary requests in chat', async () => {
  const plan = { file: 'src/tui.ts', slug: 'show-count', goal: 'Add a count' };
  const route = (value: unknown) => orchestrate('Change AgentFabric', async () => JSON.stringify(value),
    [async () => assert.fail('must not delegate source to chat workers')], () => {}, {
      labels: ['remote'], history: '', onDevelopment: async actual => {
        assert.deepEqual(actual, plan);
        return 'pending approval';
      },
    });
  const request = { mode: 'develop', ...plan };
  assert.equal(await route({ ...request, push: true }), 'pending approval');
  for (const invalid of [{ file: '../tui.ts' }, { file: '.env' }, { slug: '--force' }, { goal: null }]) {
    await assert.rejects(route({ ...request, ...invalid }), /Invalid development|Empty/);
  }
  let calls = 0;
  const reply = await orchestrate('Explain Radar', async () => ++calls === 1 ?
    '[{"name":"Ada","slot":1,"task":"explain"}]' : 'answer', [async () => 'text'], () => {},
    { labels: ['local'], history: '', onDevelopment: async () => assert.fail() });
  assert.equal(reply, 'answer');
  assert.equal(calls, 2);
});

test('guided changes stop at each declined permission and preserve the tested local commit', async () => {
  const { guidedDevelopment } = await import('../src/developer.ts');
  await withProject(async (dir, git) => {
    await git('remote', 'add', 'origin', 'https://github.com/example/fixture.git');
    await git('config', 'protocol.https.allow', 'never');
    await git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    await git('switch', '-c', 'local-only');
    await git('commit', '--allow-empty', '-m', 'Earlier change');
    const stages: string[] = [];
    const events: string[] = [];
    let calls = 0;
    const plan = { file: 'src/prompt.ts', slug: 'prompt-hint', goal: 'Add hint' };
    const run = (allow: number) => guidedDevelopment(plan, {
      agents: [
        async () => { calls++; return fixtureProposal('export function readPrompt', '// hint\nexport function readPrompt'); },
        async () => '{"approved":true,"reason":"OK"}',
      ],
      labels: ['codex', 'claude'], signal: new AbortController().signal,
      status: phase => events.push(phase), report: text => events.push(text),
      applied: () => events.push('applied'),
      approve: async (stage, text) => {
        stages.push(stage);
        if (stage === 'Publish PR') {
          assert.match(text, /example\/fixture .*feature\/prompt-hint-.* → main/);
          assert.match(text, /Earlier change.*Includes earlier commits from local-only/s);
        }
        return --allow >= 0;
      },
    }, dir);
    assert.match(await run(0), /No source shared/);
    assert.equal(calls, 0);
    assert.match(await run(1), /discarded/);
    assert.equal(await git('branch', '--show-current'), 'local-only');
    assert.equal(await git('status', '--porcelain'), '');
    assert.match(await run(2), /Kept locally/);
    assert.deepEqual(stages, ['Share source', 'Share source', 'Apply & test', 'Share source', 'Apply & test', 'Publish PR']);
    assert.ok(events.includes('Local tests passed.'));
    assert.equal(await git('diff', '--name-only', 'main', 'HEAD'), 'src/prompt.ts\ntests/test.ts');
    assert.equal(await git('branch', '-r'), 'origin/main');
  });
});

test('chat synthesizes available replies without forwarding internal failures', async () => {
  let calls = 0;
  const answer = await orchestrate('test', async prompt => {
    if (++calls === 1) return '[{"slot":2,"name":"A","task":"x"},{"slot":1,"name":"B","task":"y"}]';
    assert.doesNotMatch(prompt, /PRIVATE/);
    const data = JSON.parse(prompt.split('\n').at(-1)!);
    assert.deepEqual(data.missing, [{ name: 'A', task: 'x' }]);
    assert.deepEqual(data.answers, [{ name: 'B', task: 'y', answer: 'ok', worker: 'one' }]);
    return 'partial';
  }, [async () => 'ok', async () => { throw new Error('PRIVATE'); }], () => {}, { labels: ['one','two'], history: '' });
  assert.equal(answer, 'partial');
});

test('runner timeouts and denied permissions have distinct diagnostics', async () => {
  const { testFailure } = await import('../src/developer.ts');
  assert.match(testFailure(Object.assign(new Error(), { code: 'EACCES' })).message, /Permission denied/);
  assert.match(testFailure(Object.assign(new Error(), { killed: true })).message, /90 seconds/);
  assert.doesNotMatch(testFailure(new Error('PRIVATE')).message, /PRIVATE/);
});

test('a failed repair triggers a second reviewed edit, then tests unlock commit', async () => {
  const { develop } = await import('../src/developer.ts');
  const { appendFile, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  await withProject(async (dir, git) => {
    await appendFile(join(dir, 'src/prompt.ts'), 'export const value = 0;\n');
    await writeFile(join(dir, 'tests/test.ts'), `
      import test from 'node:test';
      import assert from 'node:assert/strict';
      import { value } from '../src/prompt.ts';
      test('value must be three', () => assert.equal(value, 3, 'PRIVATE'));
    `);
    await git('commit', '-am', 'Regression fixture');
    let count = 0, reviews = 0;
    const proposal = await develop('fixture prompt.ts update value', [
      async prompt => {
        if (count) {
          assert.match(prompt, /test.ts:5 .*value must be three/);
          assert.doesNotMatch(prompt, /PRIVATE/);
        }
        if (!count) return fixtureProposal('value = 0', 'value = ' + (++count));
        return JSON.stringify([{ before: 'value = ' + count, after: 'value = ' + (++count) }]);
      },
      async () => { reviews++; return '{"approved":true,"reason":"ok"}'; },
    ], () => {}, dir);
    await proposal.apply(proposal.id);
    const approved: string[] = [];
    const passed = await proposal.testAndRepair(async stage => {
      approved.push(stage);
      await assert.rejects(proposal.action('/commit'), /Run \/test/);
      return true;
    }, () => {}, new AbortController().signal);
    assert.equal(passed, true);
    assert.equal(reviews, 3);
    assert.deepEqual(approved, ['Repair & test', 'Repair & test']);
    await proposal.action('/commit');
    assert.equal(await git('diff', '--name-only', 'main', 'HEAD'), 'src/prompt.ts\ntests/test.ts');
  });
});

test('generated tests are append-only, unique, bounded and confined to callbacks', async () => {
  const { appendTests } = await import('../src/improve.ts');
  const valid = { name: 'new case', body: 'assert.equal(1, 1);' };
  const original = "test('existing', () => {});\n";
  const tests = await appendTests(original, [valid]);
  assert.ok(tests.result.startsWith(original));
  for (const input of [[], [valid, valid], [null], Array(6).fill(valid), [{ ...valid, name: 'existing' }],
    [{ ...valid, body: 'return;' }], [{ ...valid, body: 'assert.ok(true); }); test("extra", () => {' }]]) {
    await assert.rejects(appendTests(original, input));
  }
});

test('a skipped or missing generated test blocks the commit', async () => {
  const { verifyGeneratedTests } = await import('../src/developer.ts');
  const tap = 'ok 1 - existing\nok 2 - new case';
  verifyGeneratedTests(tap, ['new case']);
  for (const suffix of [' # SKIP', ' # TODO', ' extra']) {
    assert.throws(() => verifyGeneratedTests(tap + suffix, ['new case']), /blocked/);
  }
});

test('Retry never repeats M01 model failures or successful siblings', async () => {
  const { orchestrate } = await import('../src/fabric.ts');
  const { diagnosis } = await import('../src/agent.ts');
  const message = diagnosis('model_not_found');
  assert.match(message, /\bM01\b/);
  let failures = 0;
  let siblings = 0;
  const master = async () => JSON.stringify([{ name: 'Apollo', task: 'First' }, { name: 'Luna', task: 'Second' }]);
  await assert.rejects(orchestrate('Review', master, [
    async () => { failures++; throw new Error(`codex failed (exit 1). ${message}`); },
    async () => { siblings++; return 'Done'; },
  ], () => {}), /\bM01\b/);
  assert.equal(failures, 1);
  assert.equal(siblings, 1);
});

test('Retry repeats N01 network failures exactly once without repeating successful siblings', async () => {
  const { orchestrate } = await import('../src/fabric.ts');
  const { diagnosis } = await import('../src/agent.ts');
  const message = diagnosis('connection refused');
  assert.match(message, /\bN01\b/);
  let failures = 0;
  let siblings = 0;
  const master = async () => JSON.stringify([{ name: 'Apollo', task: 'First' }, { name: 'Luna', task: 'Second' }]);
  await assert.rejects(orchestrate('Review', master, [
    async () => { failures++; throw new Error(`codex failed (exit 1). ${message}`); },
    async () => { siblings++; return 'Done'; },
  ], () => {}), /\bN01\b/);
  assert.equal(failures, 2);
  assert.equal(siblings, 1);
});

test('a nested project uses its own sources, tests, branch and runner', async () => {
  const { openProject, projectSource } = await import('../src/project.ts');
  const { guidedDevelopment } = await import('../src/developer.ts');
  const { mkdir, writeFile, symlink, readFile, realpath } = await import('node:fs/promises');
  const { join } = await import('node:path');
  await withProject(async (dir, git) => {
    const cwd = join(dir, 'nested app');
    await mkdir(cwd);
    await writeFile(join(cwd, 'math.mjs'), 'export const sum = (a,b) => a-b;\n');
    await writeFile(join(cwd, '.env.js'), 'PRIVATE');
    await writeFile(join(cwd, 'package.json'), '{"scripts":{"test":"node --test"}}');
    if (process.platform !== 'win32') await symlink('../src/prompt.ts', join(cwd, 'link.js'));
    await git('add', '.');
    await git('commit', '-m', 'Nested fixture');
    const project = await openProject(cwd);
    assert.deepEqual(project.files, ['nested app/math.mjs']);
    assert.deepEqual(project.runner, ['npm', 'test']);
    assert.equal(project.testDir, await realpath(cwd));
    await assert.rejects(projectSource(project, '../prompt.ts'));
    await assert.rejects(projectSource(project, 'nested app/link.js'));
    const file = project.files[0];
    const goal = 'fix sum';
    const result = await guidedDevelopment({ file, goal, slug: 'fix-sum' }, {
      project, labels: ['codex','claude'], signal: new AbortController().signal,
      agents: [async prompt => {
        assert.doesNotMatch(prompt, /PRIVATE/);
        return JSON.stringify({ edits: [{ before: 'a-b', after: 'a+b' }],
          tests: "import test from 'node:test'; import assert from 'node:assert/strict'; import {sum} from './math.mjs'; test('sum', () => assert.equal(sum(3, 2), 5));" });
      }, async prompt => {
        assert.match(prompt, /math.test.mjs/);
        return '{"approved":true,"reason":"OK"}';
      }],
      status: () => {}, report: () => {}, applied: () => {},
      approve: async (stage, text) => {
        if (stage === 'Apply & test') assert.ok(text.includes(project.testDir));
        return stage !== 'Publish PR';
      },
    });
    assert.match(result, /Kept locally/);
    assert.equal(await git('diff', '--name-only', 'main', 'HEAD'), 'nested app/math.mjs\nnested app/math.test.mjs');
    assert.match(await readFile(join(cwd, 'math.mjs'), 'utf8'), /a\+b/);
    const next = await openProject(cwd, ['node', '--test']);
    assert.deepEqual(next.runner, ['node', '--test']);
    assert.ok(next.files.includes('nested app/math.test.mjs'));
    const src = join(cwd, 'src');
    await mkdir(src);
    await writeFile(join(src, 'latest.js'), 'export default 1;');
    await git('add', '.');
    const nested = await openProject(src);
    assert.deepEqual(nested.files, ['nested app/src/latest.js']);
    assert.deepEqual(nested.runner, ['npm', 'test']);
    assert.equal(nested.testDir, project.testDir);
  });
});

test('Python project repairs only its implementation and rolls back both files', async () => {
  const { openProject } = await import('../src/project.ts');
  const { develop } = await import('../src/developer.ts');
  const { mkdir, writeFile, readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  await withProject(async (dir, git) => {
    const cwd = join(dir, 'py');
    await mkdir(cwd);
    await writeFile(join(cwd, 'calc.py'), 'def add(a,b): return a-b\n');
    const suite = 'from calc import add\n';
    await writeFile(join(cwd, 'test_calc.py'), suite);
    await git('add', '.');
    await git('commit', '-m', 'Python fixture');
    assert.deepEqual((await openProject(cwd)).runner, ['python3', '-m', 'pytest']);
    // Use a portable mock runner here, without requiring Python on the test host.
    const runner = [process.execPath, '-e', `const fs=require('node:fs');
      if (!fs.readFileSync('calc.py','utf8').includes('a+b')) {
        console.error('AssertionError PRIVATE');process.exitCode=1;
      }`];
    const project = await openProject(cwd, runner);
    let calls = 0;
    const proposal = await develop('addition py/calc.py correct addition', [
      async prompt => {
        assert.doesNotMatch(prompt, /PRIVATE/);
        if (++calls === 1) return JSON.stringify({ edits: [{before:'a-b',after:'a*b'}], tests:'assert add(2,3) == 5' });
        assert.match(prompt, /assertion failure/);
        return JSON.stringify([{before:'a*b',after:'a+b'}]);
      }, async () => '{"approved":true,"reason":"ok"}',
    ], () => {}, dir, undefined, project);
    await proposal.apply(proposal.id);
    assert.equal(await proposal.testAndRepair(async () => true, () => {}, new AbortController().signal), true);
    assert.equal(calls, 2);
    assert.equal(await readFile(join(cwd, 'test_calc.py'), 'utf8'), suite + '\nassert add(2,3) == 5\n');
    await proposal.action('/rollback');
    assert.equal(await git('status', '--porcelain'), '');
  });
});

test('stream direct replies and synthesis without displaying routing decisions', async () => {
  const shown: string[] = [];
  const chat = { labels: ['codex'], history: '', preview: (text: string) => shown.push(text) };
  const direct = await orchestrate('Explain a mesh', async (_, __, ___, preview) => {
    preview?.('ANS');
    preview?.('ANSWER A mesh');
    assert.deepEqual(shown, ['A mesh']);
    return 'ANSWER A mesh connects peers.';
  }, [async () => assert.fail()], () => {}, chat);
  assert.equal(direct, 'A mesh connects peers.');
  let calls = 0;
  const result = await orchestrate('Ask Codex', async (_, __, ___, preview) => {
    if (++calls === 1) {
      const plan = '[{"slot":1,"name":"Ada","task":"Review"}]';
      preview?.(plan);
      return plan;
    }
    preview?.('Summary');
    return 'Summary complete';
  }, [async () => 'OK'], () => {}, chat);
  assert.equal(result, 'Summary complete');
  assert.deepEqual(shown, ['A mesh', 'Summary']);
});

test('chat announces delegation before completion and replaces the streaming draft', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify, stripVTControlCharacters } = await import('node:util');
  const { stderr } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import { chat } from './src/tui.ts';
    process.stdin.setRawMode = () => {};
    Object.assign(process.stderr, { columns: 90, rows: 30 });
    const draw = () => process.stderr.emit('resize');
    const worker = async () => { draw(); return 'OK'; };
    let calls = 0;
    const done = chat([{label: 'codex@localhost', execute: worker}], async (_, __, ___, preview) => {
      if (++calls === 1) return '[{"slot":1,"name":"Ada","task":"Hidden assignment"}]';
      preview('Partial answer');
      draw();
      return 'Final answer';
    });
    process.stdin.emit('keypress', 'Ask Codex', { name: 'a' });
    process.stdin.emit('keypress', '', { name: 'return' });
    await new Promise(resolve => setImmediate(resolve));
    draw();
    process.stdin.emit('keypress', '', { name: 'f10' });
    await done;
  `], { timeout: 5000 });
  const frames = stripVTControlCharacters(stderr);
  assert.match(frames, /Delegating to Ada.*Partial answer.*Final answer/s);
  assert.equal(frames.match(/Partial answer/g)?.length, 1);
  assert.doesNotMatch(frames, /"slot":/);
});

test('Atlas reuses stdio, separates threads and streams again after cancellation',
  { skip: process.platform === 'win32', timeout: 10000 }, async () => {
    const { liveAtlas } = await import('../src/atlas.ts');
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'atlas-test-'));
    const path = process.env.PATH;
    try {
      await writeFile(join(dir, 'codex'), `#!/usr/bin/env node
        let n = 0;
        const send = value => console.log(JSON.stringify(value));
        require('node:readline').createInterface({input: process.stdin}).on('line', line => {
          const { id, method, params } = JSON.parse(line);
          if (method === 'initialize') send({id, result: {}});
          if (method === 'thread/start') send({id, result: {thread: {id: String(++n)}}});
          if (method !== 'turn/start') return;
          const threadId = params.threadId;
          const delta = text => send({method: 'item/agentMessage/delta', params: {threadId, itemId: 'a', delta: text}});
          delta('part');
          if (params.input[0].text === 'stop') return;
          delta(threadId);
          send({method:'turn/completed', params:{threadId, turn:{status:'completed'}}});
        });
      `, { mode: 0o700 });
      process.env.PATH = dir + ':' + path;
      const session = await liveAtlas(async () => assert.fail('unexpected fallback'));
      try {
        const seen: string[] = [];
        assert.equal(await session.call('first', undefined, undefined, text => seen.push(text)), 'part1');
        assert.deepEqual(seen, ['part', 'part1']);
        assert.equal(await session.call('second'), 'part2');
        const controller = new AbortController();
        await assert.rejects(session.call('stop', undefined, controller.signal, () => controller.abort()), { name: 'AbortError' });
        assert.equal(await session.call('again'), 'part1');
      } finally { await session.close(); }
    } finally {
      process.env.PATH = path;
      await rm(dir, { recursive: true, force: true });
    }
  });

test('F3 keeps selected slots and masks the remote password', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { stderr } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { selectTeam, remotePrompt } from './src/tui.ts';
    process.stdin.setRawMode = () => {};
    Object.defineProperty(process.stdin, 'isTTY', { value: true });
    Object.assign(process.stderr, { columns: 80, rows: 24, isTTY: true });
    const press = (name, text = '') => process.stdin.emit('keypress', text, { name });
    const picker = selectTeam(['codex@localhost']);
    press('space');
    press('f3');
    assert.deepEqual(await picker, { add: [0] });
    const prompt = remotePrompt();
    press('1', '192.0.2.1');
    press('return');
    press('a', 'secretFixture');
    press('return');
    process.stderr.emit('resize');
    press('b', 'More');
    process.stderr.emit('resize');
    press('return');
    const result = await prompt;
    assert.equal(result.address, '192.0.2.1:7483');
    assert.equal(result.password.length, 17);
  `], { timeout: 5000 });
  assert.match(stderr, /F3 Add remote/);
  assert.match(stderr, /•{17}/);
  assert.doesNotMatch(stderr, /secretFixture/);
});

test('inspect tracked and untracked Python modules without widening edit access', async () => {
  const { inspectSources, openProject, projectSource, rankedPaths } = await import('../src/project.ts');
  const { mkdir, writeFile, symlink } = await import('node:fs/promises');
  const { join } = await import('node:path');
  await withProject(async (dir, git) => {
    const cwd = join(dir, 'driving');
    await mkdir(cwd);
    const write = (file: string, body: string) => writeFile(join(cwd, file), body);
    await write('car.py', 'from engine.training import learn');
    await write('.gitignore', 'ignored.py\n');
    await git('add', 'driving');
    await git('commit', '-m', 'Track only car.py');
    await mkdir(join(cwd, 'engine'));
    await write('engine/training.py', 'def learn(): pass');
    await write('README.md', 'Driving simulator');
    await write('ignored.py', 'PRIVATE');
    await write('credentials.py', 'PRIVATE');
    await write('.env.py', 'PRIVATE');
    await write('invalid.py', 'binary\0');
    await write('large.py', 'x'.repeat(150000));
    if (process.platform !== 'win32') await symlink('../tests/test.ts', join(cwd, 'link.py'));
    const project = await openProject(cwd);
    assert.deepEqual(project.files, ['driving/car.py']);
    assert.ok(project.readable.includes('driving/engine/training.py'));
    assert.ok(project.readable.includes('driving/README.md'));
    assert.ok(!project.readable.some(path => /ignored|credentials|\.env/.test(path)));
    await assert.rejects(projectSource(project, 'driving/engine/training.py'));
    await assert.rejects(inspectSources(project, ['test.ts']));
    const result = await inspectSources(project, [...project.readable, 'driving/car.py']);
    assert.equal(result.files.length, 4);
    assert.ok(result.files.find(file => file.path.endsWith('large.py'))?.excerpt);
    assert.ok(result.skipped.includes('driving/invalid.py'));
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
    const inventory = [...Array.from({ length: 450 }, (_, i) => 'file' + i + '.py'), ...project.readable];
    assert.equal(rankedPaths(inventory, 'Check training.py', new Set())[0], 'driving/engine/training.py');
    assert.ok(!rankedPaths(inventory, 'other files', new Set(inventory.slice(0, 400))).slice(0, 24).includes('file1.py'));
  });
});

test('read-only indexing outside a repository respects ignore rules and leaves no .git folder', async () => {
  const { openProject } = await import('../src/project.ts');
  const { mkdtemp, writeFile, readdir, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const dir = await mkdtemp(tmpdir() + '/af-nogit-');
  try {
    await writeFile(dir + '/.gitignore', 'ignore.py\n');
    await writeFile(dir + '/ignore.py', 'private');
    await writeFile(dir + '/car.py', 'print(1)');
    const project = await openProject(dir);
    assert.deepEqual(project.files, []);
    assert.deepEqual(project.readable, ['car.py']);
    assert.ok(!(await readdir(dir)).includes('.git'));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('project inspection passes context and dispatches only approved files in parallel', async () => {
  const files = [{ path: 'car.py', text: 'CAR_BODY', excerpt: false },
    { path: 'net.py', text: 'NET_BODY', excerpt: false }];
  const assignments = files.map(({ path }, i) => ({ slot: i + 1, name: i ? undefined : 'codex@localhost', files: [path], task: 'review' }));
  const run = async (approve: boolean, plans: unknown, read = true, mentioned: string[] = []) => {
    let calls = 0, started = 0, approved = false;
    const result = await orchestrate('controlla gli altri file', async prompt => {
      if (++calls === 1) return mentioned.length ? JSON.stringify(assignments) : '{"mode":"inspect","files":[]}';
      assert.match(prompt, /previous question/);
      assert.match(prompt, /CAR_BODY.*NET_BODY/);
      if (calls === 2) return JSON.stringify(plans);
      assert.match(prompt, /review0.*review1/);
      return 'combined';
    }, files.map((file, i) => async task => {
      assert.ok(approved);
      started++;
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(started, 2);
      assert.ok(task.includes(file.text));
      assert.ok(!task.includes(files[1 - i].text));
      return 'review' + i;
    }), (_, __, ___, task) => assert.doesNotMatch(task ?? '', /_BODY/), {
      history: 'previous question', labels: ['codex', 'remote'], projectFiles: ['car.py'], readableCount: 2,
      mentionedFiles: mentioned,
      onInspect: async paths => { assert.deepEqual(paths, mentioned); return read ? { files, skipped: [] } : undefined; },
      approveWorkers: async detail => {
        assert.match(detail, /codex.*car.py.*remote.*net.py/s);
        return approved = approve;
      },
    });
    assert.equal(started, approve && read ? 2 : 0);
    return result;
  };
  assert.equal(await run(true, assignments), 'combined');
  assert.equal(await run(true, assignments, true, ['car.py', 'net.py']), 'combined');
  assert.match(await run(false, assignments), /No files sent/);
  assert.match(await run(true, assignments, false), /No source shared/);
  await assert.rejects(run(true, [{ ...assignments[0], files: ['../other.py'] }]), /unapproved/);
});

test('F7 approves pending and future requests, toggles in Radar and resets to manual', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { stripVTControlCharacters } from 'node:util';
    import { chat } from './src/tui.ts';
    import { openProject } from './src/project.ts';
    const project = await openProject('src');
    const path = project.readable.find(file => file.endsWith('prompt.ts'));
    assert.ok(path);
    process.stdin.setRawMode = () => {};
    Object.assign(process.stderr, { columns: 90, rows: 36 });
    let frame = '', calls = 0, workers = 0;
    process.stderr.write = chunk => { frame += stripVTControlCharacters(chunk); return true; };
    const press = (name, text = '') => process.stdin.emit('keypress', text, { name });
    const draw = () => { frame = ''; process.stderr.emit('resize'); return frame; };
    const waitFor = async text => {
      for (let i = 0; i < 300; i++) {
        if (draw().includes(text)) return;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error('Missing frame: ' + text);
    };
    const submit = text => { press('x', text); press('return'); };
    const done = chat([{label: 'codex@localhost', edit: async () => '', execute: async () => {
      workers++;
      return 'checked';
    }}], async () => {
      calls++;
      if (calls === 1) return JSON.stringify({mode:'inspect', files:[path]});
      if (calls === 2) return JSON.stringify([{slot:1, task:'review', files:[path]}]);
      return 'Combined answer';
    }, project);
    assert.match(draw(), /Auto Approve OFF/);
    press('paste-start'); press('f7'); press('paste-end');
    assert.match(draw(), /Auto Approve OFF/);
    submit('Inspect prompt.ts');
    await waitFor('Approval · Read source');
    assert.equal(calls, 1);
    press('f7');
    await waitFor('Combined answer');
    assert.equal(workers, 1);
    assert.match(draw(), /Auto Approve ON.*Auto-approved · Read source.*Auto-approved · Share source/s);
    press('f6'); press('f7');
    assert.match(draw(), /Agent Radar.*Auto Approve OFF/s);
    press('f6');
    calls = 0;
    submit('Inspect prompt.ts again');
    await waitFor('Approval · Read source');
    press('escape');
    await waitFor('Cancelled. No source shared.');
    assert.equal(calls, 1);
    press('f7');
    submit('/reset');
    assert.match(draw(), /Auto Approve OFF/);
    press('f10');
    await done;
  `], { timeout: 10000 });
});
