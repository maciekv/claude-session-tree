# Changelog

## 0.20.0 (2027-01-02)

- **A colour for a session without a label.** Right click → **Colour…** gives a session's name one of the eight colours, as a folder gets one — also on several selected sessions. It wins over the colour of the session's label; **No colour** gives the label's back.
- **The tooltip shows the session ID right under the title**, not at the bottom. The title is in the session's colour, the status in its colour (working blue, waiting orange, finished green), the label in its own, your prompt and Claude's reply are marked in colour, and the times are grey. *Copy Session ID* says which ID it copied.
- **A tidier right-click menu.** Rename… and Colour… are the same items on folders and sessions, with <kbd>F2</kbd> shown next to Rename…. Mark as Read / Unread sits next to Hide Session at the end, not among the Open items. A session under **Hidden** can be opened from its menu too.

## 0.19.0 (2026-12-23)

- **Rename…** on a session (right click, or <kbd>F2</kbd>) names it as Claude Code's `/rename` does — its tab, `/resume`, Claude Code's list of sessions and this tree show the new name. A session open in a Claude tab is renamed by Claude Code itself (its tab comes to the front, Claude Code asks for the name). A session that is not open anywhere gets the line Claude Code writes for `/rename` at the end of its transcript; nothing else in it changes. One open in a terminal or another window is renamed there with `/rename`.
- **Open to the Side** opens a session in a tab next to the editor in front; **Open in Terminal** resumes it in a terminal (`claude --resume`), through Claude Code's own *Open in Terminal* — not for a session already open in Claude Code, and only in a trusted folder.
- A session's custom title is also read from the side file Claude Code keeps next to the transcript, in Claude Code's order: a long session renamed long ago keeps its name.
- **A conversation of 64–256 KB is read from its end again.** Since 0.6.2 such a transcript was read as if it ended after its first 64 KB: its last messages, its title set later, its last prompt and reply, whether it was interrupted came from its start.
- <kbd>F2</kbd> renames the selected folder or session.

## 0.18.0 (2026-12-21)

- **An order of your own.** Sessions are sorted by their last activity; to keep yours, drag a session onto another one in the same folder: dragged down, it lands right below it, dragged up, right above it. Only that session is pinned — a pushpin sticks in its icon — and it keeps that place (say, the third in the folder); the others move around it by their activity. <kbd>Alt+↑</kbd> / <kbd>Alt+↓</kbd> move the selected sessions one place. Right click → **Unpin** puts a session back among the others, **Unpin All** on a folder does it for the whole folder. A pinned session at the top level does not go under **Older**; moving it to another folder unpins it. With All Projects on, the other projects show their order read-only.
- **F2** renames the selected folder and **Delete** (<kbd>⌘⌫</kbd> on macOS) deletes it, as in the Explorer (it asks first). These keys and <kbd>Alt+↑</kbd> / <kbd>Alt+↓</kbd> work while the tree has the focus, not in its find field.

## 0.17.1 (2026-12-20)

- **A sub-agent in the background ends on time.** Claude Code's notice that an agent ended is read in all three forms it is written in — handed to Claude as a message, attached while Claude works, or only queued — not just the first. In recent transcripts most of these notices came only queued or attached: such an agent could stay listed as working until another sign of its end. Several notices in one line count, each.

## 0.17.0 (2026-12-20)

- **A turn stopped on an API error** (a usage or rate limit, an overload, a problem with the account) shows as finished, not seen yet, with the reason in the second line and the tooltip — no longer as working, then "no signal". Read from the error notice Claude Code writes into the transcript (no Stop hook event follows such a turn); the hooks stay as they are.
- **Tasks in the background, as Claude Code lists them.** With Claude Code 2.1.145 or later the Stop at the end of a turn lists what still runs in the background: that list now counts. A task started long before in a long session (further back than the transcript is read) gets its row too, and one that ended without a notice in the transcript goes. Without the list (an older Claude Code, a list cut off with a very long last reply), the transcript as before.

