# Session Tree for Claude Code

See all your Claude Code sessions in one place in VS Code: which one is working, which one is waiting for you and which one has finished. Sort them into folders, tag them with labels and follow their sub-agents.

<img src="docs/images/demo.gif" width="860" alt="Session Tree in VS Code: sessions in folders change state live — one edits a file, one asks for permission to run the tests, one finishes and shows the beginning of Claude's reply; sub-agents start and finish under their session; the status bar counts working, waiting and finished sessions">

> Unofficial. Not affiliated with or endorsed by Anthropic. "Claude" is a trademark of Anthropic.

## Features

### Live status

Every session shows its state as it changes:

- **Working**: the icon blinks, and next to the title you see what the session is doing now ("Edit applePay.ts", "Run the tests").
- **Waiting for you**: an orange "?" for a permission, a question or a plan to approve ("Allow? Run the order tests").
- **Finished**: a green check, until you open the session. A turn that stopped on an API error (a usage limit, an overload) shows so too, with the reason.
- **No signal**: a dashed outline when Claude Code has gone quiet for a while.

A collapsed folder shows the most urgent state inside it. The status bar counts the sessions that are working, waiting and finished. Click the counter or press <kbd>⌥⌘J</kbd> (<kbd>Ctrl+Alt+J</kbd>) to go to the next session that is waiting for you. When you switch to a Claude tab, the tree selects its session, like the Explorer does for files.

### Folders and labels

Folders work like folders in the file explorer: you can nest them, drag and drop sessions into them and give them colours. Labels you make (In progress, Blocked, Testing, whatever fits your work) colour the session's name, and right-click → **Colour…** colours a session without a label. A new tree starts without labels: right-click a session → **Label** → **New Label…** makes the first one, and **Choose Label…** sets one. This works on several selected sessions at once.

Sessions in a folder are sorted by their last activity, newest first. To keep an order of your own, drag a session onto another one in the same folder: dragged down, it lands right below it; dragged up, right above it. It is pinned: a pin sticks in its icon and it keeps that place (say, the third), while the others move around it, newest first. <kbd>Alt+↑</kbd> / <kbd>Alt+↓</kbd> move the selected session one place. Right-click → **Unpin** puts it back among the others, and **Unpin All** on a folder does it for the whole folder. <kbd>F2</kbd> renames the selected folder or session, <kbd>Delete</kbd> (<kbd>⌘⌫</kbd>) deletes a folder.

Right-click a session → **Rename…** names it as `/rename` does in Claude Code: the new name shows in its tab, in `/resume` and here. **Open to the Side** opens it next to the editor in front, **Open in Terminal** resumes it in a terminal (`claude --resume`).

<img src="docs/images/label-menu.png" width="774" alt="Right-click menu of a finished session: Open Session, Open to the Side, Open in Terminal; Rename… (F2), Colour…, Label, Move to Folder…; Copy Session ID; Mark as Read, Hide Session; the Label submenu: Choose Label…, No Label, New Label…, Manage Labels…">

Right-click a session to **Mark as Unread** (it gets the green check again, so you come back to it) or **Mark as Read**, or to **Hide** it: it moves to **Hidden** at the bottom of the tree and counts nowhere until you unhide it or it does something. Hidden only in this tree: it stays in Claude Code's history (`/resume`).

### Second line

Optional: **… → View → Show Second Line**. Each session gets a row of its own under the title, using the full width of the view. It shows what the session is doing or asking, or for a finished session the beginning of Claude's reply. Quiet sessions get no second line, so the active ones stand out. Sub-agents get one too.

<img src="docs/images/second-line.png" width="360" alt="The tree with the second line on: under each session what it is doing, what it asks or the beginning of Claude's reply; under each sub-agent what it is doing or did last">

### Sub-agents

When Claude starts agents (with the Agent tool or a workflow), they appear under their session. For each agent you see what it is for, what it is doing now and for how long. Finished agents fold away after a few minutes.

A task Claude started in the background (a dev server, a long test run) shows under its session too, for as long as it runs, also when the session itself is quiet.

### All projects

Optional: **… → View → Show All Projects**. The tree then shows the sessions of every project, so a session waiting in another window is not missed. Other projects are read-only here. When you open one of their sessions, that project's window comes to the front.

<img src="docs/images/all-projects.png" width="360" alt="The tree with All Projects on: this window's project with its folders, then two other projects with their counts, one opened to show a session waiting for permission">

### Where it stopped

Hover over a session to see its ID, your last prompt, the beginning of Claude's reply, the git branch, the label and the sub-agents. On macOS VS Code shows tooltips after 1.5 seconds; `workbench.hover.delay` in your settings makes that shorter (for every tooltip of the window, not only the tree's).

