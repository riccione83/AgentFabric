import { emitKeypressEvents, type Key } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';
import { endpoint, validPassword } from './lan.ts';
import { batchSize, inspectSources, openProject, rankedPaths, type Project } from './project.ts';
import { improve } from './improve.ts';
import { develop, gitStatus, guidedDevelopment, type Approval } from './developer.ts';
import { localGreeting, orchestrate, type Call, type Update } from './fabric.ts';

export type Member = { largeTasks?: boolean; label: string; execute: Call; edit?: Call; connected?: () => boolean; live?: boolean; canCancel?: boolean };
type Message = { author: string; text: string; detail?: boolean; error?: boolean };
type Row = { name: string; phase: string; task: string; started?: number; ended?: number; pulse?: number };
const input = process.stdin;
const output = process.stderr;
const esc = '\x1b[';
const color = (n: number, text: string) => process.env.NO_COLOR !== undefined ? text : `${esc}38;5;${n}m${text}${esc}0m`;
const mint = (s: string) => color(79, s);
const purple = (s: string) => color(141, s);
const dim = (s: string) => color(245, s);
const gold = (s: string) => color(221, s);
const red = (s: string) => color(203, s);
const clean = (s: string) => stripVTControlCharacters(s).replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ');
const time = (ms: number) => Math.floor(ms / 1000) + 's';
const spin = () => '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'[Math.floor(Date.now() / 140) % 10];

export function wrap(text: string, width: number) {
  const lines: string[] = [];
  for (const line of clean(text).split('\n')) {
    let row = '', size = 0;
    for (const word of line.split(/( +)/)) {
      if (size && size + word.length > width && word.length <= width) {
        lines.push(row.trimEnd());
        row = ''; size = 0;
        if (!word.trim()) continue;
      }
      for (const char of word) {
        const cells = /[\p{Extended_Pictographic}\p{Script=Han}\p{Script=Hangul}]/u.test(char) ? 2 : 1;
        if (size && size + cells > width) {
          lines.push(row); row = ''; size = 0;
        }
        row += char;
        size += cells;
      }
    }
    lines.push(row);
  }
  return lines;
}

function header(title: string, width: number) {
  return ['  ' + mint('◆  AgentFabric') + dim('   /   ') + purple(title), dim('─'.repeat(width))];
}

// Only redraw changed lines. Keep the normal terminal scrollback intact on exit.
function screen<T>(view: (width: number, height: number) => string[],
  onKey: (key: Key, text: string, finish: (value: T) => void) => void, onInterrupt?: () => boolean) {
  return new Promise<T>((resolve, reject) => {
    let previous: string[] = [];
    let done = false;
    function paint() {
      if (done) return;
      const width = output.columns || 80, height = output.rows || 24;
      const rows = width < 48 || height < 15 ? ['Resize terminal to at least 48 × 15.'] : view(width - 1, height);
      let next = '';
      for (let i = 0; i < Math.max(previous.length, rows.length); i++) {
        if (previous[i] !== rows[i]) next += `${esc}${i + 1};1H${esc}2K${rows[i] ?? ''}`;
      }
      if (next) output.write(next);
      previous = rows;
    }
    function stop() {
      done = true;
      clearInterval(timer);
      input.off('keypress', press);
      output.off('resize', resize);
      process.off('exit', restore);
      process.off('SIGTERM', interrupt);
      input.setRawMode(false);
      input.pause();
      restore();
    }
    function restore() { output.write('\x1b[0m\x1b[?2004l\x1b[?7h\x1b[?25h\x1b[?1049l'); }
    function interrupt() { if (onInterrupt?.()) return; stop(); process.exit(130); }
    function resize() { previous = []; output.write(esc + '2J'); paint(); }
    function press(text: string, key: Key) {
      if (key.ctrl && key.name === 'c') return interrupt();
      try {
        onKey(key, text ?? '', value => { stop(); resolve(value); });
      } catch (error) { stop(); reject(error); }
    }
    emitKeypressEvents(input);
    input.setRawMode(true);
    input.resume();
    input.on('keypress', press);
    output.on('resize', resize);
    process.once('exit', restore);
    process.once('SIGTERM', interrupt);
    output.write('\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?2004h');
    const timer = setInterval(paint, 100);
    paint();
  });
}