## 0.16.1 (2026-12-20)

- **The tree follows the Claude tab you switch to**, like the Explorer's "Auto Reveal": its session's row is selected — its folder, **Older** or project opened when needed — and the focus stays in the tab. Only a session of this window's project whose title no other session has, and not a hidden one; not on a change of the tree, nor when the window comes back to the front with the same tab. Turn off with `sessionTree.revealActiveSession`.
- **Tasks in the background.** When Claude ends its turn while something it started in the background goes on — a shell command such as a dev server or a long test run, an agent, a workflow, a monitor — each one that still runs gets a row under its session, "in the background", with how long it runs: a shell command by its description alone (else its program, never the command line), an agent by its description, a workflow as "Workflow", or just "Task" with `sessionTree.showSessionActivity` off. The row goes when Claude Code writes that the task ended, when a monitor's time is up, or when Claude Code's process of the session ends (its tasks end with it). The session's own status stays as it is — a dev server left running does not count as working. Its tooltip counts them ("2 tasks in the background"), and with the second line on a quiet session with such tasks says so. The rows follow `sessionTree.showSubagents`; a background agent already shown as a sub-agent is not listed twice; a hidden session shows none.
- **No default labels.** A new tree starts without labels: make your own with **Label → New Label…**, and **Label → Choose Label…** sets one. In a tree of an earlier version, the five default labels (To do, In progress, In review, Testing, Done) that are unchanged and that no session has are removed once; the ones in use, renamed or recoloured stay, and those still under their names keep their one-click items in the **Label** menu.
- A transcript that could not be read for a moment and came back unchanged no longer leaves its session out of the tree until it changes.

## 0.14.0 (2026-12-06)

- **Mark as Unread / Mark as Read.** Right click on a quiet session → *Mark as Unread*: it gets the green check of a finished session you have not seen yet — in the badge, the status bar counters, <kbd>⌥⌘J</kbd> (from the moment you marked it), a collapsed folder and the second line — so you come back to it. It stays so until you see it (open it, its Claude tab becomes the active one, or *Mark as Read*) or something happens in it (a new hook event of the session — not just its start or end, which a reload fires too — or of a sub-agent, a new message in its conversation — also one written while VS Code was closed; not a compaction Claude Code does on its own). With All Projects on, the other windows show and count it too, however long ago it was marked. *Mark as Read* on a finished session counts it as seen without opening it. Both on several selected sessions, and without the hooks too.
- **Hide Session.** Right click on a session that is not working or waiting for you → *Hide Session*: it moves to **Hidden**, a new group at the very bottom of the tree (after **Older**, collapsed at first, remembered as you leave it), and counts nowhere — not in the badge, the counters, <kbd>⌥⌘J</kbd>, its folder or project, nor in the other windows with All Projects on. Its folder and label stay: *Unhide Session* puts it back where it was. A hidden session that does something comes back by itself (not when Claude Code compacts it in the background). It is hidden only in this tree — nothing of Claude Code's is touched, and it stays in Claude Code's history (`/resume`).
- Check Setup counts hidden sessions apart.
- A session stopped with Esc no longer shows "no signal" after Claude Code compacts it in the background.

## 0.12.1

- **A new description** on the Marketplace and Open VSX: an animation of the tree at work and pictures of the second line, all projects, the Label menu and the tooltip, each feature in a few sentences. Everything in full detail (what is read and written, every command, Check Setup, limitations) moved to [docs/details.md](docs/details.md). No change to the extension itself.

## 0.12.0

