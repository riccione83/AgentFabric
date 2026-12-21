import { memo, useEffect, useRef, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import Markdown from 'react-markdown';
import gfm from 'remark-gfm';
import highlight from 'rehype-highlight';
import {
  ArrowUp,
  ArrowUpRight,
  Asterisk,
  Check,
  ChevronDown,
  CirclePlus,
  Copy,
  FileCode2,
  Folder,
  FolderSearch,
  ListTree,
  MessageSquare,
  Moon,
  Network,
  PanelLeft,
  Paperclip,
  Plus,
  Radar,
  Search,
  Square,
  Sun,
  Terminal,
  Trash2,
  Users,
  X,
  Zap,
} from 'lucide-react';
import { Fabric, Mark, Scope, Star } from './visuals.tsx';

const key = location.hash.slice(1) || sessionStorage.getItem('studio-key') || '';
if (location.hash) {
  if (sessionStorage.getItem('studio-key') !== key) sessionStorage.removeItem('chats');
  sessionStorage.setItem('studio-key', key);
  history.replaceState(null, '', '/');
}

async function post(path: string, data: object = {}) {
  const response = await fetch('/' + path, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  if (!response.ok) throw new Error(await response.text());
  return response;
}
type Info = {
  project: string;
  directory: string;
  count: number;
  model: string;
  members: { label: string; online: boolean }[];
};
type Message = { role: 'You' | 'Atlas' | 'Activity' | 'Error' | 'Review'; text: string };
type Chat = { id: string; title: string; messages: Message[]; history: string };
type Approval = { id: string; stage: string; text: string };
type Event = {
  turn?: string;
  phase?: string;
  index?: number;
  name?: string;
  task?: string;
  answer?: string;
  preview?: string;
  report?: string;
  approval?: Approval;
  result?: string;
  error?: string;
};
const blank = (): Chat => ({ id: crypto.randomUUID(), title: 'New chat', messages: [], history: '' });
const prompts = [
  [
    FolderSearch,
    'Explore project',
    'Explain this project. Trace its main entry points and show how the modules work together.',
  ],
  [
    FileCode2,
    'Review code',
    'Review this project for bugs and missing tests. Cite files and prioritize the findings.',
  ],
  [ListTree, 'Plan a feature', 'Help me plan a new feature. Start by asking about my goals and constraints.'],
] as const;
function CopyText({ text }: { text: () => string }) {
  const [done, set] = useState(false);
  return (
    <button
      className="icon"
      title={done ? 'Copied' : 'Copy'}
      onClick={async () => {
        await navigator.clipboard.writeText(text());
        set(true);
        setTimeout(() => set(false), 1500);
      }}
    >
      {done ? <Check /> : <Copy />}
    </button>
  );
}
function Code({ children }: { children?: ReactNode }) {
  const ref = useRef<HTMLPreElement>(null);
  return (
    <div className="code">
      <CopyText text={() => ref.current?.innerText ?? ''} />
      <pre ref={ref}>{children}</pre>
    </div>
  );
}
const Reply = memo(function Reply({ text }: { text: string }) {
  return (
    <div className="markdown">
      <Markdown
        remarkPlugins={[gfm]}
        rehypePlugins={[highlight]}
        components={{
          pre: Code,
          img: ({ alt }) => <span>{alt}</span>,
          a: ({ href, children }) =>
            href && /^https?:\/\//i.test(href) ? (
              <a href={href} target="_blank" rel="noreferrer">
                {children}
              </a>
            ) : (
              <span>{children}</span>
            ),
        }}
      >
        {text}
      </Markdown>
    </div>
  );
});
function Entry({ m }: { m: Message }) {
  if (m.role === 'Activity' || m.role === 'Review')
    return (
      <details open={m.role === 'Review'}>
        <summary>{m.role === 'Review' ? 'Developer mode' : m.text.split('\n')[0]}</summary>
        <pre>
          {m.text.split('\n').map((line, i) => (
            <span key={i} className={line.startsWith('+') ? 'plus' : line.startsWith('-') ? 'minus' : ''}>
              {line}
              {'\n'}
            </span>
          ))}
        </pre>
      </details>
    );
  if (m.role === 'You') return <div className="user">{m.text}</div>;
  if (m.role === 'Error') return <div className="error">{m.text}</div>;
  return (
    <article>
      <div className="author">
        <Star size={20} /> Atlas <CopyText text={() => m.text} />
      </div>
      <Reply text={m.text} />
    </article>
  );
}
function AgentIcon({ label }: { label: string }) {
  return (
    <span className={'avatar ' + label.split('@')[0]}>
      {label === 'Atlas' ? <Star /> : label.startsWith('claude') ? <Asterisk /> : <Terminal />}
    </span>
  );
}
function App() {
  const [info, setInfo] = useState<Info>();
  const [online, setOnline] = useState(false);
  const [chats, setChats] = useState<Chat[]>(
    () => JSON.parse(sessionStorage.getItem('chats') || 'null') ?? [blank()],
  );
  const [id, setId] = useState(chats[0].id);
  const chat = chats.find((c) => c.id === id)!;
  const [draft, setDraft] = useState(''),
    [search, setSearch] = useState(''),
    [error, setError] = useState('');
  const [left, setLeft] = useState(innerWidth > 930),
    [right, setRight] = useState(innerWidth > 1120);
  const [light, setLight] = useState(localStorage.getItem('theme') === 'light');
  const [team, setTeam] = useState<number[]>([]),
    [busy, setBusy] = useState(false);
  const [auto, setAuto] = useState(false),
    [approval, setApproval] = useState<Approval>();
  const [rows, setRows] = useState<Record<number, Event>>({});
  const [log, setLog] = useState<string[]>([]);
  const [preview, setPreview] = useState(''),
    [modal, setModal] = useState('');
  const [nodes, setNodes] = useState<{ ip: string; slots: number }[]>([]);
  const [address, setAddress] = useState(''),
    [secret, setSecret] = useState(''),
    [node, setNode] = useState('');
  const [connecting, setConnecting] = useState(false),
    [attachment, setAttachment] = useState('');
  const input = useRef<HTMLTextAreaElement>(null),
    file = useRef<HTMLInputElement>(null),
    feed = useRef<HTMLDivElement>(null);
  const turn = useRef(''),
    automatic = useRef(false),
    follow = useRef(true);
  const members = info?.members ?? [];
  const explain = (e: unknown) => setError(e instanceof Error ? e.message : 'Connection failed.');
  const activity = (text: string) => setLog((prev) => [text, ...prev].slice(0, 12));
  useEffect(() => {
    post('info')
      .then((r) => r.json())
      .then((data: Info) => {
        setInfo(data);
        setOnline(true);
        setTeam(data.members.flatMap((m, i) => (m.online && m.label.endsWith('@localhost') ? [i] : [])));
        activity('Workspace connected');
      })
      .catch(explain);
    const timer = setInterval(() => {
      post('info')
        .then((r) => r.json())
        .then((data: Info) => {
          setOnline(true);
          setInfo(data);
          if (!turn.current) setTeam((prev) => prev.filter((i) => data.members[i]?.online));
        })
        .catch(() => setOnline(false));
    }, 10000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    try {
      sessionStorage.setItem('chats', JSON.stringify(chats));
    } catch {
      setError('Tab storage full. Delete older conversations to save new ones.');
    }
  }, [chats]);
  useEffect(() => {
    if (feed.current && follow.current) feed.current.scrollTop = feed.current.scrollHeight;
  }, [preview, chats, id, approval, busy]);
  useEffect(() => {
    if (input.current) {
      input.current.style.height = 'auto';
      input.current.style.height = Math.min(180, input.current.scrollHeight) + 'px';
    }
  }, [draft, chat.messages.length]);
  function save(next: Chat) {
    setChats((prev) => [next, ...prev.filter((c) => c.id !== next.id)].slice(0, 40));
  }
  function select(next: Chat) {
    if (busy) return;
    setId(next.id);
    setDraft('');
    setAttachment('');
    setRows({});
    setError('');
    follow.current = true;
    if (innerWidth <= 930) setLeft(false);
  }
  function newChat() {
    if (busy) return;
    const next = chats.find((c) => !c.messages.length) ?? blank();
    save(next);
    select(next);
    setSearch('');
    input.current?.focus();
  }
  function decide(a: Approval, ok: boolean) {
    setApproval(undefined);
    post('decide', { turn: turn.current, id: a.id, ok }).catch(explain);
  }
  function toggleAuto() {
    if (
      !automatic.current &&
      !confirm(
        'Auto Approve can share files with workers, apply edits, run tests, commit changes and publish draft pull requests. Enable for this tab, including any pending approval?',
      )
    )
      return;
    automatic.current = !automatic.current;
    setAuto(automatic.current);
    if (automatic.current && approval) decide(approval, true);
  }
  function stop() {
    if (turn.current) post('stop', { turn: turn.current }).catch(explain);
  }
  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (e.key === 'Escape') {
        setModal('');
        setSecret('');
        if (approval) decide(approval, false);
      }
      if (e.key === 'F7') {
        e.preventDefault();
        if (!e.repeat) toggleAuto();
      }
      if (e.key === 'F8' && approval) {
        e.preventDefault();
        decide(approval, true);
      }
      if (e.key === 'F5' && busy) {
        e.preventDefault();
        stop();
      }
      if (e.key === 'F6') {
        e.preventDefault();
        setRight(!right);
      }
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        setLeft(true);
        setTimeout(() => document.querySelector<HTMLInputElement>('#search')?.focus(), 50);
      }
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  });
  async function submit() {
    const question = draft.trim();
    if (!question || busy || !info || !online) return;
    setError('');
    setBusy(true);
    setRows({});
    setDraft('');
    setAttachment('');
    follow.current = true;
    const first = question.split(/(?<=[?!])\s|\n/)[0];
    let thread = {
      ...chat,
      title: chat.messages.length ? chat.title : first.length > 55 ? first.slice(0, 54) + '…' : first,
    };
    const add = (role: Message['role'], text: string) => {
      thread = { ...thread, messages: [...thread.messages, { role, text }].slice(-100) };
      save(thread);
    };
    add('You', question);
    let complete = false,
      partial = '';
    try {
      const response = await post('chat', { chat: id, question, history: chat.history, team });
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        const lines = (buffer + value).split('\n');
        buffer = lines.pop()!;
        for (const line of lines) {
          const event: Event = JSON.parse(line);
          if (event.turn) {
            turn.current = event.turn;
            activity('Atlas started a turn');
          }
          if (event.phase && event.index !== undefined) {
            const i = event.index === 0 ? -1 : team[event.index - 1];
            setRows((prev) => ({ ...prev, [i]: { ...prev[i], ...event } }));
            if (event.task) {
              add('Activity', 'Delegated to ' + event.name + '\n' + event.task);
              activity(event.name + ' started working');
            }
            if (event.answer) {
              add('Activity', event.name + ' · Contribution\n' + event.answer);
              activity(event.name + ' replied');
            }
          }
          if (event.preview) {
            partial = event.preview;
            setPreview(partial);
          }
          if (event.report) add('Review', event.report);
          if (event.approval) {
            if (innerWidth <= 1120) setRight(false);
            if (innerWidth <= 930) setLeft(false);
            const a = event.approval;
            if (automatic.current) {
              add('Activity', 'Auto-approved · ' + a.stage + '\n' + a.text);
              decide(a, true);
            } else {
              setApproval(a);
              follow.current = true;
            }
          }
          if (event.error) throw new Error(event.error);
          if (event.result) {
            thread = {
              ...thread,
              history: (thread.history + '\n' + JSON.stringify({ question, answer: event.result })).slice(
                -8000,
              ),
            };
            setPreview('');
            add('Atlas', event.result);
            complete = true;
            activity('Atlas replied');
          }
        }
      }
      if (!complete) {
        if (partial) add('Atlas', partial);
        add('Activity', 'Turn stopped');
        activity('Turn stopped');
      }
    } catch (e) {
      add('Error', e instanceof Error ? e.message : 'Request failed.');
    } finally {
      turn.current = '';
      setApproval(undefined);
      setBusy(false);
      setPreview('');
      setTimeout(() => input.current?.focus(), 50);
    }
  }
  function toggle(i: number) {
    if (busy) return;
    setTeam((prev) =>
      prev.includes(i) ? prev.filter((v) => v !== i) : prev.length < 4 ? [...prev, i] : prev,
    );
  }
  async function connect(scan = false) {
    setConnecting(true);
    setError('');
    try {
      if (scan) setNodes(await (await post('scan')).json());
      else {
        const data: Info = await (
          await post('connect', node ? { ip: node, secret } : { address, secret })
        ).json();
        setInfo(data);
        setModal('');
        setRight(true);
        activity('Remote worker connected');
      }
    } catch (e) {
      explain(e);
    } finally {
      setConnecting(false);
      setSecret('');
    }
  }
  async function attach(f?: File) {
    if (!f || busy) return;
    if (f.size > 4000 || /^(\.env|.*\.(pem|key)$)/i.test(f.name))
      return setError('Choose a small, non-sensitive text file (up to 4 KB).');
    const text = await f.text().catch(() => '\0');
    const next = draft + '\n\nFile ' + f.name + '\n' + text;
    if (next.length > 4000 || /[\0\uFFFD]/.test(text))
      return setError('Attachment must fit in the 4,000 character message.');
    setDraft(next);
    setAttachment(f.name);
    input.current?.focus();
  }
  const has = chat.messages.length > 0;
  const workers = team.filter((i) => members[i]?.online);
  const recent = chats.filter(
    (c) => c.messages.length && c.title.toLowerCase().includes(search.toLowerCase()),
  );
  const teamButton = (
    <button
      className="teamButton"
      title="Toggle Agent Radar"
      onClick={() => {
        setRight(!right);
        if (innerWidth <= 930) setLeft(false);
      }}
    >
      <Users />
      {workers.length} {workers.length === 1 ? 'agent' : 'agents'}
      <ChevronDown />
    </button>
  );
  return (
    <div className={'shell' + (light ? ' light' : '')}>
      {left && (
        <aside className="sidebar">
          <div className="brand">
            <Mark />
            <div>
              AgentFabric<small>STUDIO</small>
            </div>
            <button className="icon" title="Hide sidebar" onClick={() => setLeft(false)}>
              <PanelLeft />
            </button>
          </div>
          <button className="new" onClick={newChat} disabled={busy}>
            <Plus />
            New chat
          </button>
          <label className="search">
            <Search />
            <input
              id="search"
              placeholder="Search chats"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            <kbd>⌘ K</kbd>
          </label>
          <h4>Workspace</h4>
          <button className="workspace" onClick={() => setModal('Workspace')}>
            <Folder />
            <b>{info?.project ?? 'Connecting…'}</b>
            <ChevronDown />
          </button>
          <h4>Recent chats</h4>
          <div className="recents">
            {recent.map((c) => (
              <div key={c.id} className={c.id === id ? 'selected' : ''}>
                <button disabled={busy} onClick={() => select(c)}>
                  <MessageSquare />
                  <span>{c.title}</span>
                </button>
                <button
                  title="Delete conversation"
                  className="icon delete"
                  disabled={busy}
                  onClick={() => {
                    if (!confirm('Delete this conversation?')) return;
                    const remaining = chats.filter((x) => x !== c);
                    if (!remaining.length) remaining.push(blank());
                    setChats(remaining);
                    if (c.id === id) select(remaining[0]);
                  }}
                >
                  <Trash2 />
                </button>
              </div>
            ))}
            {!recent.length && <p>{search ? 'No matching chats' : 'No conversations yet'}</p>}
          </div>
          <div className="sidefoot">
            <i className={online ? '' : 'offline'} />
            {online ? 'Local session' : 'Disconnected'}
            <button
              className="icon"
              title="Toggle theme"
              onClick={() => {
                setLight(!light);
                localStorage.setItem('theme', light ? 'dark' : 'light');
              }}
            >
              {light ? <Moon /> : <Sun />}
            </button>
          </div>
        </aside>
      )}
      <main>
        <header>
          {!left && (
            <button
              className="icon"
              title="Open sidebar"
              onClick={() => {
                setLeft(true);
                if (innerWidth <= 930) setRight(false);
              }}
            >
              <PanelLeft />
            </button>
          )}
          <span className="title">{chat.title}</span>
          <button
            className={'auto ' + (auto ? 'on' : '')}
            aria-pressed={auto}
            onClick={toggleAuto}
            title="Toggle Auto Approve (F7)"
          >
            <Zap />
            Auto Approve
            <span className="switch" />
          </button>
          {!right && (
            <button className="icon" title="Open Agent Radar" onClick={() => setRight(true)}>
              <Radar />
            </button>
          )}
        </header>
        <div
          ref={feed}
          className={'feed ' + (has ? '' : 'empty')}
          onScroll={(e) => {
            const el = e.currentTarget;
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
          }}
        >
          {!has ? (
            <div className="welcome">
              <Fabric />
              <h1>What are we building?</h1>
              <p>Ask Atlas a question or bring your agents in to help.</p>
              <div className="prompts">
                {prompts.map(([Icon, title, prompt]) => (
                  <button
                    key={title}
                    onClick={() => {
                      setDraft(prompt);
                      input.current?.focus();
                    }}
                  >
                    <Icon />
                    <ArrowUpRight />
                    <b>{title}</b>
                  </button>
                ))}
              </div>
            </div>
          ) : (
            <div className="thread">
              {chat.messages.map((m, i) => (
                <Entry key={i} m={m} />
              ))}
              {preview && (
                <article>
                  <div className="author">
                    <Star size={20} /> Atlas
                  </div>
                  <Reply text={preview} />
                </article>
              )}
              {busy && !preview && !approval && (
                <p className="thinking">
                  <Star size={17} />
                  Atlas · {rows[-1]?.phase ?? 'thinking'}…
                </p>
              )}
            </div>
          )}
        </div>
        <footer>
          {error && !modal && (
            <div className="error">
              {error}
              <button onClick={() => setError('')}>
                <X />
              </button>
            </div>
          )}
          {approval ? (
            <div className="approval">
              <b>{approval.stage}</b>
              <pre>{approval.text}</pre>
              <div>
                <button onClick={() => decide(approval, false)}>Decline</button>
                <button className="primary" onClick={() => decide(approval, true)}>
                  Approve · F8
                </button>
              </div>
            </div>
          ) : (
            <div
              className="compose"
              onDrop={(e) => {
                e.preventDefault();
                void attach(e.dataTransfer.files[0]);
              }}
              onDragOver={(e) => e.preventDefault()}
            >
              <textarea
                ref={input}
                aria-label="Message Atlas"
                rows={1}
                placeholder="Ask Atlas anything…"
                value={draft}
                maxLength={4000}
                onChange={(e) => {
                  setDraft(e.target.value);
                  setAttachment('');
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void submit();
                  }
                }}
              />
              <div className="tools">
                <input
                  ref={file}
                  hidden
                  type="file"
                  onChange={(e) => {
                    void attach(e.target.files?.[0]);
                    e.target.value = '';
                  }}
                />
                <button className="icon" title="Insert text file" onClick={() => file.current?.click()}>
                  <Paperclip />
                </button>
                <span className="divider" />
                {teamButton}
                <span className="filename">{attachment}</span>
                <button
                  className="send"
                  title={busy ? 'Stop' : 'Send'}
                  disabled={!busy && (!draft.trim() || !info || !online)}
                  onClick={busy ? stop : submit}
                >
                  {busy ? <Square /> : <ArrowUp />}
                </button>
              </div>
            </div>
          )}
          <div className="note">
            Enter to send <span>·</span> Shift + Enter for a new line
          </div>
        </footer>
      </main>
      {right && (
        <aside className="radar">
          <header>
            <Radar />
            Agent Radar
            <button className="icon" title="Hide Agent Radar" onClick={() => setRight(false)}>
              <X />
            </button>
          </header>
          <div className="scroll">
            <Scope count={workers.length} working={busy} />
            <div className="radarLabel">
              <i />
              {workers.length} of {members.length} agents selected
            </div>
            <h4>Coordinator</h4>
            <div className="agent">
              <AgentIcon label="Atlas" />
              <div>
                <b>Atlas</b>
                <small>
                  {info?.model} · {!online ? 'Offline' : busy ? (rows[-1]?.phase ?? 'thinking') : 'Ready'}
                </small>
              </div>
              <i />
            </div>
            <h4>
              Workers{' '}
              <button
                title="Add remote worker"
                disabled={busy}
                onClick={() => {
                  setModal('Connect worker');
                  setError('');
                }}
              >
                <Plus />
              </button>
            </h4>
            {members.map(({ label, online }, i) => (
              <button
                key={label}
                disabled={busy || !online || (!team.includes(i) && team.length === 4)}
                aria-pressed={team.includes(i)}
                className={'agent ' + (team.includes(i) ? 'on' : '')}
                onClick={() => toggle(i)}
              >
                <AgentIcon label={label} />
                <div>
                  <b>{(busy && rows[i]?.name) || (label.startsWith('codex') ? 'Codex' : 'Claude')}</b>
                  <small>
                    {!online
                      ? 'Offline'
                      : (busy && rows[i]?.phase) ||
                        (label.endsWith('@localhost') ? 'Local' : label.split('@')[1])}
                  </small>
                </div>
                <span className="switch" />
              </button>
            ))}
            <button
              className="add"
              disabled={busy}
              onClick={() => {
                setError('');
                setModal('Connect worker');
              }}
            >
              <CirclePlus />
              Add worker
            </button>
            <h4>Activity</h4>
            {log.map((t, i) => (
              <div key={i} className="event">
                <i />
                {t}
              </div>
            ))}
          </div>
        </aside>
      )}
      {modal && (
        <div
          className="backdrop"
          onClick={() => {
            setModal('');
            setSecret('');
          }}
        >
          <section role="dialog" onClick={(e) => e.stopPropagation()}>
            <header>
              {modal}
              <button
                className="icon"
                title="Close"
                onClick={() => {
                  setModal('');
                  setSecret('');
                }}
              >
                <X />
              </button>
            </header>
            {modal === 'Workspace' ? (
              <div className="content">
                <Folder />
                <b>{info?.directory}</b>
                <p>{info?.count} inspection candidates</p>
                <p>
                  Start agentfabric --web from another directory to switch projects. Conversations stay in
                  this browser tab.
                </p>
              </div>
            ) : (
              <form
                className="content"
                onSubmit={(e) => {
                  e.preventDefault();
                  void connect();
                }}
              >
                <button type="button" disabled={connecting} onClick={() => connect(true)}>
                  <Network />
                  {connecting ? 'Working…' : 'Scan local network'}
                </button>
                {nodes.map((n) => (
                  <button type="button" key={n.ip} onClick={() => setNode(n.ip)}>
                    {n.ip} · {n.slots} slots
                  </button>
                ))}
                {node ? (
                  <button type="button" onClick={() => setNode('')}>
                    {node} <X />
                  </button>
                ) : (
                  <input
                    required
                    placeholder="Worker IPv4 or IPv4:port"
                    value={address}
                    onChange={(e) => setAddress(e.target.value)}
                  />
                )}
                <input
                  type="password"
                  required
                  autoComplete="off"
                  placeholder={node ? 'LAN session key' : 'Remote password'}
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                />
                {error && <div className="error">{error}</div>}
                <button className="primary" disabled={connecting}>
                  Connect
                </button>
              </form>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
createRoot(document.getElementById('root')!).render(<App />);
