import { liveAtlas } from './atlas.ts';
import { openProject } from './project.ts';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { chat, selectTeam, remotePrompt, pairingPrompt, type Member } from './tui.ts';
import { readPrompt } from './prompt.ts';
import { cursorTo, moveCursor, clearScreenDown } from 'node:readline';
import { stripVTControlCharacters as clean } from 'node:util';
import { createInterface } from 'node:readline/promises';
import { pair, pairRemote, takeSession } from './lan.ts';
import { discover, type NodeInfo } from './discovery.ts';
import { agent, coordinator, collaborate, run, probe, workerTimeout } from './agent.ts';
import { orchestrate, selection, targets, type Call, type Phase } from './fabric.ts';

const args = process.argv.slice(2);
const model = args[0] === '--atlas-model' ? args.splice(0, 2)[1] ?? '' : undefined;
const override = args[0] === '--test-command' ? args.slice(1) : [];
const [goal, spec = 'codex', host, extra] = override.length ? [] : args;
const self = process.cwd() === resolve(fileURLToPath(new URL('../', import.meta.url)));
const out = process.stderr;

function dashboard(labels: string[]) {
  const rows = [model ?? 'codex', ...labels].map((label, i) => ({
    label, name: i ? 'Worker ' + i : 'Atlas', phase: 'waiting', start: Date.now(), end: 0, task: '',
  }));
  let drawn = false;
  function line(row: typeof rows[number]) {
    const seconds = Math.floor(((row.end || Date.now()) - row.start) / 1000);
    return `${row.name.padEnd(10)} ${row.phase.padEnd(11)} ${seconds}s  ${row.label}  ${row.task}`;
  }
  function paint() {
    if (drawn) {
      moveCursor(out, 0, -rows.length);
      cursorTo(out, 0);
      clearScreenDown(out);
    }
    out.write(rows.map(row => line(row).slice(0, Math.max(1, out.columns - 1))).join('\n') + '\n');
    drawn = true;
  }
  const timer = out.isTTY ? setInterval(paint, 1000) : undefined;
  function update(index: number, phase: Phase, name?: string, task?: string) {
    if (phase === 'heartbeat') return;
    const row = rows[index];
    if (name) row.name = name;
    if (task) row.task = clean(task).replace(/[^ -~À-ÿ]/g, ' ').replace(/ +/g, ' ');
    if (phase === 'working') {
      row.start = Date.now();
      rows[0].phase = 'waiting';
    }
    if (phase === 'error' || phase === 'completed') row.end = Date.now();
    if (phase === 'synthesis') {
      for (const other of rows) {
        if (other.phase === 'waiting') {
          other.phase = 'idle';
          other.end = other.start;
        }
      }
    }
    row.phase = phase;
    if (out.isTTY) paint();
    else console.error(line(row));
  }
  return { update, stop: () => clearInterval(timer) };
}



async function ask(atlas: Call, question: string, team: Member[], history?: string) {
  const labels = team.map(item => item.label);
  const status = dashboard(labels);
  try {
    const answer = await orchestrate(question, atlas,
      team.map(item => item.execute), status.update, history === undefined ? undefined : { labels, history });
    console.error('\nAtlas · final answer');
    console.log(clean(answer));
    return answer;
  } catch (error) {
    status.update(0, 'error');
    throw error;
  } finally {
    status.stop();
  }
}

function localTeam(spec: string, host?: string): Member[] {
  return targets(spec, host).map(({ label, command: [command, args] }) => ({
    label,
    edit: command === process.execPath ? ((prompt, _, signal) => agent(args[1], prompt, undefined, signal)) : undefined,
    execute: (task, feedback, signal) => command === process.execPath
      ? collaborate(task, args[1], feedback, signal)
      : run(command, args, task, workerTimeout, 'text', feedback, signal),
  }));
}

type Option = { label: string; node: NodeInfo; id: number } | Member;

async function scan(visual: boolean): Promise<Option[]> {
  console.error('\nAtlas · scanning the LAN and local CLIs…');
  const [nodes, providers] = await Promise.all([discover(), Promise.allSettled([probe('codex'), probe('claude')])]);
  const choices: Option[] = [];
  for (const node of nodes) {
    for (let id = 0; id < node.slots; id++) {
      choices.push({ label: `codex@${node.ip} #${id + 1}`, node, id });
    }
  }
  if (providers[0].status === 'rejected') throw new Error('Atlas requires a local Codex CLI.');
  choices.push(...localTeam('codex'));
  if (providers[1].status === 'fulfilled') choices.push(...localTeam('claude'));
  if (!nodes.length) console.error('No LAN nodes found.');
  if (!visual) choices.forEach((choice, i) => console.error(`  ${i + 1}. ${choice.label}`));
  return choices;
}

function report(error: unknown) {
  console.error(clean(error instanceof Error ? error.message : 'Assignment failed.'));
}

