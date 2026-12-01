# Session Tree for Claude Code

Keep many Claude Code sessions under control in VS Code:

- **Folders** — organize sessions like files: nested folders, drag & drop, rename, delete.
- **Live status** — see at a glance which session is working, waiting for you, or finished:
  - <span>⟳</span> working
  - 🔔 waiting for you (permission, question, plan approval)
  - ✓ finished — not seen yet (clears when you open the tab)
  - ⌚ no signal for a while (e.g. Claude was stopped)
- **Labels** — TODO / In progress / Testing / Done, or your own. Shown next to the session and as a coloured title.
- **One click** opens the session tab (or brings it to front).
- Counters in the status bar and a badge on the activity bar icon when something needs you.

> Unofficial. Not affiliated with or endorsed by Anthropic. "Claude" is a trademark of Anthropic.

## How it works

- Sessions are read from Claude Code's own transcripts (`~/.claude/projects/…`), only for the folder opened in the current window. Only titles are read — nothing else from your conversations.
- Live status comes from [Claude Code hooks](https://code.claude.com/docs/en/hooks). On first start the extension offers to add them to `~/.claude/settings.json`:
  - a backup of `settings.json` is saved next to it,
  - your existing hooks are kept,
  - each hook is one shell command that writes the latest event of a session to `~/.claude/session-tree/state/<session id>.json` (first 8 KB, overwritten every time), prints nothing and always exits 0.
- Folders, labels and "seen" state are stored in VS Code's workspace storage.
- Nothing leaves your computer. No telemetry.

Remove the hooks any time: **… → Remove Claude Code Hooks** in the view.

## Commands

| Where | Action |
|---|---|
| View title | New Claude Session, New Folder, Refresh, … → Install / Remove hooks |
| Folder (right click) | New Claude Session here, New Folder, Rename, Move to Folder…, Delete Folder |
| Session (right click) | Open, Set Label…, Move to Folder…, Copy Session ID |
| Drag & drop | Sessions and folders onto a folder or the empty area (top level) |

"New Claude Session" on a folder puts the next new session into that folder.

## Settings

- `sessionTree.recentDays` (7) — sessions without a folder, inactive longer than this, go under **Older**.
- `sessionTree.staleMinutes` (15) — a working session with no signal for this long is shown as "no signal".
- `sessionTree.showStatusBar` (true)

## Limitations

- Needs the Claude Code extension for VS Code (opening a session uses it).
- Live status needs a POSIX shell (macOS, Linux, WSL). Windows: planned.
- Sessions that were already running when hooks were installed may need to be reopened.
- "Seen" is detected by matching the active tab's title with the session title.
- Sessions started in a different folder (e.g. a git worktree opened separately) show up in that folder's window.

## Development

```sh
npm install
npm test          # compiles and runs unit tests (node:test)
npx @vscode/vsce package --allow-missing-repository
code --install-extension session-tree-for-claude-code-0.1.0.vsix
```