- **What a session is doing, next to its title.** A working session shows its current tool in the same short line as a sub-agent — "Edit tree.ts", "Run the tests" (a shell command by its description alone) — and a waiting one what it asks: "Allow? Write .env", "Question: Auth method" (only the question's short header), "Plan to approve". With several sessions at once you see which one to answer first without opening it. It comes before the label (a narrow view cuts the end; the label still colours the name) and goes when the turn ends. The same rules as for sub-agents: file names, not paths; a shell command's description or its program, never the command line; no search terms. Turn off with `sessionTree.showSessionActivity` (for a shared screen, together with `sessionTree.showSubagents`). The tooltip says it too ("Now: …").
- **A second line under each session** — off by default: **… → View → Show Second Line** in the view, or `sessionTree.showSecondLine`. A row of its own right under the title, with the whole width of the view, so a narrow view no longer cuts what a session does. Working: its tool, "Thinking…" right after your prompt, or "A sub-agent is working" when only its agents are. Waiting, in orange: what it asks, or "A sub-agent is waiting for you". Finished and not seen yet: the beginning of Claude's last reply, or your last prompt when there is no reply yet. A quiet session (finished and seen) has no second line, so the sessions going on stand out; the line comes back when it works again. The text of the line is always grey. An icon says what kind of thing it is (a shell command, an edit, a search, a question, a plan…). The title then shows only the label. A click opens the session; dropping onto the line drops onto its session. Sessions under "Older" get none. A session row you collapse stays collapsed, also after a reload (kept apart from the folders and labels). Sub-agents get one too (`sessionTree.showSubagentSecondLine`, on with the second line; **… → View → Hide Second Line Under Sub-agents** turns it off): their row keeps the description and kind, the line says what the agent does or asks, or — finished — what it did last, dimmed (when known, else "Finished"). When a line changes, only that row is redrawn. The same privacy settings apply: what a session does only with `sessionTree.showSessionActivity`, the reply and your prompt only with `sessionTree.showConversationInTooltip` (otherwise the git branch) — the line shows them in the tree, so turn it off on a shared screen.
- **All projects in one tree** — off by default: **… → View → Show All Projects** in the view, or `sessionTree.showAllProjects`. Each project gets a row: this window's first, open, with its tree as before (all editable); below it every other project with a session active within `sessionTree.recentDays` or with something going on — working, waiting for you, finished, no signal — in alphabetical order and collapsed. A project row shows its counts and, collapsed, the icon of the most urgent state inside; the rows you open or close are remembered. Another project shows its folders, labels, statuses, sub-agents and second line as its own window does, without "Older", and is read-only here (*Open Session* and *Copy Session ID* only). Its session never opens in this window, where Claude would work in the wrong folder: the project's window comes to the front (VS Code opens it when it is not open) and opens the session — the windows pass a small request file, which one window takes. A window that has just opened waits for Claude Code to start before it opens the session; in Restricted Mode it asks you to trust the folder first. <kbd>⌥⌘J</kbd>, the badge and the status bar counters cover every project in the tree. Each window keeps a copy of its project's folders, labels and "seen" state in the extension's storage for the other windows (readable only by you); a project not opened with this version yet shows its sessions without folders and labels. Within one VS Code on one computer; nothing is read, written or watched while it is off. Check Setup says how many projects are shown.
- **A "View" submenu** in the view's **…** menu gathers the switches: the second line (for sessions, for sub-agents), sub-agents, all projects. Each reads Show or Hide by its state (VS Code has no check marks for extension commands).
- **Labels in one click.** Right click on a session → **Label** → To do, In progress, In review, Testing or Done, also on several selected sessions; below them *Other Label…* (your own labels, and a default one you renamed — VS Code menus come from the extension's manifest, so they cannot name them), *No Label*, *New Label…* and *Manage Labels…*. The tag icon on the row still opens the whole list.

## 0.10.0

- **Live status on Windows.** Claude Code runs hooks there in Git Bash, from Git for Windows. The extension finds it the same way — `CLAUDE_CODE_GIT_BASH_PATH`, then `C:\Program Files\Git`, then the `git` on `PATH` — offers the hooks when it is there and says how to get it when it is not. Check Setup runs the hook in that Git Bash and names it.
- Hooks, version 3: an event of a session starts two small programs instead of about nine. On Windows, where each one costs tens of milliseconds and the hook runs before and after every tool call, an event now takes about 100 ms instead of 200–300 ms (GitHub's Windows runner, Git Bash). In Git Bash, `~/.claude` is taken from `USERPROFILE`, as Claude Code does, also when `HOME` points elsewhere. An input without a session id writes nothing.
- Hooks now carry `onFailure: "continue"`. On Windows without Git Bash, Claude Code runs a hook in PowerShell and takes a failed one before a tool call as a block: a `settings.json` copied from a Mac would have stopped every tool call. Older hooks get it with the update on start — now also on Windows.
- A finished session no longer blinks as working when Claude Code compacts it in the background. Newer Claude Code versions compact a long, idle conversation shortly before its prompt cache expires (about 54 minutes after the last answer); the hooks took that compaction as work, nothing came after it, and the session showed as working for 15 minutes, as just active, and lost its "finished". The hooks no longer listen to compaction (the update on start takes that entry out of `settings.json`, other hooks on it stay), and a compaction written by older hooks is not taken as the session's state. The same went for `/compact` and for compaction when a session is resumed.
- CI runs the hooks in the real Claude Code (the latest, against a fake API — no key) on Linux and on Windows, with and without Git Bash, on every change and every Monday.
- A shorter overview in the README; building and releasing moved to CONTRIBUTING.md.

## 0.8.0

- On the Visual Studio Marketplace and Open VSX, as `maciekv.session-tree-for-claude-code`.
- Coming from the `.vsix` (`local-dev.session-tree-for-claude-code`): the folders and labels of every project opened with 0.6.4 are taken over, and the old copy can be uninstalled from the prompt.

## 0.6.4

- Gets ready for the Visual Studio Marketplace and Open VSX, where the extension will have a new id (`maciekv.session-tree-for-claude-code` instead of `local-dev.…`). VS Code keeps folders and labels separately for each extension id, so from this version on a copy of them is kept in VS Code's storage for every project folder you open. The Marketplace version takes them over the first time it starts in that folder and offers to uninstall this copy. **Before switching, open each project you use with Session Tree once with this version.**
- Windows: a new session that has no transcript yet now shows up (paths are compared without case: VS Code gives the drive as `c:`, Claude Code as `C:`). Tests run on Windows too — sessions, folders and labels work there; live status is not offered yet.
- Tooltips: "last signal now ago" now reads "last signal just now", and a sub-agent that has just started says "started just now" instead of "for now". Check Setup no longer says "now ago" either.
- An icon for the Marketplace, and screenshots in the README.
- Built and tested with Node 22.

## 0.6.3

- Sub-agents that hit an API error (usage limit, overload) or were stopped with Esc showed as working for 15 minutes, then as "no signal" for an hour. They now finish at once — also workflow agents whose run was stopped (even before their first answer), and background agents that Claude Code reports as stopped or failed, which leave no end mark in their transcript. An agent cut off long before its run file came (a stopped run resumed later) is no longer shown as just finished.
- Without sub-agent hook events (no hooks, or hooks of an older version), agents disappeared 10 minutes after they started and were never shown as finished, and agents of a session quiet for more than 3 hours were not shown at all. They now stay listed while they work, show "no signal" after a long silence, come back when they go on after more than an hour of quiet, and finish when their transcript ends.
- New sub-agents show at once — their folder is watched — instead of after up to 20 seconds.
- A sub-agent no longer overwrites what the session itself is doing: a "waiting for you" of the main thread was lost when an agent went on working. The session now waits when it or one of its agents waits, and works while one of its agents works; its tooltip says when that comes from a sub-agent and counts the agents by state (waiting and no-signal agents were counted as working).
- An agent waiting for your permission stays listed while it waits, up to a day (it disappeared after an hour). Claude Code's notification about that permission — sent without the agent's id — no longer makes the session itself wait: the hook keeps it out of the session's file, so this holds also after a reload and in a second window, and the session's own last event is kept. A question addressed to you (elicitation) always counts.
- The selection stays on a session row when its sub-agents come and go, also while the view is hidden. Only when a session gets its very first sub-agent does VS Code drop the selection; the list then selects the row again (this may scroll the list). A multi-selection loses that row.
- A finished agent that is resumed shows as working again right away; rewriting its meta file alone no longer counts as a resume. An agent moved to the background is no longer marked finished when the session's turn ends — also after a reload, however long ago it was moved. One whose final hand-back failed, or that refused, is no longer marked finished while it goes on (a refusal counts as the end after 5 minutes of quiet).
- The start time of a finished agent no longer jumps to the time it finished.
- Files written by the hook are readable only by you (existing ones are made private on start). When a sub-agent ends, the hook itself removes sub-agent files older than a day, also when VS Code is not running; it does less work for events of the main session. It leaves no temp file behind when a write fails, writes a sub-agent's event again when its folder was removed at that moment, and no longer exits with an error under sh / dash when it cannot write the note of an agent's permission question.
- Hooks now carry a version: from this version on, an older Session Tree (another window, editor or profile) no longer replaces hooks of a newer one, nor adds back an event the newer one left out — Install changes nothing then, and Check Setup says the hooks are from a newer version. Hooks of an older version also get the current matchers when they are updated. Session Tree 0.6.2 and earlier still replace newer hooks — update it everywhere that uses the same `~/.claude`.
- Events of a sub-agent that an older hook (0.6.2 and earlier) still writes into the session's file are no longer taken as the session's own.
- Updating the hooks keeps a symlinked `settings.json` a link, with its permissions. A link to a missing file, a read-only file (also behind a link) or one in a folder that cannot be written is left as it is, with no backup or temp file left behind. Check Setup says why and does not advise Install, which could only fail, and the install prompt is not shown for it.
- Two windows that update the hooks at the same moment both keep their backup and never remove each other's files; a window whose update failed because another one had just done it no longer reports an error.
- Rows of the Grep and WebSearch tools show only the tool, because patterns and queries can hold paths, e-mail addresses or secrets; WebFetch shows the host name of the page and Glob only the last part of its pattern. A shell command still shows its description, which is free text and can name what is searched for or a path; recent Claude Code versions search with shell commands, so on a shared screen turn off `sessionTree.showSubagents`. A shell command without a description shows only its program, found also behind quotes, escaped spaces and array-element assignments (`A[0]=… cmd`). A command whose program cannot be known for sure shows no program at all: a substitution like `$(…)` in a variable, an unknown option of `env`, `nohup` or `time`, a word with `=` that is not a plain assignment, or a leading `#` comment.
- Lighter refreshes: agents that finished hours ago are no longer read again, meta files are read once until they change, watchers of removed folders are dropped (and renewed when a folder is made again), and a failing file watch (e.g. the Linux inotify limit) is retried every 5 minutes and logged once. Temporary files left by a hook that was killed mid-write are removed after 10 minutes, and an empty sub-agent folder after a day.
- Check Setup also tests the sub-agent part of the hook and that its files are private.
- The weekly compatibility check now looks at the code that writes sub-agent payloads, sub-agent files and the end of a turn, not just at words that appear anywhere. For PreToolUse, PostToolUse and PermissionRequest it checks every place that builds the payload: each must pass the sub-agent's id, so a single one that stops doing it is reported for its event. It also checks the markers of background agents (moved to the background, task notifications, stopped by you) and the run file a workflow writes when it ends.

## 0.6.2

- **Sub-agents have their own icon**: one speech bubble with three dots lighting up in turn ("typing…"), in a colour of their own — sessions keep their two bubbles, so a working agent no longer looks like a working session. Waiting ("?") and no signal (dashed) use the same single bubble.
- Workflow agents (e.g. ultracode) and background agents were marked finished as soon as the main session's turn ended, while they were still running. They now stay working until they really end: their own end event, the hand-back at the end of their transcript, or the session closing.
- An agent that thought for more than 90 seconds without using a tool was marked finished. It now stays working; after a long silence it shows "no signal", like a session.
- When a session ended, its background agents went on showing as working. They are now finished with it — also after the session is resumed in the same window, unless they write again.
- The end of an agent was missed when a large attachment followed its last message in the transcript.
- A shell command without a description showed its first word — for `API_KEY=… npm test` that could be part of a secret. Only the program name is shown now (`npm`), with variables and wrappers like `env` or `nohup` skipped.
- Dropping a session onto a sub-agent row moved it to the top level; it now goes into the folder of that agent's session.
- Under a stream of events, refreshing the tree could keep being postponed; it now waits at most about a second.
- Finding agents no longer reads every workflow folder on each refresh (only recently changed ones, a full search at most once a minute), and the end of each transcript is read once until it changes.

## 0.6.1

- On Linux with VS Code 1.90, a finished sub-agent showed up only after the 20-second refresh: recursive file watching is unreliable there. Each sub-agent folder now has its own watcher.

## 0.6.0

- **Sub-agents under their session.** When Claude starts agents (Agent tool, workflows), the session opens up and lists them: the task, the kind (Explore, general-purpose, a workflow phase), what it is doing now — "Bash: Run the tests", "Edit tree.ts" — and how long it has been running. Working ones blink, an agent waiting for your permission shows "?", finished ones get a grey check and fold away after 3 minutes (at most 8 are kept). The session tooltip counts them. Click opens the session. Setting `sessionTree.showSubagents` turns it off.
- The hook also writes each sub-agent's latest event to `state/<session>.agents/<agent>.json`, and the end of a sub-agent (SubagentStop, newly hooked) only there — it never changes the status of the session. Hooks of earlier versions are updated on start, with a backup of `settings.json`.
- Only the file name and the description of a shell command are shown — never full paths or command lines.
- The weekly compatibility check also watches what this relies on (agent fields in hook events, sub-agent meta files).

## 0.5.0

- **Labels as board columns**: To do, In progress, **In review** (new), Testing, Done. Only the stages where something is happening are coloured — In progress blue, In review pink, Testing yellow; To do keeps the normal text colour and Done is dimmed, like a struck-through card. Orange and green stay reserved for the live status (waiting for you, finished), so a "Done" session no longer looks like a finished one.
- **Choose the colour of a label**: a new label asks for its colour (a free one is suggested), and *Manage Labels…* (in the label picker and the **…** menu of the view) renames, recolours or deletes labels. The pickers show the colours.
- Folders and labels share one palette of eight colours; pink and grey are adjusted so every two default labels stay apart also for red-green colour blindness (checked by `npm test`). The theme colour ids are now `sessionTree.color.*` (were `sessionTree.folder.*` in 0.4.0).
- Labels of earlier versions are converted once: unchanged default labels get the new names and colours ("TODO" → "To do"), "In review" is added, your own labels keep their name and get the nearest palette colour.

## 0.4.0

- **+ on a folder adds a sub-folder too**: next to "New Claude Session" there is "New Folder…", which creates the folder inside it.
- **Folder colours**: right-click a folder → *Folder Colour…* — red, orange, yellow, green, blue, purple, pink or grey (several folders at once too). The folder icon is filled with the colour and the name is shown in it; readable on light and dark themes. VS Code does not let extensions colour the row background, so this is the closest it gets.
- **A collapsed folder shows what is going on inside**: its icon becomes the icon of the most urgent session in it (sub-folders included) — waiting for you, finished, working (blinking) or no signal — so you know when to open it. The tooltip lists the counts.
- Folders remember whether they are collapsed (VS Code itself forgets it on reload).
- Folders have their own icons, drawn like the session icons; sessions line up with folders at every level.
- The folder summary also counts sessions with no signal.

## 0.3.3

- Status colours readable on light themes too: waiting and no signal were below 3:1 contrast; every icon colour is now at least 3.7:1 on Dark / Light Modern and Dark+ / Light+.
- Finished is sea-green, so it stays apart from waiting (orange) for red-green colour blindness.
- The working animation and the blinking title use only cool colours (blue, cyan, violet, magenta), so a working session never flashes the colour of finished, waiting or no signal.
- Tests guard all of this (`npm test`).

## 0.3.2

- Waiting and finished are easier to spot: the front bubble lights up — orange with "?", green with a check (cut out, so it works on any theme) — instead of a small corner badge.

## 0.3.1

- One icon set: waiting, finished and no signal are the conversation icon with one sign — an orange dot, a green check badge, a dashed amber outline — instead of a bell, a filled green circle and a watch.
- "No signal" says what it means: Claude Code may have stopped.

## 0.3.0

- **Check Setup** (Command Palette or **…** in the view): a report on Claude Code, the hooks (installed, current, running on this machine, last event), settings that switch hooks off (`disableAllHooks`, managed `allowManagedHooksOnly`), silent hooks, Restricted Mode and the transcripts of this folder — each problem with what to do. **Copy Report** gives text without conversation content, home folder as `~`.
- A log in the Output panel (*Session Tree for Claude Code*): start, hook install / update / removal, file watcher problems.
- Declares support for Restricted Mode (only reads Claude Code data) and no support for virtual workspaces.

## 0.2.0

- **Go to next session waiting for you**: ⌥⌘J (Ctrl+Alt+J), a click on the status bar counter or the bell in the view title. Questions and permission requests first, then finished sessions, longest waiting first; pressing again moves on.
- Status bar tooltip lists the sessions that need you.
- Session tooltip shows where it stopped: your last prompt, the beginning of Claude's reply (only when it answers that prompt) and the git branch. Setting `sessionTree.showConversationInTooltip` turns the conversation part off.
- Tested on VS Code 1.90.0 (the oldest supported) and the latest stable in CI.

## 0.1.8

- Title blinking is off by default (`sessionTree.animateWorkingTitle`); the blinking icon stays.
- "Settings" in the view's … menu opens this extension's settings.

## 0.1.7

- The title of a working session blinks in changing colours at random moments (setting `sessionTree.animateWorkingTitle`); nothing blinks when `workbench.reduceMotion` is on.

## 0.1.6

- Working sessions: the conversation icon with both bubbles blinking alternately in changing colours, each session with its own rhythm (8 variants) — instead of a loading spinner.

## 0.1.5

- Idle sessions show a conversation icon: bright when the session is open in a tab, dimmed when it is only history (setting `sessionTree.idleIcon`: conversation / dot / none).

## 0.1.4

- A window reload no longer resets session status: SessionStart (sent when Claude Code restores its tabs) keeps the status a session already has.
- Hooks installed by an older version are updated automatically (only this extension's entries; backup next to settings.json).

## 0.1.3

- Last activity comes from the last conversation message, not the file time: after a window reload Claude Code appends metadata to restored sessions, which made every session look active "1m" ago. Session start / end events no longer count as activity.

## 0.1.2

- Refreshes only what changed: a status change re-renders one row (and its folder's counts), a time badge updates only its own row; the whole tree refreshes only when the layout changes.

## 0.1.1

- Time since last activity is a right-edge badge (1m, ½h, 5h, 4d…), visible in a narrow view.
- "Turn on live status" row instead of a hint to the menu.
- No more blinking: the tree and colours refresh only when something visible changes; stable order of active sessions.

## 0.1.0

- Folders (nested, drag & drop), labels, live status from Claude Code hooks, status bar counters.