export function toggle(selected: number[], index: number) {
  if (selected.includes(index)) return selected.filter(id => id !== index);
  return selected.length < 4 ? [...selected, index] : selected;
}

export function selectAll(selected: number[], size: number) {
  if (size > 4) return selected;
  return selected.length === size ? [] : Array.from({ length: size }, (_, i) => i);
}

export function selectTeam(labels: string[], selected: number[] = [], hint = '', focus = 0) {
  return screen<number[] | 'scan' | 'exit' | { add: number[] }>((width, height) => {
    const count = height - 10;
    const first = Math.max(0, focus - count + 1);
    const rows = header('Team', width);
    const nodes = new Set(labels.filter(s => !s.endsWith('@localhost')).map(s => s.split('@')[1].split(' ')[0]));
    rows.push('', '  Choose workers for Atlas',
      dim('  ' + (nodes.size ? nodes.size + ' network nodes' : 'No network nodes') + '   ·   ' + labels.length + ' slots available'), '');
    labels.slice(first, first + count).forEach((label, i) => {
      const index = first + i;
      const [provider, host] = label.split('@');
      const order = selected.indexOf(index);
      const active = focus === index;
      rows.push((active ? mint('  ❯ ') : '    ') + (order >= 0 ? mint('[' + (order + 1) + '] ') : dim('[ ] ')) +
        (active ? mint(provider.padEnd(9)) : provider.padEnd(9)) +
        (host === 'localhost' ? 'This machine' : host).padEnd(21) + dim(host === 'localhost' ? 'local' : host.includes(':') ? 'remote' : 'LAN'));
    });
    if (labels.length < count - 2) {
      rows.push('', dim('  ' + '─'.repeat(Math.min(48, width - 4))),
        '  ' + purple('Atlas') + dim('  ·  Local Codex coordinates the team'));
    }
    while (rows.length < height - 4) rows.push('');
    rows.push('  ' + mint(selected.length + '/4 selected') + '    ' + gold(hint), dim('─'.repeat(width)),
      '  ↑ ↓  Move    Space  Toggle    ↵  Chat / solo', dim('  ' + (labels.length <= 4 ? 'A  All    ' : '') + 'F3 Add remote   F4 Scan   F10 Exit'));
    return rows;
  }, (key, _, finish) => {
    hint = '';
    if (key.name === 'escape' || key.name === 'f10') return finish('exit');
    if (key.name === 'f3') return finish({ add: selected });
    if (key.name === 'r' || key.name === 'f4') return finish('scan');
    if (key.name === 'up') focus = (focus + labels.length - 1) % labels.length;
    if (key.name === 'down') focus = (focus + 1) % labels.length;
    if (key.name === 'a') selected = selectAll(selected, labels.length);
    if (key.name === 'space') {
      const next = toggle(selected, focus);
      if (next === selected) hint = 'Up to four slots';
      selected = next;
    }
    if (key.name === 'return') return finish(selected);
  });
}

export function remotePrompt(bind?: string) {
  if (!input.isTTY || !output.isTTY) throw new Error('Use an interactive terminal for remote pairing.');
  let address = bind ?? '', password = '', secret = false, hint = '';
  return screen<{ address: string; password: string } | undefined>(width => [
    ...header(bind ? 'Remote worker' : 'Add remote', width), '',
    bind ? '  Local IPv4 to listen on · edit if needed' : '  Worker IPv4 or IPv4:port · default 7483',
    '  ' + address + (secret ? '' : mint('▌')), '',
    secret ? '  Shared password · 16–128 characters' : '  Use a trusted, reachable address.',
    secret ? '  ' + '•'.repeat(Math.min(password.length, width - 4)) + mint('▌') : '',
    '', gold('  ' + hint), '', dim('  Enter  Continue    Esc  Cancel'),
  ], (key, text, finish) => {
    hint = '';
    if (key.name === 'escape') return finish(undefined);
    if (key.name === 'return') {
      if (!secret) {
        try {
          const { ip, port } = endpoint(address);
          address = ip + ':' + port;
          secret = true;
        } catch { hint = 'Enter IPv4 or IPv4:port.'; }
      } else if (validPassword(password)) return finish({ address, password });
      else hint = 'Use 16–128 characters.';
      return;
    }
    if (key.name === 'backspace' || (key.ctrl && key.name === 'u')) {
      const erase = (value: string) => key.ctrl ? '' : [...value].slice(0, -1).join('');
      if (secret) password = erase(password);
      else address = erase(address);
      return;
    }
    if (!text || /[\x00-\x1f\x7f]/.test(text)) return;
    if (!secret && /^[0-9.:]+$/.test(text)) address = (address + text).slice(0, 22);
    else if (!secret) hint = 'Only IPv4 and port numbers.';
    if (secret) password = (password + text).slice(0, 129);
  });
}