<img src="docs/images/tooltip.png" width="610" alt="The tooltip of a session: its title in its label's colour with the session ID under it, its status in blue, git branch, label and sub-agents, your last prompt and the beginning of Claude's reply">

## Install

In VS Code, open **Extensions** and search for *Session Tree for Claude Code*, or run:

```sh
code --install-extension maciekv.session-tree-for-claude-code
```

It is on the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=maciekv.session-tree-for-claude-code) and on [Open VSX](https://open-vsx.org/extension/maciekv/session-tree-for-claude-code). Every release is also on [GitHub](https://github.com/maciekv/claude-session-tree/releases/latest) as a `.vsix`. Each one is built by GitHub Actions from its tag and has signed build provenance:

```sh
gh attestation verify session-tree-for-claude-code-<version>.vsix --repo maciekv/claude-session-tree
```

**Requirements:**

- VS Code 1.90 or later, with the Claude Code extension (sessions open through it).
- macOS, Linux or Windows. On Windows, live status needs [Git for Windows](https://git-scm.com/downloads/win), because Claude Code runs its hooks in Git Bash.

## Privacy

- Nothing leaves your computer. There is no telemetry.
- Sessions are read from Claude Code's own transcripts on disk (`~/.claude/projects`). The extension reads only what the tree and the tooltip need: the title, the time of the last message, the git branch, your last prompt and the beginning of Claude's last reply, and which tasks a session started in the background. Whether Claude Code is still running comes from its own list of running sessions (`~/.claude/sessions`).
- The extension changes nothing in Claude Code's files, with one exception you ask for: **Rename…** of a session that is not open anywhere adds one line at the end of its transcript, the same line Claude Code itself writes for `/rename`. A session open in a Claude tab is renamed by Claude Code itself.
- Live status comes from [Claude Code hooks](https://code.claude.com/docs/en/hooks). On first start the extension offers to add them to `~/.claude/settings.json`. It saves a backup first and keeps your existing hooks. Each hook only records the latest event of a session in `~/.claude/session-tree/state/`. It prints nothing and never stops Claude. To remove them, use **… → Remove Claude Code Hooks**.
- When you share your screen, turn off `sessionTree.showConversationInTooltip`, `sessionTree.showSessionActivity` and `sessionTree.showSubagents`. Also turn off the second line and All Projects, which show conversation text and the titles of every project's sessions.

What is read and written, in full: [details](docs/details.md#how-it-works).

## Settings

| Setting | Default | |
|---|---|---|
| `sessionTree.recentDays` | 7 | Sessions without a folder that were inactive for longer go under **Older** (not the pinned ones). |
| `sessionTree.staleMinutes` | 15 | A working session with no signal for this long shows "no signal". |
| `sessionTree.idleIcon` | conversation | Icon of idle sessions: `conversation`, `dot` or `none`. |
| `sessionTree.showConversationInTooltip` | true | Your last prompt and Claude's reply in the tooltip and on the second line. |
| `sessionTree.showSessionActivity` | true | What a session is doing or asking, next to its title or on the second line. |
| `sessionTree.showSubagents` | true | Sub-agents under their session, and the tasks it started in the background. |
| `sessionTree.showSecondLine` | false | A second line under each session. |
| `sessionTree.showSubagentSecondLine` | true | With the second line on, a second line under each sub-agent too. |
| `sessionTree.showAllProjects` | false | The sessions of every project in one tree. |
| `sessionTree.revealActiveSession` | true | When you switch to a Claude tab, select its session in the tree. |
| `sessionTree.animateWorkingTitle` | false | The title of a working session blinks in changing colours. |
| `sessionTree.showStatusBar` | true | Counters in the status bar. |

Nothing blinks or spins when VS Code's `workbench.reduceMotion` is on. Every command and menu is listed in the [details](docs/details.md#commands).

## Troubleshooting

Run **Session Tree: Check Setup** from the Command Palette, or from **…** in the view. The report shows whether Claude Code and the hooks are installed and running, the last event, and anything that switches the hooks off, and it tells you what to fix. It contains no titles or conversation text. Use **Copy Report** to paste it into an [issue](https://github.com/maciekv/claude-session-tree/issues/new?template=bug_report.yml).

## Limitations

- Sessions that were already running when the hooks were installed may need to be reopened.
- A session counts as "seen" when its tab is active. The tab is matched by the session's title: two sessions with the same title are not selected when you switch to their tab.
- A session started in a different folder (for example a separately opened git worktree) appears in that folder's window. With All Projects on, it appears as a project of its own.
- Remote windows (SSH, WSL, containers) are not included in All Projects.

## Contributing

Building, testing and releasing: [CONTRIBUTING.md](CONTRIBUTING.md). Bugs and ideas: [issues](https://github.com/maciekv/claude-session-tree/issues).
