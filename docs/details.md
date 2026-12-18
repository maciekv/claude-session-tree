# Session Tree for Claude Code — details

How each part works, what is read and written, and every command. The short version is in the [README](../README.md).

## Features in detail

- **Folders** — like files: nested folders, drag & drop, rename, delete. **+** and the folder button on a folder add a session or a sub-folder inside it. *Folder Colour…* (right click) gives a folder one of the eight label colours: its icon is filled with it and its name shown in it (VS Code does not let extensions colour the row background); themes can change them with `sessionTree.color.*` in `workbench.colorCustomizations`. A collapsed folder shows, instead of the folder icon, the most urgent state of its sessions — waiting for you, then finished, then working (blinking), then no signal — and remembers that it is collapsed.
- **Live status** — the same conversation icon in every state:
  - both bubbles blink — working
  - orange bubble with "?" — waiting for you (permission, question, plan approval)
  - green bubble with a check — finished, not seen yet (clears when you open the tab, or with *Mark as Read*)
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
- **Labels** — shown next to the session and as the colour of its name. A new tree starts without labels: *New Label…* (right click → **Label**, or *Manage Labels…*) makes one and asks for its colour — the next free one is suggested, orange and green last, as they are left to the live status. Every label can be renamed, recoloured or deleted (*Manage Labels…*). Right click → **Label** → *Choose Label…* sets one, also on several selected sessions; the tag icon on the row opens the same list. VS Code builds menus from the extension's manifest, so it cannot list your labels by name there.

  Before 0.16 every tree started with five labels: To do, In progress, In review, Testing, Done. 0.16 removes, once, those a tree has as they came (name and colour unchanged) and that no session has; the others stay. Those a tree still has under their names stay in the **Label** menu in one click, with your own labels under *Other Label…* then.
- **Mark as Read / Mark as Unread** — right click on a session. *Mark as Unread* on a quiet one gives it the green check of a finished session you have not seen yet: it counts in the badge, the status bar and <kbd>⌥⌘J</kbd> (from the moment you marked it), a collapsed folder shows it, it leaves **Older**, and it gets the second line of a finished session. It stays so until you see it — open it from the tree or with <kbd>⌥⌘J</kbd>, its Claude tab becomes the active one, or *Mark as Read* — or until something happens in it (a hook event of the session other than its start or end (a reload fires those too) or of one of its sub-agents, a new message of its conversation — also one written while VS Code was closed, for instance in a terminal — or a sub-agent writing; not a compaction that Claude Code does on its own): then the usual rules decide, and a new finish is green anyway. *Mark as Read* on a finished session not seen yet counts it as seen, as if you had opened it. Both work on several selected sessions, and without the hooks too (every session is then quiet and can be marked). With All Projects on, the other windows show and count a session marked here the same way, however long ago you marked it.
- **Hide Session** — right click on a session that is not working or waiting for you (also on several at once). It leaves its place and is listed under **Hidden**, the last row of the tree after **Older** — collapsed at first, as you left it after that, with the number of sessions in it. A hidden session counts nowhere: not in the badge, the status bar, <kbd>⌥⌘J</kbd>, its folder or project, nor **Older**; with All Projects on, the other windows do not show it either (when they run 0.14 or later). It keeps its folder and label: *Unhide Session* (right click under **Hidden**) puts it back where it was — in its folder, or as usual when that folder was deleted meanwhile. One that does something after you hid it — a message in its transcript, a hook event of its own (other than its start or end, which a reload fires too) or of a sub-agent, a sub-agent writing — comes back by itself, and one that waits for you is never hidden; a compaction that Claude Code does on its own does not count, nor an old event that a larger `sessionTree.staleMinutes` shows as working again. A click on it under **Hidden** opens it as everywhere. It is hidden only in this tree: nothing of Claude Code's is changed, the session stays in Claude Code's history (`/resume`) and its hook state stays as it is.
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
- Folders (with their colour and collapsed state), labels, "seen" state, which sessions you marked as unread and which ones you hid are stored in VS Code's workspace storage; which session rows and project rows you collapsed, separately.
- All projects: while it is on, each window keeps a copy of its project — the paths of its folders and its workspace file, its folders, labels, which sessions you have seen, marked as unread or hid, and whether the window is open (written again every minute: a window that ended without closing counts as closed a few minutes later) — in VS Code's storage of this extension (`globalStorage`, one folder for every window of this VS Code, readable only by you), and reads the other windows' copies. The sessions of the other projects come from `~/.claude/projects` and the hook state, by the same rules as this window's. A project that was not open in a window with All Projects on since 0.12 has no copy: its sessions show without folders and labels (named after the folder they ran in), and a finished one is not marked "not seen yet" — open it once and they appear. To open a session of another project, the window writes a small request file there; the window of that project takes it (one window only) and opens the session; a request nobody takes within two minutes is dropped. A window that runs an older version (updated, not reloaded yet) does not take requests: reload it. This works within one VS Code on one computer (all its windows and profiles): VS Code Insiders, other editors and a separate `--user-data-dir` keep their own copies and windows — their projects show only from the Claude Code data, without folders and labels, and opening one starts a new window here. Remote windows (SSH, WSL, containers) are not included. Turned off, nothing is read, written or watched any more; a copy already written stays, marked as closed.
- Nothing leaves your computer. No telemetry.

Remove the hooks any time: **… → Remove Claude Code Hooks** in the view.

## Commands

| Where | Action |
|---|---|
| View title | 🔔 Next session waiting for you (only when something waits), New Claude Session, New Folder, Refresh; in **…**: **View** → Show / Hide Second Line, Show / Hide Second Line Under Sub-agents, Show / Hide Sub-agents, Show All Projects / Show Only This Project; Manage Labels…, Settings, Check Setup, Install / Remove hooks |
| Keyboard | <kbd>⌥⌘J</kbd> / <kbd>Ctrl+Alt+J</kbd> — Go to Next Session Waiting for You |
| Status bar counter | Click → next session waiting for you; tooltip lists them |
| Folder (right click) | New Claude Session here, New Folder, Rename, Move to Folder…, Delete Folder |
| Session (right click) | Open, Mark as Unread (a quiet one) or Mark as Read (a finished one not seen yet), **Label** → Choose Label… (in a tree that kept the default labels of earlier versions: those in one click, then Other Label…), No Label, New Label…, Manage Labels…; Move to Folder…, Copy Session ID, Hide Session (not on one that works or waits for you). The tag icon on the row opens the full label list |
| Session under **Hidden** (right click) | Copy Session ID, Unhide Session; a click opens it |
| This window's project row (All Projects) | New Claude Session, New Folder (at its top level) |
| Session of another project (right click) | Open (in its window), Copy Session ID |
| Drag & drop | Sessions and folders onto a folder or the empty area (top level); not onto **Hidden** or a session in it, and a hidden session is not dragged (it keeps its folder until it is unhidden) |

"New Claude Session" on a folder puts the next new session into that folder.

## Check Setup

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
- All Projects: a window that runs a version before 0.14 still shows the sessions another window hid, and shows the ones marked as unread there as quiet.
- All Projects: a project open as one folder among several in a multi-root workspace that never published a copy cannot be brought to the front: VS Code opens that folder in a new window. Claude Code may record a folder by its real path (`/private/tmp` for `/tmp`): such a project is not matched to the window that has it open.

## Coming from the `.vsix` (0.6.x)

The early `.vsix` builds were published as `local-dev.…`. Update it to 0.6.4 first and open each of your projects once: the Marketplace version takes over the folders and labels from it, then offers to uninstall the old copy.