export function pairingPrompt(ip: string) {
  let code = '';
  return screen<string>(width => [
    ...header('Pairing', width), '', '  Verify node ' + mint(ip),
    '  Enter the key from the worker', '', '  ' + '•'.repeat(code.length) + mint('▌'),
    '', dim('  Enter  Connect     Esc  Cancel'),
  ], (key, text, finish) => {
    if (key.name === 'escape') return finish('');
    if (key.name === 'return' && code.length === 22) return finish(code);
    if (key.name === 'backspace') code = code.slice(0, -1);
    if (/^[\w-]$/.test(text) && code.length < 22) code += text;
  });
}

export function activity(row: Row, now: number) {
  const last = row.pulse ?? (row.phase === 'sent' ? row.started : undefined);
  const age = last === undefined ? undefined : now - last;
  const elapsed = row.started === undefined ? '' : ' ' + time((row.ended ?? now) - row.started);
  const signal = age === undefined || row.ended !== undefined ? '' :
    age >= 10000 ? gold('  ! silent ' + time(age)) : row.pulse === undefined ? '' : dim('  ↻ ' + time(age));
  const phase = row.phase === 'completed' ? mint('✓') : row.phase === 'error' ? red('error') : row.phase === 'stopped' ? gold('stopped') :
    row.started !== undefined ? gold(spin() + ' ' + row.phase) : dim(row.phase);
  return phase + elapsed + signal;
}