async function interactive(atlas: Call, visual: boolean) {
  const terminal = visual ? undefined : createInterface({ input: process.stdin, output: out, historySize: 0 });
  const connections = new Map<string, Awaited<ReturnType<typeof pair>>>();
  terminal?.on('SIGINT', () => terminal.close());
  try {
    let choices = await scan(visual);
    const team: Member[] = [];
    let remote: Member[] = [];
    let selected: number[] = [], hint = '', focus = 0;
    while (true) {
      let ids: number[];
      if (!terminal) {
        const picked = await selectTeam(choices.map(c => c.label), selected, hint, focus);
        hint = '';
        focus = 0;
        if (picked === 'exit') return;
        if (picked === 'scan') {
          remote = remote.filter(member => member.connected?.());
          for (const [address, connection] of connections) {
            if (!connection.connected()) connections.delete(address);
          }
          choices = [...await scan(visual), ...remote];
          selected = [];
          continue;
        }
        if (!Array.isArray(picked)) {
          selected = picked.add;
          const options = await remotePrompt();
          if (!options) continue;
          const { address } = options;
          const existing = connections.get(address);
          if (existing) {
            hint = existing.connected() ? 'Already added' : 'Offline · F4 to refresh';
            continue;
          }
          console.error('Connecting to ' + address + '…');
          try {
            const connection = await pairRemote(address, options.password);
            connections.set(address, connection);
            focus = choices.length;
            for (let id = 0; id < connection.slots; id++) {
              const member = { label: 'codex@' + address + ' #' + (id + 1), execute: connection.worker(id),
                largeTasks: connection.largeTasks, connected: connection.connected, live: connection.live, canCancel: connection.canCancel };
              choices.push(member);
              remote.push(member);
            }
            hint = 'Connected · Space to select';
          } catch { hint = 'Check IP, port and password'; }
          finally { options.password = ''; }
          continue;
        }
        if (picked.some(id => {
          const choice = choices[id];
          return 'execute' in choice && choice.connected?.() === false;
        })) {
          hint = 'Offline · F4 to refresh';
          continue;
        }
        ids = picked;
      } else {
        const input = (await terminal.question('Slots (Enter for Atlas alone) · /scan · /exit > ')).trim();
        if (input === '/exit') return;
        if (input === '/scan') { choices = await scan(visual); continue; }
        if (!input) break;
        try { ids = selection(input, choices.length); } catch (error) { report(error); continue; }
      }
      for (const index of ids) {
        const choice = choices[index];
        if ('execute' in choice) { team.push(choice); continue; }
        const { ip, slots } = choice.node;
        let connection = connections.get(ip);
        if (!connection) {
          const code = await takeSession(ip) ?? (terminal
            ? (await terminal.question(`Key shown on ${ip} > `)).trim()
            : await pairingPrompt(ip));
          if (!code) return;
          connection = await pair(ip, code, slots);
          connections.set(ip, connection);
        }
        team.push({ label: choice.label, execute: connection.worker(choice.id),
          largeTasks: connection.largeTasks, connected: connection.connected, live: connection.live, canCancel: connection.canCancel });
      }
      break;
    }
    if (!terminal) {
      const project = self ? undefined : await openProject(process.cwd(), override);
      const session = await liveAtlas(atlas, model);
      try { return await chat(team, session.call, project, model); }
      finally { await session.close(); }
    }
    const summary = 'Atlas · ' + (model ?? 'codex') + ' · Workers · ' + team.map(m => m.label).join(', ');
    console.error(summary + '\n/team · /paste · /reset · /exit');
    let history = '';
    while (true) {
      const question = await readPrompt(terminal, process.stdin, out);
      if (!question) continue;
      if (question === '/exit') break;
      if (question === '/team') { console.error(summary); continue; }
      if (question === '/reset') { history = ''; console.error('Context cleared.'); continue; }
      try {
        const answer = await ask(atlas, question, team, history);
        history = (history + '\n' + JSON.stringify({ question, answer })).slice(-8000);
      } catch (error) { report(error); }
    }
  } finally {
    terminal?.close();
    for (const connection of connections.values()) connection.close();
  }
}

try {
  const atlas = coordinator(model);
  if (goal === '--test-command') throw new Error('Specify a test executable and optional arguments.');
  if (goal === '--help' || goal === '-h') {
    console.log('agentfabric   Interactive chat in the current folder\n' +
      'agentfabric --atlas-model <id>   Select the coordinator model only (place first)\n' +
      'agentfabric --web       Open AgentFabric Studio in your browser\n' +
      'agentfabric --project   Show project and test command offline\n' +
      'agentfabric --test-command <program> [args]   Use this test command in interactive mode\n' +
      'agentfabric --plain   Plain chat only\nagentfabric "goal" [codex,claude]   Single chat turn');
  } else if (goal === '--web') {
    const { launchStudio } = await import('./studio.ts');
    await launchStudio(atlas, model, localTeam, self);
  } else if (goal === '--project') {
    const project = await openProject(process.cwd());
    console.log(JSON.stringify({ directory: project.cwd, root: project.root, files: project.files.length, readable: project.readable.length,
      tests: self ? ['node', '--test', 'tests/test.ts'] : project.runner, testDir: project.testDir }, null, 2));
  } else if (extra !== undefined) throw new Error('Usage: agentfabric "goal" [codex,claude,codex@lab]');
  else if (goal === undefined || goal === '--plain') {
    await interactive(atlas, !goal && !!process.stdin.isTTY && !!out.isTTY && process.env.TERM !== 'dumb');
  } else await ask(atlas, goal, localTeam(spec, host), args.length === 1 ? '' : undefined);
} catch (error) {
  report(error);
  process.exitCode = 1;
}
