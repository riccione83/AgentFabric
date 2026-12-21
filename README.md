# AgentFabric

**Coordinate Codex and Claude across machines from the terminal or a local browser.**

[![Node.js](https://img.shields.io/badge/Node.js-22.21%2B-417E38)](https://nodejs.org/) [![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Ask a question about a codebase, compare independent reviews, or take a small change from a proposal to a tested draft pull request.

Give Atlas a goal, optionally select up to four worker slots, and watch the assignments run in parallel. Atlas uses your local Codex CLI to plan the work, compare the replies, and write one answer in the language of your request.

[Quick start](#quick-start) · [Studio](#agentfabric-studio) · [Controls](#terminal-controls) · [Remote workers](#remote-workers) · [Windows workers](#windows-workers) · [Project inspection](#inspect-a-project) · [Code review](#assisted-code-changes-in-agentfabric) · [Development](#development)

> **Experimental.** Use trusted machines and prefer a private VPN across networks. Each CLI uses its own credentials and may send prompts or source code to its provider. Keep LAN ports private and restrict remote access to trusted controllers.

## Quick start

Use Node.js 22.21+ or 24, npm, and an authenticated Codex CLI on the controller. For a mixed team, install and sign in to a Claude CLI that supports `--safe-mode`. Terminal chat can run without npm dependencies. Run `npm ci` in the checkout for Studio and development.

In an interactive terminal at the root of your AgentFabric checkout, run

```sh
npm start
```

1. Wait for discovery to finish. Local slots work even when no LAN nodes appear.
2. Use **↑ / ↓** and **Space** to select Codex first and Claude second. Press **Enter**.
3. Give the two workers distinct assignments.

```text
Use both slots in parallel. Ask Apollo to propose three ways to show a stalled
worker in a terminal. Ask Hermes to list three reasons a healthy worker
might look stalled. Compare their findings and recommend one design.
```

Press **F3** to read assignments and individual replies while Atlas works. The chat shows elapsed time and completed assignments. A LAN heartbeat indicates that the worker is responsive. It cannot measure model progress.

## AgentFabric Studio

![AgentFabric Studio showing a formatted Atlas answer, Python code and Agent Radar](docs/studio.png)

After `npm ci`, run `npm run web` from the checkout. If you installed the launcher with `npm run setup`, open any project directory and run

```sh
agentfabric --web
```

Studio opens your browser automatically. Keep the terminal running, press Enter there to reopen the page, and use Ctrl+C to stop the local server. Use `agentfabric --atlas-model <id> --web` to pick a coordinator model.

- Atlas streams Markdown with headings, lists, tables and syntax-highlighted code. Copy an entire answer or an individual code block.
- In Agent Radar, toggle up to four workers. **Add worker** scans the LAN or connects by IPv4 and password. Click an assignment or contribution in chat to expand it.
- Start a new chat, filter recent conversations, or switch themes. The tab stores up to 40 chats with 100 messages each in session storage, subject to browser storage limits. The last 8,000 characters of each conversation provide context.
- Drop a small text file onto the composer to insert its contents into your message. The full prompt, including pasted text, is limited to 4,000 characters. Sending it shares that text with Atlas and potentially delegated workers.
- Use natural language for inspection or guided changes. Review the proposed scope and diffs before approving. F5 stops a turn, F6 toggles Radar, F7 toggles Auto Approve and F8 approves a request. Auto Approve starts off on each page load. Manual slash commands are available in the terminal.

Studio binds to `127.0.0.1:7480`. Its private launch link grants access to the workspace and should never be shared. One turn can run at a time. Reloading during a turn interrupts it. UI assets are bundled locally at startup. Restart Studio after changing them. AI providers still receive the prompts and files you share.

## Use AgentFabric in another repository

From the AgentFabric checkout on macOS or Linux, run `npm run setup` once. This links `~/.local/bin/agentfabric` to the checkout without overwriting another command. Keep the checkout in place on a branch containing the launcher. If necessary, add `~/.local/bin` to your PATH.

Open a terminal in the project or subdirectory you want to work on and run

```sh
agentfabric
```

Choose two local agents and ask for a change in chat. Use `/project` to check the scope and test command, or `agentfabric --project` to inspect them offline. Chat works outside Git. Guided edits require a clean Git repository and eligible tracked source files under the launch directory. Paths are relative to the Git root. Hidden paths, symlinks and files over 128,000 bytes are excluded from editing.

### Inspect a project

Try these prompts in the full-screen chat of another project.

```text
Explain how this project works. Trace the main entry point across modules
and cite the files you actually inspected.
```

```text
Read the other files. Ask Codex to review sensors.py and Claude to review
train.py in parallel. Explain how their interfaces fit together.
```

The local index covers supported source files, README files and common dependency manifests under the launch directory. It includes untracked files that Git does not ignore. Outside a repository, AgentFabric uses a temporary Git directory to apply ignore rules. Git must be installed. No files are staged. Hidden paths, common secret filenames and dependency directories are filtered. Symlinks, non-text files and files larger than 1 MiB are skipped during reading. Review the list carefully because filters cannot identify every secret.

| Step | What leaves the machine |
| --- | --- |
| Planning | Atlas receives the question, recent chat history, the candidate count and up to 400 tracked source paths. |
| Read source | **F8** sends the displayed selection to Atlas through the local Codex CLI. **Esc** cancels. |
| Share source | For parallel review, check each task, recipient and file list. A separate **F8** sends each worker its assigned material. A remote worker can forward it to its own provider. |

A batch covers up to 24 files with a shared budget of about 96,000 characters. Atlas marks excerpts and skipped files. Ask about other files to prioritize unseen paths, or name a module to focus on it. The index ranks the full list before limiting a batch. Use `/reset` to clear chat history and inspection progress. Large assignments require an updated network worker. Remote analysis cannot write to the controller's checkout.

### Make a reviewed change

Use only projects whose filenames can be shared with the planner. **F8** approves sharing selected contents, then applying the reviewed diff and running tests on a new branch. **Esc** declines the current step. Each change covers one implementation file and one existing or new test file. Publishing to GitHub requires separate approval.

AgentFabric looks for a test command from the current directory up to the Git root. It recognizes Node package scripts, Cargo, Go, Maven, Gradle and pytest, with fallbacks for JavaScript and Python. To specify your own executable and arguments in the launch directory, use e.g. `agentfabric --test-command python3 -m unittest`. Shell pipelines are unsupported. Install the project's dependencies first. Only approve tests in trusted projects. They run locally with your permissions and may cover the entire repository. Success depends on the command's exit code, so check that it discovers the proposed tests.

## How a turn works

```mermaid
flowchart LR
    U[Terminal] --> A[Atlas · local Codex]
    A --> R[Final answer]
    A --> P{Assign tasks}
    P --> C[Local Codex]
    P --> H[Local Claude]
    P --> W[LAN Codex slots]
    C --> S[Atlas · synthesis]
    H --> S
    W --> S
    S --> R
```

Atlas answers directly by default. Standalone greetings such as `Ciao`, `Buongiorno` and `Hello Atlas` get a fixed local reply without planning or model calls. A greeting followed by a request goes through normal routing. Ordinary direct replies take one model call. Project inspections include a separate analysis step. Selected workers are available on demand. Ask for a specific worker or a second opinion to request delegation. Press **Enter** without selecting anyone for an Atlas-only session. Guided edits still need two local agents.

In full-screen chat, Atlas keeps a local Codex app server running over stdio and streams direct answers and summaries as text arrives. A delegation message identifies each worker before it returns a result. Press **F5** to stop. Incomplete replies stay visible but are excluded from future context.

Each request uses a separate ephemeral read-only thread with the chat context managed by AgentFabric. The app server uses your local Codex configuration and authentication. If the server is unavailable before submission, Atlas falls back to the standard CLI without streaming. A submitted request is never automatically replayed. Plain chat and single runs still use the standard CLI.

To choose a GPT model for Atlas, launch `agentfabric --atlas-model <id>` using a model available to your local Codex CLI. Put this option first. It applies to planning, direct replies, source inspection and synthesis. Workers keep their own defaults. An unavailable model raises an error.

A regular delegated chat turn with *N* assignments normally makes *N + 2* calls including planning and synthesis. A single run with an explicit worker list requires one task per listed slot.

Each provider call has a five-minute deadline. SSH and LAN requests allow another 30 seconds. Atlas waits for all workers. In chat, if at least one reply arrives, Atlas synthesizes the available answers and is instructed to disclose missing contributions. Single runs require every reply. If all workers fail, Atlas reports their errors by name and skips synthesis.

## Terminal controls

The full-screen interface needs at least 48 columns and 15 rows. On macOS, hold **Fn** if the keyboard uses media controls by default.

| Context | Key or command | Action |
| --- | --- | --- |
| Team picker | ↑ / ↓ · Space · Enter | Navigate, toggle slots and confirm in selection order |
| Team picker | F3 | Connect a remote worker by IPv4 and password |
| Team picker | A · F4 or R | Toggle all when at most four slots are listed, or rescan |
| Chat | F1 or `/help` | Show shortcuts |
| Chat | F2 or `/team` | List selected workers |
| Chat | F3 or Tab | Toggle assignments and replies |
| Chat or Radar | F7 | Toggle Auto Approve, including a pending F8 request |
| Chat or Radar | F6 | Toggle Agent Radar without losing the draft or scroll position |
| Active turn | F5, Esc, Ctrl+C or `/stop` | Cancel the entire turn and keep the team |
| Chat | ↑ / ↓ · Page Up / Down · End | Scroll or jump to the latest message |
| Input | Ctrl+U · `/paste` | Clear the draft or begin multiline input. Finish with `/end` on its own line |
| Chat | `/reset` | Clear messages, context and any pending edit |
| Idle | F10 or `/exit` | End the session |

### Auto Approve

Press **F7** in chat, in Radar or while reviewing a request. Enabling it accepts a pending request immediately. The indicator below the title shows the current mode. Every session starts with Auto Approve off. Press **F7** again to restore manual approval for subsequent steps. `/reset` also turns it off.

**Auto Approve covers every F8 prompt.** This includes sending source to Atlas and selected local or remote workers, applying changes, running project tests and repairs, committing tested changes, pushing commits and opening a draft pull request. Use it only with trusted projects, workers and destinations. Each automatic decision is marked in chat. Review and test checks still apply. Manual commands such as `/apply <code>` stay manual. No pull request is merged automatically.

Switching the mode off does not cancel work already approved. Use **F5** to stop an active turn where possible. A push already in progress cannot be stopped from the chat.

**Agent Radar** shows Atlas and each worker, elapsed time, task, connection state and running, completed and failed counts. Network workers with telemetry also show the age of their last signal. Local availability indicates a configured slot, not a provider health check. Narrow layouts shorten task text. Press F6 to resume typing, or F1 or F2 to open help or the team in chat.

F5 preserves the draft. Older LAN workers may continue after cancellation. Stopping a request cannot reverse provider charges. The terminal keeps up to 100 messages and passes the last 8,000 characters of turn history to Atlas. AgentFabric keeps chat history in memory. Provider retention policies apply separately.

## Remote workers

Install the same AgentFabric revision on both machines. Each worker needs its own authenticated Codex CLI. A reachable IPv4 address is required. A private VPN between machines is the simplest option when they are behind different routers. AgentFabric does not provide a relay, traverse NAT or change firewall rules.

1. On the worker, run `npm run remote` from its AgentFabric directory in an interactive terminal. The default is four slots. Use `npm run remote -- 2` for two.
2. Confirm the local interface address or press **Ctrl+U** to replace it with the worker's VPN IPv4. The default port is TCP 7483. To change it, enter `IPv4:port`. Choose a unique random password of 16–128 characters using a password manager. Share it privately with the controller operator.
3. On the controller, start `agentfabric` and press **F3** in the team picker. Enter the reachable worker address, then the same password. The slots appear after authentication. Repeat **F3** for each additional worker.
4. Select up to four slots total with **Space** and press **Enter**. Chat, Radar, feedback and cancellation work as on the LAN. Source editing and review remain local. **F4** refreshes the picker and clears slot selection while retaining connected remote workers.

The remote listener is separate from LAN discovery. It binds to the specified interface for one controller session and stops on disconnect or after 30 idle minutes. Start it again to reconnect. The password is masked and never saved by AgentFabric. A preliminary TLS handshake reads a random public salt. Both peers derive a shared key with scrypt and authenticate with TLS 1.2 DHE-PSK. Anyone with the password can impersonate either side or submit tasks using the worker's account. Use a different password for each node. The listener allows eight concurrent connections and limits new TCP connections to 24 per minute, including preliminary handshakes.

For direct public IPv4 access, the worker port must already be reachable from the controller. Restrict ingress to the controller IP. Never expose LAN discovery, LAN pairing or support services. If the ISP uses carrier-grade NAT, prefer the VPN address. IPv6 and hostnames are not supported in the picker.

## Windows workers

1. Copy the project to a trusted Windows PC with Node.js and authenticated Codex.
2. Open `Start-Windows.cmd`. Choose **N** for an existing CLI or **Y** to install Codex 0.178.0 under `.codex-cli/`. The launcher prefers that private installation when present, tests Codex with one request, then offers four slots.
3. Leave the window open. On the controller, press **F4** in the picker and select the remote slots.
4. Verify the worker IP and enter the session key displayed on the PC. Keep the key private.

To skip the test request, use `npm run worker`. On a machine with multiple network interfaces, use `npm run worker -- 4 <private-ipv4>` with the actual interface address. Restart the worker for a new session.

| Connection | Transport | Purpose |
| --- | --- | --- |
| Discovery | UDP multicast, `239.255.74.82:7481` | Advertise available slots on the LAN |
| Session | TCP `7482`, TLS 1.2 with DHE-PSK | Pair with a fresh shared key, exchange tasks, receive status and request cancellation |

Discovery replies are unauthenticated. Each worker node accepts one controller session and disconnects after 30 minutes of inactivity. Current workers send a heartbeat every three seconds during a task. The UI warns after ten seconds of silence.

## Assisted code changes in AgentFabric

Install development dependencies with `npm ci`. In full-screen chat, select local Codex first and local Claude second. Try a small change before a larger feature.

```text
/improve src/tui.ts Add a short F1 help hint to the empty chat screen. Preserve the 48 × 15 layout.
```

| Stage | What happens |
| --- | --- |
| Author | The first local agent receives the selected source file, your goal and up to 4,000 characters of the latest Atlas answer. Use `/reset` first to omit that answer. |
| Check | AgentFabric validates up to eight unambiguous, non-overlapping replacements in one allowed TypeScript file. It type-checks a temporary copy without running generated tests or scripts. |
| Review | A second local agent, when selected, reviews the resulting source and diff. A rejection blocks the proposal. |
| Decide | Inspect `/diff`. Use `/discard` or enter `/apply <code>` with the confirmation code shown for that proposal. |
| Verify | AgentFabric checks for changed sources and backs up the original in `.backup-*/`. Review the saved change, run tests and restart to load it. |

LAN and SSH workers do not participate in this flow. Local CLIs may transmit the source to their providers. Share only code you are authorized to disclose. Model review and type checking can miss defects.

## Developer mode

### Ask Atlas in chat

The following examples cover the AgentFabric checkout itself, which uses its own TypeScript checks and test suite.

Start from a clean Git checkout with development dependencies installed and select two local agents. In full-screen chat, ask for a change in your own language.

```text
Add a count of idle workers to Agent Radar, test the change and open a draft pull request.
```

Atlas uses the planning turn to choose between discussion and development. It selects one allowlisted TypeScript module and suggests a branch name. For production changes, the author also writes one to five regression tests. Atlas appends these to `tests/test.ts` without replacing existing cases. The reviewer sees the code and new tests together. It has not read the full repository at this point. Check the proposed scope before proceeding.

With [Auto Approve](#auto-approve) off, use **F8** to approve the current step or **Esc** to decline. Scroll with the arrow keys or Page Up and Page Down. Return to the bottom with End to approve.

| Approval | What Atlas does next | If declined |
| --- | --- | --- |
| Share source | Sends the file and goal to the first local CLI for editing, checks TypeScript, then asks the second local CLI to review | No source shared |
| Apply & test | Creates the branch, applies the reviewed diff, runs the local test suite and commits only on success | No file or branch changes |
| Publish PR | Pushes the listed commits to GitHub and opens a draft PR, leaving merge to you | The commit stays local |

Read both diffs before approving execution. The commit is blocked unless every generated test reports a pass. Automatic repairs only edit the implementation, keeping the tests fixed. Tests can run edited code on your machine. If the local suite reports assertion failures, Atlas can try up to three repairs on the same file. It shares a short summary with the author (failing test names, locations and assertion operators). Each repair requires a TypeScript check, peer review and **F8** approval before another test run. This also applies to manual `/test`. Test files, runner errors, timeouts and permission failures skip automatic repair. If a repair is declined or the limit is reached, the uncommitted change stays on the branch for inspection or `/rollback`. Automatic publishing requires an authenticated GitHub CLI and one GitHub push URL for origin. Atlas prefers the starting branch when it is a known published ancestor. Otherwise it proposes a published ancestor from local Git references. Check the displayed target and earlier commits, especially when stacking changes.

### Manual controls

In a clean Git checkout, select two local agents and use the full-screen chat. The first proposes the change and its tests, and the second must approve both. A branch name is a lowercase slug of up to 60 characters. Choose a new name for each run.

```text
/dev welcome-hint src/tui.ts Show a concise F1 shortcut in the empty chat view.
```

1. Inspect the proposed base and branch, review and diff. Use `/discard` to leave Git untouched.
2. `/apply <code>` creates and checks out `feature/welcome-hint` from your current commit and saves the reviewed change. Inspect generated code before running it.
3. `/test` runs the local Node test suite, including the edited code it imports. `/commit` records the tested files. Before committing, `/rollback` restores the reviewed files and keeps the new branch checked out.
4. `/push` publishes the branch to origin. `/pr` uses an authenticated GitHub CLI to open a draft against the starting branch, which must also exist on GitHub. Neither command merges changes.

Use `/status` to see the current branch and working tree. Keep the session open through the workflow. Resetting chat or restarting loses the in-memory action state, while files and commits stay on disk. Manual edits or branch changes block subsequent actions. The application does not install Git, configure remotes or manage credentials.

## Other ways to run

**Plain chat** uses numbered selection. Pairing input in this mode is visible.

```sh
npm start -- --plain
```

**Single run** writes the final answer to stdout and status to stderr. Use a comma-separated list without spaces. Omitting the list lets Atlas answer directly or call a local Codex worker as needed.

```sh
npm start -- "Plan a release. Cover testing, rollout, documentation and rollback." codex,claude,codex,claude
```

**SSH** requires an existing host alias, a verified host key, non-interactive login and a project copy at `~/agentfabric` on the remote host. Node and the provider CLI must be available in the remote shell. Windows SSH execution remains unverified.

```sh
npm start -- "Identify two failure modes and suggest tests." codex,claude@lab
```

## Privacy and troubleshooting

- **No LAN nodes** — Check local network permission for the terminal, the selected IPv4 interface, multicast support and firewall rules. Rescan from the picker.
- **CLI detected but requests fail** — Verify authentication in the same terminal. Discovery checks CLI availability only. On macOS, AgentFabric also looks for the Codex binary bundled with ChatGPT.app.
- **Sensitive inputs** — A delegated task may include the full objective. Single-run prompts can appear in process listings. Codex uses a read-only sandbox that still permits reads. Windows CLI settings may enable additional tools. Claude runs with built-in tools disabled.
- **Optional support tools** — `Diagnose.cmd` and `Update.cmd` require a separately managed HTTPS support service, a trusted `support.pem` and an explicit `AGENTFABRIC_SUPPORT_IP`. Normal startup uses manual pairing. The support server and certificate are excluded from this distribution.

## Development

The project runs TypeScript directly through Node.js. There is no build step. The automated suites use local fixtures and require no AI credentials.

| Command | Purpose |
| --- | --- |
| `npm ci` | Install pinned Studio and development dependencies |
| `npm run check` | Run strict TypeScript checks |
| `npm test` | Exercise orchestration, terminal helpers, cancellation and assisted edits |
| `npm run test:studio` | Run the isolated browser test with Google Chrome installed |
| `npm run test:lan` | Exercise UDP discovery, TLS pairing, feedback and cancellation on loopback |

### Repository layout

| Location | Responsibility |
| --- | --- |
| [cli.mjs](cli.mjs) and [scripts/](scripts/) | Executable entry point and local setup |
| [studio/](studio/) and [src/studio.ts](src/studio.ts) | React browser UI and loopback HTTP server |
| [src/master.ts](src/master.ts) and [src/tui.ts](src/tui.ts) | Team selection, terminal chat and Radar |
| [src/atlas.ts](src/atlas.ts), [src/fabric.ts](src/fabric.ts) and [src/agent.ts](src/agent.ts) | Streaming, routing, delegation and CLI adapters |
| [src/project.ts](src/project.ts) | Project inventory, source selection and test detection |
| [src/developer.ts](src/developer.ts) and [src/improve.ts](src/improve.ts) | Reviewed edits, Git branches, tests and draft pull requests |
| [src/worker.ts](src/worker.ts), [src/discovery.ts](src/discovery.ts) and [src/lan.ts](src/lan.ts) | Worker runtime, discovery and TLS sessions |
| [tests/](tests/) | Application and loopback integration tests |

## Contributing

Keep changes focused. Include a regression test for behavior changes and update the relevant documentation. Run the strict type check and both test suites before submitting a pull request. Describe the operating systems and Node versions tested. Use synthetic fixtures and remove credentials, pairing codes, private paths and proprietary code from logs.

## License

AgentFabric is distributed under the [MIT License](LICENSE).