export function chat(team: Member[], master: Call, project?: Project, model = 'Codex@localhost') {
  let messages: Message[] = [], history = '', draft = '', notice = '';
  let cursor = 0, scroll = 0, page = 5, synthesis = 0;
  let busy = false, details = false, paste = false, manual = false;
  let rows: Row[] = [];
  let radar = false;
  let lastAnswer = '';
  const inspected = new Set<string>();
  let turn: AbortController | undefined;
  type DeveloperProposal = Awaited<ReturnType<typeof develop>>;
  let pending: Awaited<ReturnType<typeof improve>> | DeveloperProposal | undefined;
  let session: DeveloperProposal | undefined;
  let autoApprove = false;
  let approval: { stage: string; visible: boolean; decide: (ok: boolean) => void } | undefined;
  const editors = team.flatMap((member, i) => member.edit ? [{ call: member.edit, i: i + 1 }] : []).slice(0, 2);
  let cached: string[] = [], cachedWidth = 0;
  const labels = team.map(m => m.label);
  async function refreshProject() {
    if (project) {
      const current = await openProject(project.cwd, project.override);
      if (current.root !== project.root) throw new Error('Repository changed. Restart AgentFabric.');
      project = current;
    }
  }
  const projectInfo = () => project ? [project.cwd, project.readable.length + ' inspection candidates · ' + project.files.length + ' tracked edit candidates',
    project.runner.length ? 'Tests · ' + JSON.stringify(project.runner) + ' in ' + project.testDir :
    'No test runner detected. Use --test-command for development.'].join('\n') : process.cwd();
  function resetRows() {
    synthesis = 0;
    rows = ['Atlas', ...labels.map((_, i) => 'Slot ' + (i + 1))].map(name => ({ name, phase: 'ready', task: '' }));
  }
  resetRows();
  if (project) add({ author: 'Project', text: projectInfo() });
  function add(message: Message) {
    messages.push(message);
    if (messages.length > 100) messages.shift();
    cachedWidth = 0;
  }
  const update: Update = (index, phase, name, task, answer) => {
    const row = rows[index], now = Date.now();
    if (phase === 'heartbeat') { row.pulse = now; return; }
    if (phase === 'synthesis') synthesis = now;
    if (index && team[index - 1].live && ['received', 'started', 'output'].includes(phase)) row.pulse = now;
    if (phase === 'working') {
      rows[0].phase = 'waiting';
      if (row.started === undefined) {
        add({ author: 'Atlas', text: 'Delegating to ' + name + ' (' + labels[index - 1] + ')…' });
      }
      row.ended = undefined;
      row.started = now;
      row.name = name!;
      row.task = task!;
      add({ author: 'Atlas → ' + name, text: task!, detail: true });
    }
    if (index === 0 && phase === 'planning') row.started = now;
    if (phase === 'completed' || phase === 'error' || phase === 'stopped') row.ended = now;
    if (answer) add({ author: row.name + ' → Atlas', text: answer, detail: true });
    row.phase = phase === 'planning' ? 'thinking' : phase === 'working' && team[index - 1].connected ? 'sent' : phase;
    if (phase === 'started') row.phase = 'running';
  };
  function showTeam() {
    add({ author: 'Team', text: labels.join('\n') });
    scroll = 0;
  }
  function stopTurn() {
    if (approval) approval.decide(false);
    if (!turn) { notice = busy ? 'Saving changes.' : 'No active turn.'; return busy; }
    notice = 'Stopping turn…';
    turn.abort();
    return true;
  }
  function stopped() {
    if (!turn?.signal.aborted) return false;
    rows.forEach((row, i) => {
      if (row.started !== undefined && row.ended === undefined) update(i, 'stopped');
    });
    const legacy = team.some((m, i) => m.canCancel === false && rows[i + 1].phase === 'stopped');
    notice = '';
    add({ author: 'Atlas', text: legacy ? 'Turn stopped. Older clients may still be running.' :
      'Turn stopped. Ready for your next question.' });
    return true;
  }
  const status: Parameters<typeof improve>[3] = phase => {
    if (phase === 'checking') update(editors[0].i, 'completed');
    else {
      const author = phase === 'writing';
      update(editors[author ? 0 : 1].i, 'working', author ? 'Author' : 'Reviewer', phase);
    }
    rows[0].phase = phase;
  };
  const approve: Approval = (stage, text) => new Promise(resolve => {
    if (!autoApprove) {
      radar = false;
      scroll = 0;
    }
    rows[0].phase = 'approval';
    const message = { author: 'Atlas · ' + stage, text };
    add(message);
    approval = { stage, visible: false, decide(ok) {
      if (ok && autoApprove) {
        message.author = 'Auto-approved · ' + stage;
        cachedWidth = 0;
      }
      approval = undefined;
      rows[0].phase = 'working';
      if (ok && stage === 'Publish PR') {
        turn = undefined;
        rows[0].phase = 'publishing';
      }
      resolve(ok);
    } };
    if (autoApprove) approval.decide(true);
  });
  function reportDevelopment(text: string) {
    if (rows[0].phase === 'reviewing') update(editors[1].i, 'completed');
    add({ author: 'Developer Mode', text });
    scroll = 0;
  }
  async function submit(question: string) {
    turn = new AbortController();
    busy = true; scroll = 0; resetRows();
    add({ author: 'You', text: question });
    let reply: Message | undefined;
    function preview(text: string) {
      if (!text || turn?.signal.aborted) return;
      rows[0].phase = 'replying';
      if (!reply) {
        reply = { author: 'Atlas', text };
        add(reply);
      }
      reply.text = text;
      cachedWidth = 0;
    }
    try {
      const signal = turn.signal;
      const greeting = localGreeting(question);
      if (!greeting) await refreshProject();
      const active = greeting ? undefined : project;
      const answer = await orchestrate(question, master, team.map(m => m.execute), update, {
        labels, history, signal, preview,
        projectFiles: active && rankedPaths(active.files, question, inspected).slice(0, 400),
        readableCount: active?.readable.length,
        mentionedFiles: active?.readable.filter(path => question.includes(path.split('/').at(-1)!)).slice(0, batchSize),
        largeTasks: team.map(member => !!member.edit || !!member.largeTasks),
        approveWorkers: detail => approve('Share source', 'Send these files to the listed workers for analysis?\n' + detail),
        onInspect: active && (async requested => {
          if (!active.readable.length) throw new Error('No eligible source files in this directory. Check the folder and Git ignore rules.');
          const paths = requested.length ? requested : rankedPaths(active.readable, question, inspected).slice(0, batchSize);
          if (paths.some(path => !active.readable.includes(path))) throw new Error('File outside inspection scope.');
          const tracked = new Set(active.files);
          const list = paths.map(path => path + (tracked.has(path) ? '' : ' (read only)')).join('\n');
          if (!await approve('Read source', 'Send ' + paths.length + ' of ' + active.readable.length +
            ' candidates to Atlas (local Codex) for analysis? Large files may be excerpted.\n' + list)) return;
          signal.throwIfAborted();
          rows[0].phase = 'reading';
          const inspection = await inspectSources(active, paths, signal);
          if (!inspection.files.length) throw new Error('No readable files in this batch. Check file sizes and permissions.');
          for (const file of inspection.files) inspected.add(file.path);
          const excerpts = inspection.files.filter(file => file.excerpt).map(file => file.path);
          add({ author: 'Atlas · Source', text: inspection.files.length + '/' + active.readable.length + ' files this turn' +
            (excerpts.length ? '\nExcerpts · ' + excerpts.join(', ') : '') +
            (inspection.skipped.length ? '\nSkipped · ' + inspection.skipped.join(', ') : '') });
          return inspection;
        }),
        onDevelopment: async plan => {
          if (pending) throw new Error('Apply or discard the pending proposal first.');
          const result = await guidedDevelopment(plan, {
            agents: editors.map(editor => editor.call),
            labels: editors.map(editor => labels[editor.i - 1]),
            status, approve, signal, project: active,
            applied: proposal => { session = proposal; },
            report: reportDevelopment,
          });
          update(0, 'completed');
          return result;
        },
      });
      lastAnswer = answer;
      history = (history + '\n' + JSON.stringify({ question, answer })).slice(-8000);
      if (reply) { reply.text = answer; cachedWidth = 0; }
      else add({ author: 'Atlas', text: answer });
    } catch (error) {
      if (reply) { reply.author = 'Atlas · incomplete'; cachedWidth = 0; }
      if (stopped()) return;
      rows.forEach((row, i) => {
        if (row.started !== undefined && row.ended === undefined) update(i, 'error');
      });
      add({ author: 'Error', text: error instanceof Error ? error.message : 'Request failed.', error: true });
    } finally { turn = undefined; busy = false; }
  }
  function preview() {
    if (!pending) throw new Error('No pending proposal.');
    if ('branch' in pending) add({ author: 'Developer Mode', text: pending.base + ' -> ' + pending.branch +
      '\n/test may share failing test names, locations and operators with the author for up to three reviewed repairs.' });
    add({ author: 'Change · ' + pending.file + ('testFile' in pending && pending.testFile ? ' + ' + pending.testFile : ''), text: pending.diff });
    if (project && 'branch' in pending) add({ author: 'Tests', text: projectInfo() });
    add({ author: project ? 'Atlas · Review' : 'Atlas · TypeScript OK', text: pending.review +
      '\nReview changes with ↑↓. /apply ' + pending.id + ' to save · /discard to reject.' });
  }
  async function codeCommand(line: string) {
    busy = true;
    scroll = 0;
    try {
      const command = line.split(/\s/, 1)[0];
      if (['/status', '/test', '/commit', '/push', '/pr', '/rollback', '/diff', '/discard'].includes(command) && line !== command) {
        throw new Error(command + ' takes no arguments.');
      }
      if (line === '/status') {
        add({ author: 'Developer Mode', text: await gitStatus(project?.cwd) });
      } else if (['/test', '/commit', '/push', '/pr', '/rollback'].includes(line)) {
        if (!session) throw new Error('Apply a /dev proposal first.');
        if (line === '/test') {
          resetRows();
          update(0, 'planning');
          turn = new AbortController();
          const passed = await session.testAndRepair(approve, reportDevelopment, turn.signal);
          update(0, passed ? 'completed' : 'stopped');
          return;
        }
        const result = await session.action(line, turn?.signal);
        if (line === '/rollback') session = undefined;
        add({ author: 'Developer Mode', text: result });
      } else if (line === '/discard') {
        pending = undefined;
        add({ author: 'Atlas', text: 'No pending changes.' });
      } else if (line === '/diff') {
        preview();
      } else if (command === '/apply') {
        if (!pending) throw new Error('No pending proposal.');
        const backup = await pending.apply(line.slice(6).trim());
        if ('action' in pending) {
          session = pending;
          add({ author: 'Developer Mode', text: 'Change applied. Backup: ' + backup + '\nNext: /test · /commit · /push · /pr · /rollback' });
        } else {
          add({ author: 'Atlas', text: 'Change applied. Restart to load it. Backup: ' + backup });
        }
        pending = undefined;
      } else {
        await refreshProject();
        if (pending) throw new Error('Apply the pending proposal first or use /discard.');
        resetRows();
        add({ author: 'You', text: line });
        update(0, 'planning');
        turn = new AbortController();
        const agents = editors.map(editor => editor.call);
        if (command === '/dev') {
          pending = await develop(line.slice(4).trim(), agents, status, undefined, turn.signal, project);
        } else if (project) {
          const [file, ...goal] = line.slice(8).trim().split(/\s+/);
          if (!goal.length) throw new Error('Usage: /improve <file> <goal>');
          pending = await improve(goal.join(' '), '', agents, status, project.root, turn.signal, false, { project, file });
        } else pending = await improve(line.slice(8), lastAnswer, agents, status, undefined, turn.signal);
        if (editors[1]) update(editors[1].i, 'completed');
        update(0, 'completed');
        preview();
      }
    } catch (error) {
      if (stopped()) return;
      rows.forEach((row, i) => {
        if (row.started !== undefined && row.ended === undefined) update(i, 'error');
      });
      add({ author: 'Changes', text: error instanceof Error ? error.message : 'Operation failed.', error: true });
    } finally { turn = undefined; busy = false; }
  }
  function renderRadar(width: number, height: number) {
    const lines = header('Agent Radar', width);
    const now = Date.now();
    const workers = rows.slice(1);
    const running = workers.filter(r => r.started !== undefined && r.ended === undefined).length;
    const completed = workers.filter(r => r.phase === 'completed').length;
    const failed = workers.filter(r => r.phase === 'error').length;
    const compact = height < 7 + workers.length * 3;
    const clip = (s: string, limit: number) => wrap(clean(s).replace(/\s+/g, ' '), limit)[0];
    lines.push('  ' + gold(running + ' running') + mint('  ' + completed + ' completed') + red('  ' + failed + ' failed'),
      '  ' + purple('Atlas') + dim('  ' + model + '  ') + activity(rows[0], now));
    workers.forEach((row, i) => {
      const member = team[i];
      const online = member.connected?.() ?? true;
      const state = activity(row, now);
      const room = Math.max(1, width - stripVTControlCharacters(state).length - 6);
      lines.push('  ' + (online ? mint('● ') : red('○ ')) + purple(clip(row.name, room)) + '  ' + state);
      const source = clip(member.label, compact ? Math.floor(width / 2) : width - 20);
      const connection = online ? mint('online') : red('offline');
      lines.push('    ' + dim(source) + ' ' + connection + (compact && row.task
        ? '  ' + clip(row.task, width - Math.floor(width / 2) - 14) : ''));
      if (!compact) lines.push('    ' + dim(clip(row.task, width - 4)));
    });
    while (lines.length < height - 2) lines.push('');
    lines.push(notice ? gold('  ' + clip(notice, width - 2)) : dim('─'.repeat(width)),
      '  ' + mint('F6') + ' Chat  ' + gold('F5') + ' Stop  ' + mint('F1') + ' Help  ' + mint('F2') + ' Team');
    return lines;
  }
  function view(width: number, height: number) {
    const lines = radar ? renderRadar(width, height) : header(details ? 'Contributions' : 'Chat', width);
    const mode = autoApprove ? ' F7 Auto Approve ON ' : ' F7 Auto Approve OFF ';
    lines[1] = dim('──') + (autoApprove ? gold(mode) : dim(mode)) + dim('─'.repeat(width - mode.length - 2));
    if (radar) return lines;
    const online = team.filter(member => member.connected?.() ?? true).length;
    if (width >= 64) lines[0] += dim('     ·     ') + mint(team.length ? online + '/' + team.length + ' available' : 'Atlas solo');
    const now = Date.now();
    const assigned = rows.slice(1).filter(r => r.started !== undefined);
    const count = assigned.filter(r => r.phase === 'completed').length;
    const summary = synthesis && width >= 66
      ? dim('   ' + (busy ? 'phase ' : 'synthesis ') + time((rows[0].ended ?? now) - synthesis)) : '';
    const progress = assigned.length && width >= 72
      ? mint('  ' + '━'.repeat(count * 2)) + dim('─'.repeat((assigned.length - count) * 2)) : '';
    lines.push('  ' + purple('Atlas') + '   ' + activity(rows[0], now) + progress +
      (assigned.length ? dim('  ' + count + '/' + assigned.length + ' answers') : '') + summary);
    team.forEach((member, i) => {
      const row = rows[i + 1];
      const online = member.connected?.() ?? true;
      const source = member.label.replace('@localhost', ' · local');
      const state = online ? activity(row, now) : red('disconnected');
      const text = '  ' + (online ? mint('● ') : red('○ ')) + row.name.slice(0, 12).padEnd(12) +
        dim(source) + '  ' + state + (member.live === false ? gold('  no telemetry') : '');
      const room = width - stripVTControlCharacters(text).length - 4;
      lines.push(text + (room > 12 && row.task ? dim('   ' + clean(row.task).replace(/\s+/g, ' ').slice(0, room)) : ''));
    });
    lines.push(dim('─'.repeat(width)));
    if (width !== cachedWidth) {
      cached = [];
      for (const msg of messages) {
        if (msg.detail && !details) continue;
        const ink = msg.error ? red : msg.detail ? gold : msg.author === 'You' ? mint : purple;
        cached.push('', '  ' + ink(msg.author), ...wrap(msg.text, width - 6).map(line => '  ' + ink('│') + ' ' + line));
      }
      cachedWidth = width;
    }
    const before = draft.slice(0, cursor).replaceAll('▌', '▍'), after = draft.slice(cursor);
    const field = wrap(before + '▌' + after, width - 6);
    const caret = field.findIndex(line => line.includes('▌'));
    const start = Math.max(0, Math.min(caret - 1, field.length - 3));
    const visible = field.slice(start, start + 3);
    page = Math.max(1, height - lines.length - visible.length - 3);
    scroll = Math.min(scroll, Math.max(0, cached.length - page));
    const end = cached.length - scroll;
    const body = cached.slice(Math.max(0, end - page), end);
    if (!cached.length && page >= 3) body.push('', '  ' + mint('Team ready.'), dim('  Ask Atlas a question.'));
    lines.push(...body);
    while (lines.length < height - visible.length - 3) lines.push('');
    lines.push(dim('─'.repeat(width)));
    visible.forEach((line, i) => lines.push((i ? '    ' : mint('  ❯ ')) + line.replace('▌', mint('▌'))));
    const hint = manual ? 'Enter /end on its own line to send' : scroll ? '↑ ' + scroll + ' lines above latest · End to return' :
      '↑↓ Scroll   ↵ Send   /improve   /reset';
    if (approval) {
      approval.visible = scroll === 0;
      lines.push(gold('  Approval · ' + approval.stage + '   ↑↓ Review'),
        mint(scroll ? '  End to return' : '  F8 Approve') + red('    Esc Decline'));
      return lines;
    }
    lines.push(notice ? gold('  ' + notice) : dim('  ' + hint),
      '  ' + mint('F1') + ' Help  ' + (width >= 60 ? mint('F2') + ' Team  ' : '') + mint('F3') + (details ? ' Chat  ' : ' Details  ') +
      gold('F5') + ' Stop  ' + (width >= (details ? 47 : 50) ? mint('F6') + ' Radar  ' : '') + mint('F10') + ' Exit');
    return lines;
  }
  return screen<void>(view, (key, text, finish) => {
    notice = '';
    if (key.name === 'paste-start') { paste = true; return; }
    if (key.name === 'paste-end') { paste = false; return; }
    if (!paste && key.name === 'f7') {
      autoApprove = !autoApprove;
      notice = autoApprove ? 'Auto ON · share files, edit, test, push PRs' : 'Auto OFF · F8 to approve each step';
      if (autoApprove) approval?.decide(true);
      return;
    }
    if (approval) {
      if (paste) return;
      if (key.name === 'escape') approval.decide(false);
      else if (key.name === 'f8' && approval.visible && !scroll) approval.decide(true);
      else if (key.name === 'f5') stopTurn();
      else if (key.name === 'up') scroll++;
      else if (key.name === 'down') scroll = Math.max(0, scroll - 1);
      else if (key.name === 'pageup') scroll += page;
      else if (key.name === 'pagedown') scroll = Math.max(0, scroll - page);
      else if (key.name === 'end') scroll = 0;
      return;
    }
    const enter = key.name === 'return' || key.name === 'enter';
    if (!paste && (key.name === 'f5' || key.name === 'escape')) { stopTurn(); return; }
    if (!paste && key.name === 'f10') {
      if (busy) { notice = 'Press F5 to stop the turn first.'; return; }
      return finish();
    }
    if (!paste && key.name === 'f6') { radar = !radar; return; }
    if (!paste && (key.name === 'f1' || key.name === 'f2')) radar = false;
    if (radar) return;
    if (!paste && (key.name === 'f1' || (enter && draft === '/help'))) {
      if (enter) { draft = ''; cursor = 0; }
      add({ author: 'Help', text: [
        'F2 · team    F3 or Tab · details    F5 or /stop · stop turn    F6 Radar    F10 or /exit · exit',
        '/team · workers    /reset · clear chat    /paste · multiline input',
        '/project · show project directory and test command',
        '/improve tui.ts <goal> · share source with local agents and the last answer with the author.',
        'F7 · toggle automatic F8 approvals, including pending requests, source sharing, tests, commits and draft PRs. /reset turns it off.',
        'Ask for a project change in chat. F8 approves the current step, Esc declines.',
        '/dev <slug> <file> <goal> · propose a change on a branch',
        '/diff · review    /apply <code> · save    /discard · reject',
        '/status · Git status    After /apply: /test · /commit · /push · /pr · /rollback',
      ].join('\n') });
      scroll = 0;
      return;
    }
    if (!paste && key.name === 'f2') return showTeam();
    if (!paste && (key.name === 'tab' || key.name === 'f3')) { details = !details; scroll = cachedWidth = 0; return; }
    if (!paste && key.name === 'up') { scroll++; return; }
    if (!paste && key.name === 'down') { scroll = Math.max(0, scroll - 1); return; }
    if (!paste && key.name === 'pageup') { scroll += page; return; }
    if (!paste && key.name === 'pagedown') { scroll = Math.max(0, scroll - page); return; }
    if (!paste && key.name === 'end') { cursor = draft.length; scroll = 0; return; }
    if (!paste && key.name === 'home') { cursor = 0; return; }
    if (!paste && key.name === 'delete') { draft = draft.slice(0, cursor) + draft.slice(cursor + (Array.from(draft.slice(cursor))[0]?.length ?? 0)); return; }
    const left = ['left', 'backspace'].includes(key.name ?? '')
      ? cursor - (Array.from(draft.slice(0, cursor)).pop()?.length ?? 0) : cursor;
    if (!paste && key.name === 'left') { cursor = left; return; }
    if (!paste && key.name === 'right') { cursor += Array.from(draft.slice(cursor))[0]?.length ?? 0; return; }
    if (!paste && key.name === 'backspace') {
      draft = draft.slice(0, left) + draft.slice(cursor); cursor = left; return;
    }
    if (!paste && key.ctrl && key.name === 'u') { draft = ''; cursor = 0; manual = false; return; }
    if (enter && !paste && (!manual || draft.endsWith('\n/end'))) {
      if (draft.trim() === '/stop') { draft = ''; cursor = 0; stopTurn(); return; }
      if (busy) { notice = 'Atlas is busy. Draft preserved.'; return; }
      const question = (manual ? draft.slice(0, -5) : draft).trim();
      if (question.length > 4000) { notice = '4000 characters max. Ctrl+U to clear.'; return; }
      manual = false; draft = ''; cursor = 0;
      if (!question) return;
      if (question === '/exit') return finish();
      if (question === '/paste') { manual = true; return; }
      if (/^\/(improve|dev|apply|discard|diff|status|test|commit|push|pr|rollback)(?:\s|$)/.test(question)) {
        void codeCommand(question);
        return;
      }
      if (question === '/reset') { autoApprove = false; inspected.clear(); pending = session = undefined; lastAnswer = history = ''; messages = []; resetRows(); cachedWidth = scroll = 0; return; }
      if (question === '/project') { add({ author: 'Project', text: projectInfo() }); scroll = 0; return; }
      if (question === '/team') return showTeam();
      void submit(question);
      return;
    }
    const insert = enter ? '\n' : text;
    if (!enter && /[\x00-\x1f\x7f-\x9f]/.test(insert)) return;
    if (draft.length + insert.length > 8000) { notice = 'Text too long. Ctrl+U to clear.'; return; }
    draft = draft.slice(0, cursor) + insert + draft.slice(cursor);
    cursor += insert.length;
  }, stopTurn);
}
