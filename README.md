# Session Tree for Claude Code

Keep many Claude Code sessions under control in VS Code: folders, labels, and the live status of every session and its sub-agents.

![Session Tree in VS Code: sessions in coloured folders with labels, live status icons, sub-agents under a working session and counters in the status bar](docs/images/overview.png)

- **Folders** — nested, drag & drop, in colour. A collapsed folder shows the most urgent state inside it.
- **Live status** — working, waiting for you, finished, no signal. Next to the title: what a working session is doing now, what a waiting one asks.
- **Second line** (optional) — the same in a row of its own under the title, where a narrow view does not cut it; for a finished session not seen yet, the beginning of Claude's last reply; a quiet one has none.
- **All projects** (optional) — the sessions of every project in one tree, so one waiting in another window is not missed; a session of another project opens in its own window.
- **Sub-agents** under their session — what each one is doing now, and for how long.
- **Labels** — board columns (To do … Done) or your own, shown as the colour of the name.
- **Next session waiting for you** — <kbd>⌥⌘J</kbd> (<kbd>Ctrl+Alt+J</kbd>) or a click on the status bar counter.
- **Where it stopped** — hover a session: your last prompt, the beginning of Claude's reply, the git branch.
- **One click** opens the session's tab.

![The tooltip of a session: its status, git branch, label and sub-agents, your last prompt and the beginning of Claude's reply](docs/images/tooltip.png)

macOS, Linux and Windows. On Windows, live status needs [Git for Windows](https://git-scm.com/downloads/win) — Claude Code runs hooks in its Git Bash.

> Unofficial. Not affiliated with or endorsed by Anthropic. "Claude" is a trademark of Anthropic.

## Install

In VS Code: **Extensions** → search for *Session Tree for Claude Code*, or

```sh
code --install-extension maciekv.session-tree-for-claude-code
```

It is on the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=maciekv.session-tree-for-claude-code) and on [Open VSX](https://open-vsx.org/extension/maciekv/session-tree-for-claude-code), for editors that install from there.

**Coming from the `.vsix` (0.6.x, `local-dev.…`)?** Update it to 0.6.4 first and open each of your projects once: the Marketplace version takes over the folders and labels from it, then offers to uninstall the old copy.

Every release is also on [GitHub](https://github.com/maciekv/claude-session-tree/releases/latest) as a `.vsix`, built by GitHub Actions from its tag, with signed build provenance:

```sh
gh attestation verify session-tree-for-claude-code-<version>.vsix --repo maciekv/claude-session-tree
```

## In detail

- **Folders** — like files: nested folders, drag & drop, rename, delete. **+** and the folder button on a folder add a session or a sub-folder inside it. *Folder Colour…* (right click) gives a folder one of the eight label colours: its icon is filled with it and its name shown in it (VS Code does not let extensions colour the row background); themes can change them with `sessionTree.color.*` in `workbench.colorCustomizations`. A collapsed folder shows, instead of the folder icon, the most urgent state of its sessions — waiting for you, then finished, then working (blinking), then no signal — and remembers that it is collapsed.
- **Live status** — the same conversation icon in every state:
  - both bubbles blink — working
  - orange bubble with "?" — waiting for you (permission, question, plan approval)
  - green bubble with a check — finished, not seen yet (clears when you open the tab)
  - dashed amber outline — no signal for a while (Claude Code may have stopped)

  Next to the title of a working session: what it is doing now, the same short line as a sub-agent's, a shell command by its description alone ("Run the tests", "Edit tree.ts"). Next to a waiting one: what it asks — "Allow? Write .env", "Question: Auth method" (the question's short header), "Plan to approve". It comes before the label: a narrow view cuts the end of the line, and the label still shows as the colour of the name. Turn off with `sessionTree.showSessionActivity`.
- **Second line** — off by default: **… → View → Show Second Line** in the view (or `sessionTree.showSecondLine`). Each session then gets a row of its own right under its title, before its sub-agents, with the whole width of the view; the title keeps only the label. It says:
  - working: what it is doing now ("Edit tree.ts", "Run the tests"), "Thinking…" right after your prompt, or "A sub-agent is working" when only its agents are;
  - waiting, in orange: what it asks ("Allow? Write .env", "Question: Auth method", "Plan to approve"), or "A sub-agent is waiting for you";
  - finished, not seen yet: the beginning of Claude's last reply, or "You: …" with your last prompt when there is no reply yet;
  - no signal: what it was doing, or "No signal";
  - quiet (finished and seen): no second line at all — a line on every quiet session would bury the ones going on. It comes back as soon as the session works again.

  The text of the line is always grey; its icon keeps its colour (orange when it asks).

  An icon tells what kind of thing it is: a shell command, an edit, a file read, a search, a web page, a sub-agent, an MCP tool; a permission, a question, a plan. A click opens the session. Sessions under **Older** have no second line.

  Sub-agents get one too: their row keeps their description and kind, and the line under it says what the agent does now, what it asks (in orange), or — once it finished — what it did last, dimmed (when known, else "Finished"). Turn that part off with **… → View → Hide Second Line Under Sub-agents** (or `sessionTree.showSubagentSecondLine`): with many agents at once the tree gets tall. A session you collapse stays collapsed, also after a reload. The line follows the same privacy settings: what a session does only with `sessionTree.showSessionActivity`, the reply and the prompt only with `sessionTree.showConversationInTooltip` (otherwise the git branch). It puts conversation text in the tree, not just in a tooltip: turn it off on a shared screen.
- **All projects** — off by default: **… → View → Show All Projects** in the view (or `sessionTree.showAllProjects`). The tree then has one row per project:
  - first this window's project, open, with its tree as before — folders, sessions, **Older** — all editable;
  - below it every other project with a session active within `sessionTree.recentDays` or with something going on (working, waiting for you, finished, no signal), in alphabetical order and collapsed. Quiet projects are left out.

  A project row looks like a folder: its counts ("1 waiting · 2 working") and, collapsed, the icon of the most urgent state inside. Under another project: its folders (names, colours, nesting) and its sessions with their labels, statuses, sub-agents and second line, as its own window shows them, but without **Older**. Other projects are read-only here: no drag and drop, no folder or label commands — only *Open Session* and *Copy Session ID*; change them in their own window. A session of another project never opens in this window (Claude would work in the wrong folder): that project's window comes to the front — VS Code opens it when it is not open — and opens the session once Claude Code has started there (a folder in Restricted Mode asks to be trusted first). <kbd>⌥⌘J</kbd>, the badge and the status bar counters then cover every project in the tree. It shows the titles of all your projects' sessions (and with the second line, conversation text): turn it off on a shared screen.
- **Sub-agents** — when Claude starts agents (the Agent tool, workflows), the session opens up and shows them: what each one is for, its kind or workflow phase, what it is doing now ("Bash: Run the tests", "Edit tree.ts") and for how long. They have their own icon — one bubble with "typing" dots instead of the two bubbles of a session; one that needs your permission shows "?", finished ones get a grey check and fold away after a few minutes. Workflow and background agents stay listed until they really end, also after the session's turn is over. The session waits for you when one of its agents does, and works while one of them works. Turn off with `sessionTree.showSubagents`.
- **Labels** — shown next to the session and as the colour of its name. Only the stages where something is happening are coloured: To do keeps the normal text colour, Done is dimmed, and orange / green are left to the live status. Every label can be renamed, recoloured or deleted (*Manage Labels…*); a new label asks for its colour. Right click → **Label** sets one of the five default labels in one click, also on several selected sessions; your own labels (and a default one you renamed) are under *Other Label…* — VS Code builds menus from the extension's manifest, so it cannot list them by name there.
- **Next session waiting for you** — questions and permission requests first, then finished sessions, longest waiting first. Press again for the next one.
- Counters in the status bar and a badge on the activity bar icon when something needs you.

## How it works

- Sessions are read from Claude Code's own transcripts (`~/.claude/projects/…`), only for the folder opened in the current window (with All Projects on, also for the other projects with recent activity). Read: the title, the time of the last message, the git branch, your last prompt and the first ~280 characters of Claude's last reply (for the tooltip — turn off with `sessionTree.showConversationInTooltip`), and — to know when a sub-agent ends — the ids of agents moved to the background and Claude Code's notices that a background task ended (id and status only). Only the beginning and the end of each file are read.
- Live status comes from [Claude Code hooks](https://code.claude.com/docs/en/hooks). On first start the extension offers to add them to `~/.claude/settings.json` (on Windows, `%USERPROFILE%\.claude\settings.json`):
  - a backup of `settings.json` is saved next to it (`settings.json.session-tree-<time>-<id>.bak`),
  - your existing hooks are kept,
  - each hook is one shell command that writes the latest event of a session to `~/.claude/session-tree/state/<session id>.json` (first 8 KB, overwritten every time), prints nothing and always exits 0 — and is set to let Claude go on if it ever cannot run. Events of a sub-agent go to `<session id>.agents/<agent id>.json` instead, and never change the session's file; when a sub-agent ends, the hook removes such files older than a day, also when VS Code is not running (an agent asking for permission also leaves an empty `<agent id>.ask` file, so Claude Code's notification about it, which comes without the agent's id, does not replace the session's own event). All of them are readable only by you, like Claude Code's own transcripts.
- Sub-agents: their description and kind come from Claude Code's `subagents/*.meta.json` next to the transcript. For what an agent is doing, the tree shows only the name of the file it works on and, for a shell command, the one-line description that comes with it (up to 48 characters), or just its program when there is none. It never shows the command line. The Grep and WebSearch tools show only their name, WebFetch only the host name of the page, Glob only the last part of its pattern, and MCP tools their server and tool name. A shell command's description and an agent's own description are free text that Claude writes: they can name what is searched for, a file or a folder, and recent Claude Code versions search with shell commands (`grep`, `rg`, `find`) rather than the Grep tool. The line next to a working or waiting session (and the second line) follows the same rules; of a question it shows only its short header, never the question. On a shared screen, set `sessionTree.showSubagents` and `sessionTree.showSessionActivity` to `false`: no agent rows, no agent descriptions and nothing about what sessions and agents are doing; sessions keep their title and status. Also set `sessionTree.showConversationInTooltip` to `false` to hide your last prompt and Claude's reply — or simply hide the second line, which shows them in the tree.
- On Windows, Claude Code runs hooks in Git Bash (from [Git for Windows](https://git-scm.com/downloads/win)): the extension finds it the way Claude Code does — `CLAUDE_CODE_GIT_BASH_PATH`, then `C:\Program Files\Git`, then the `git` on `PATH` — and installs the hooks only when it is there. Without it, Claude Code runs hooks in PowerShell, where they cannot run.
- Folders (with their colour and collapsed state), labels and "seen" state are stored in VS Code's workspace storage; which session rows and project rows you collapsed, separately.
- All projects: while it is on, each window keeps a copy of its project — the paths of its folders and its workspace file, its folders, labels and which sessions you have seen, and whether the window is open (written again every minute: a window that ended without closing counts as closed a few minutes later) — in VS Code's storage of this extension (`globalStorage`, one folder for every window of this VS Code, readable only by you), and reads the other windows' copies. The sessions of the other projects come from `~/.claude/projects` and the hook state, by the same rules as this window's. A project that was not open in a window with All Projects on since 0.12 has no copy: its sessions show without folders and labels (named after the folder they ran in), and a finished one is not marked "not seen yet" — open it once and they appear. To open a session of another project, the window writes a small request file there; the window of that project takes it (one window only) and opens the session; a request nobody takes within two minutes is dropped. A window that runs an older version (updated, not reloaded yet) does not take requests: reload it. This works within one VS Code on one computer (all its windows and profiles): VS Code Insiders, other editors and a separate `--user-data-dir` keep their own copies and windows — their projects show only from the Claude Code data, without folders and labels, and opening one starts a new window here. Remote windows (SSH, WSL, containers) are not included. Turned off, nothing is read, written or watched any more; a copy already written stays, marked as closed.
- Nothing leaves your computer. No telemetry.

Remove the hooks any time: **… → Remove Claude Code Hooks** in the view.

## Commands

| Where | Action |
|---|---|
| View title | 🔔 Next session waiting for you (only when something waits), New Claude Session, New Folder, Refresh; in **…**: **View** → Show / Hide Second Line, Show / Hide Second Line Under Sub-agents, Show / Hide Sub-agents, Show All Projects / Show Only This Project; Manage Labels…, Settings, Check Setup, Install / Remove hooks |
| Keyboard | <kbd>⌥⌘J</kbd> / <kbd>Ctrl+Alt+J</kbd> — Go to Next Session Waiting for You |
| Status bar counter | Click → next session waiting for you; tooltip lists them |
| Folder (right click) | New Claude Session here, New Folder, Rename, Move to Folder…, Delete Folder |
| Session (right click) | Open, **Label** → To do / In progress / In review / Testing / Done, Other Label…, No Label, New Label…, Manage Labels…; Move to Folder…, Copy Session ID. The tag icon on the row opens the full label list |
| This window's project row (All Projects) | New Claude Session, New Folder (at its top level) |
| Session of another project (right click) | Open (in its window), Copy Session ID |
| Drag & drop | Sessions and folders onto a folder or the empty area (top level) |

"New Claude Session" on a folder puts the next new session into that folder.

## Settings

- `sessionTree.recentDays` (7) — sessions without a folder, inactive longer than this, go under **Older**.
- `sessionTree.staleMinutes` (15) — a working session with no signal for this long is shown as "no signal".
- `sessionTree.idleIcon` (conversation) — icon of idle sessions: `conversation` (bright when open in a tab, dimmed when only history), `dot` or `none`.
- `sessionTree.showConversationInTooltip` (true) — last prompt and reply in the tooltip (and on the second line); turn off if you share your screen.
- `sessionTree.showSessionActivity` (true) — what a working session is doing and what a waiting one asks, next to its title (or on the second line).
- `sessionTree.showSubagents` (true) — sub-agents under their session.
- `sessionTree.showSecondLine` (false) — a second line under each session (see above); it shows conversation text, so turn it off if you share your screen.
- `sessionTree.showSubagentSecondLine` (true) — with the second line on, a second line under each sub-agent too.
- `sessionTree.showAllProjects` (false) — the sessions of every project in one tree (see above).
- `sessionTree.animateWorkingTitle` (false) — the title of a working session blinks in changing colours.
- `sessionTree.showStatusBar` (true)

Nothing blinks or spins when VS Code's `workbench.reduceMotion` is on.

## Troubleshooting

Run **Session Tree: Check Setup** (Command Palette, or **…** in the view). It opens a report and says what to fix:

- Claude Code installed and active, or off because the folder is in Restricted Mode,
- the hooks: installed, the current version (or a newer one from another editor or profile), actually running on this machine (on Windows: in which Git Bash), the last event,
- a `settings.json` that is read-only or a link to a missing file (left as it is),
- settings that switch hooks off (`disableAllHooks`, managed `allowManagedHooksOnly`),
- whether Claude Code writes to sessions while no hook event arrives,
- where the transcripts of this folder are and whether their format is still understood.

The report has no titles, prompts or other conversation content, and your home folder is shown as `~` — **Copy Report** and paste it into an [issue](https://github.com/maciekv/claude-session-tree/issues/new?template=bug_report.yml). More detail: Output panel → *Session Tree for Claude Code*.

## Limitations

- Needs the Claude Code extension for VS Code (opening a session uses it).
- On Windows, live status needs Git for Windows (see above); folders and labels work without it.
- Sessions that were already running when hooks were installed may need to be reopened.
- "Seen" is detected by matching the active tab's title with the session title.
- Sessions started in a different folder (e.g. a git worktree opened separately) show up in that folder's window — with All Projects on, as a project of their own.
- All Projects: a project open as one folder among several in a multi-root workspace that never published a copy cannot be brought to the front: VS Code opens that folder in a new window. Claude Code may record a folder by its real path (`/private/tmp` for `/tmp`): such a project is not matched to the window that has it open.

## Contributing

Building, testing and releasing: [CONTRIBUTING.md](CONTRIBUTING.md). Bugs and ideas: [issues](https://github.com/maciekv/claude-session-tree/issues).
