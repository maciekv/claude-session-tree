import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Claude Code hooks that feed the live status. The hook is a tiny POSIX shell command:
 * it keeps the first 8 KB of the event (session id, event name, tool name come first),
 * drains the rest of stdin and atomically replaces <state dir>/<session id>.json — or, for an
 * event of a sub-agent, <state dir>/<session id>.agents/<agent id>.json. It prints nothing and
 * always exits 0, so it can never block or change Claude's work. Its files are private to the
 * user (umask 077), like Claude Code's own transcripts.
 *
 * On Windows Claude Code runs it in Git Bash, where starting a program costs tens of
 * milliseconds and the hook runs before and after every tool call: an event of a session starts
 * two programs (cut, mv) — the rest is done by the shell itself.
 */
export const MARKER = 'session-tree/state';

/**
 * Version of the hook command, kept in a no-op at its start. An older command of ours is
 * replaced on start; a newer one (another window or editor with a newer version) is left alone.
 */
export const HOOK_VERSION = 3;

export const HOOK_COMMAND =
  `: session-tree-hook v${HOOK_VERSION}; ` +
  'umask 077; ' +
  // Claude Code keeps ~/.claude in %USERPROFILE% on Windows; Git Bash's HOME can be set to another folder.
  'u=$HOME; case "$OSTYPE" in msys*|cygwin*) [ -n "$USERPROFILE" ] && u=$USERPROFILE;; esac; ' +
  'd="${CLAUDE_CONFIG_DIR:-$u/.claude}/session-tree/state"; ' +
  // The first 8 KB, and the rest of stdin read to its end, by one program: the event is one line.
  'h=$(LC_ALL=C cut -b 1-8192); ' +
  // The first "session_id" is the event's own (it comes first); a value that is not a plain id ends the hook.
  "case \"$h\" in *'\"session_id\":\"'*) s=${h#*\\\"session_id\\\":\\\"}; s=${s%%\\\"*};; *) exit 0;; esac; " +
  "case \"$s\" in ''|*[!0-9A-Za-z_-]*) exit 0;; esac; " +
  // A sub-agent's events carry its agent_id before "tool_input" (so text Claude is writing cannot
  // fake one). They go to <session>.agents/<agent>.json only: the extension folds the agents'
  // statuses into the session's, so they never hide a "waiting for you" of the session itself.
  'p=${h%%\\"tool_input\\"*}; ' +
  "a=; case \"$p\" in *'\"agent_id\":\"'*) a=${p#*\\\"agent_id\\\":\\\"}; a=${a%%\\\"*}; case \"$a\" in *[!0-9A-Za-z_-]*) exit 0;; esac;; esac; " +
  'if [ -n "$a" ]; then t="$d/$s.agents/$a.$$.tmp"; ' +
  // Written at once when the folder is there. The extension removes an empty <session>.agents
  // folder: if that happens between mkdir and the write, both are tried once more. A temp file
  // that is not renamed is removed.
  'if { { printf \'%s\' "$h" > "$t"; } 2>/dev/null || { mkdir -p "$d/$s.agents" && printf \'%s\' "$h" > "$t"; } 2>/dev/null || { mkdir -p "$d/$s.agents" && printf \'%s\' "$h" > "$t"; }; } && mv -f "$t" "$d/$s.agents/$a.json"; then ' +
  // When an agent ends, agent files older than a day go (also when the extension is not running).
  // When it asks for permission, <agent>.ask notes the time: Claude Code's Notification about it,
  // a few seconds later, carries no agent_id. (`true`, not `:` — a failed redirect of `:` ends sh.)
  `case "$p" in *'"hook_event_name":"SubagentStop"'*) (find "$d" -mindepth 2 -maxdepth 2 -type f -mmin +1440 -delete </dev/null >/dev/null 2>&1 &);; ` +
  `*'"hook_event_name":"PermissionRequest"'*) true > "$d/$s.agents/$a.ask";; esac; ` +
  'else rm -f "$t"; fi; exit 0; fi; ' +
  // SessionStart also fires when VS Code reloads and Claude Code restores its tabs:
  // keep the status the session already has (finished / waiting) instead of resetting it.
  `case "$h" in *'"hook_event_name":"SessionStart"'*) [ -f "$d/$s.json" ] && exit 0;; esac; ` +
  // That Notification about an agent's question (6 s after it, cancelled when answered) would
  // replace the session's own last event: dropped while an agent asked less than a minute ago —
  // also when the session wrote an event in between. Its own question in that minute loses
  // nothing: its PermissionRequest already says it waits. A quote in a string value is escaped,
  // so message text cannot fake the key.
  `case "$p" in *'"notification_type":"permission_prompt"'*) [ -n "$(find "$d/$s.agents" -name '*.ask' -mmin -1 2>/dev/null | head -n 1)" ] && exit 0;; esac; ` +
  '{ { printf \'%s\' "$h" > "$d/$s.$$.tmp"; } 2>/dev/null || { mkdir -p "$d" && printf \'%s\' "$h" > "$d/$s.$$.tmp"; }; } && mv -f "$d/$s.$$.tmp" "$d/$s.json" || rm -f "$d/$s.$$.tmp"; ' +
  'exit 0';

/** Why the automatic update of older hooks failed in this window (for Check Setup). */
export const upgradeState: { error?: string } = {};

/** The version of one of our hook commands (1: from before versions were marked, up to 0.6.2). */
export function hookVersion(command: string): number {
  const m = /^: session-tree-hook v(\d+);/.exec(command);
  return m ? Number(m[1]) : 1;
}

export interface HookSpec {
  event: string;
  matcher?: string;
}

/**
 * Only long-standing events, so older Claude Code versions accept the settings file.
 *
 * Not PreCompact (hooks up to 0.8 had it): Claude Code also compacts outside a turn — in the
 * background shortly before the prompt cache expires ("idle compaction"), on /compact, when a
 * session is resumed — and no event follows, so the session showed as working for nothing and its
 * "finished" was overwritten. Within a turn the session works anyway.
 */
export const HOOK_SPECS: HookSpec[] = [
  { event: 'SessionStart' },
  { event: 'UserPromptSubmit' },
  { event: 'PreToolUse', matcher: '*' },
  { event: 'PostToolUse', matcher: '*' },
  { event: 'PermissionRequest', matcher: '*' },
  { event: 'Notification', matcher: 'permission_prompt|elicitation_dialog' },
  { event: 'Stop' },
  { event: 'SubagentStop' },
  { event: 'SessionEnd' },
];

/** Our hooks on an event this version does not use (an older version had it). */
function oursOnDroppedEvents(settings: Settings): boolean {
  const hooks = settings?.hooks;
  if (!hooks || typeof hooks !== 'object') return false;
  return Object.entries(hooks).some(
    ([event, list]) => !HOOK_SPECS.some((s) => s.event === event) && Array.isArray(list) && list.some(entryHasOurs),
  );
}

type Settings = Record<string, any>;

/**
 * One of our hooks in settings.json. `onFailure: "continue"`: a hook that cannot run never stops
 * Claude. On Windows without Git Bash, Claude Code runs a command in PowerShell and, before a
 * tool call or a permission request, treats any exit but 0 or 2 as a block — so a settings.json
 * copied from another computer would stop every tool call. Older Claude Code versions ignore the field.
 */
export function hookEntry(command = HOOK_COMMAND): Record<string, unknown> {
  return { type: 'command', command, timeout: 5, onFailure: 'continue' };
}

const isOurs = (h: any): boolean => !!h && typeof h.command === 'string' && h.command.includes(MARKER);

function entryHasOurs(entry: any): boolean {
  return !!entry && Array.isArray(entry.hooks) && entry.hooks.some(isOurs);
}

export function hasOurHooks(settings: Settings): boolean {
  const hooks = settings?.hooks;
  if (!hooks || typeof hooks !== 'object') return false;
  if (ownedByNewer(settings, HOOK_VERSION)) return true; // it decides which events it needs
  return HOOK_SPECS.every((spec) => Array.isArray(hooks[spec.event]) && hooks[spec.event].some(entryHasOurs));
}

/**
 * Adds missing entries; keeps every existing hook untouched. Adds nothing to hooks of a newer
 * version (it may have dropped an event on purpose). Returns how many were added.
 */
export function addOurHooks(settings: Settings, command = HOOK_COMMAND): number {
  if (ownedByNewer(settings, hookVersion(command))) return 0;
  if (!settings.hooks || typeof settings.hooks !== 'object' || Array.isArray(settings.hooks)) settings.hooks = {};
  let added = 0;
  for (const spec of HOOK_SPECS) {
    const list: any[] = Array.isArray(settings.hooks[spec.event]) ? settings.hooks[spec.event] : [];
    if (list.some(entryHasOurs)) {
      settings.hooks[spec.event] = list;
      continue;
    }
    const entry: Record<string, any> = {};
    if (spec.matcher !== undefined) entry.matcher = spec.matcher;
    entry.hooks = [hookEntry(command)];
    list.push(entry);
    settings.hooks[spec.event] = list;
    added++;
  }
  return added;
}

/** Are any hooks of this extension installed (current or older version)? */
export function hasAnyOurHooks(settings: Settings): boolean {
  const hooks = settings?.hooks;
  if (!hooks || typeof hooks !== 'object') return false;
  return Object.values(hooks).some((list: any) => Array.isArray(list) && list.some(entryHasOurs));
}

function ourVersions(settings: Settings): number[] {
  const out: number[] = [];
  const hooks = settings?.hooks;
  if (!hooks || typeof hooks !== 'object') return out;
  for (const list of Object.values(hooks) as any[]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!entry || !Array.isArray(entry.hooks)) continue;
      for (const h of entry.hooks) if (isOurs(h)) out.push(hookVersion(h.command));
    }
  }
  return out;
}

/** The oldest version among our installed hook commands (undefined: none installed). */
export function oldestOurHookVersion(settings: Settings): number | undefined {
  const v = ourVersions(settings);
  return v.length ? Math.min(...v) : undefined;
}

/** The newest version among our installed hook commands (undefined: none installed). */
export function newestOurHookVersion(settings: Settings): number | undefined {
  const v = ourVersions(settings);
  return v.length ? Math.max(...v) : undefined;
}

/**
 * Hooks installed by a newer version of this extension (another window, editor or profile) own the
 * whole set: which events and matchers it has is that version's choice, not this one's.
 */
function ownedByNewer(settings: Settings, version: number): boolean {
  return (newestOurHookVersion(settings) ?? 0) > version;
}

/** Installed by an older version: an older command or a missing event. A newer command is left alone. */
export function ourHooksOutdated(settings: Settings, command = HOOK_COMMAND): boolean {
  if (!hasAnyOurHooks(settings)) return false;
  const version = hookVersion(command);
  if (ownedByNewer(settings, version)) return false;
  if (!hasOurHooks(settings) || oursOnDroppedEvents(settings)) return true;
  return ourVersions(settings).some((v) => v < version);
}

/**
 * Brings our older entries to the current version (command and matcher), takes ours off events this
 * version does not use and adds missing events; never touches other hooks, nor a set of a newer
 * version (a downgrade must not take their features away). Returns how many entries changed.
 */
export function upgradeOurHooks(settings: Settings, command = HOOK_COMMAND): number {
  let changed = 0;
  const version = hookVersion(command);
  if (ownedByNewer(settings, version)) return 0;
  const hooks = settings?.hooks;
  if (hooks && typeof hooks === 'object') {
    for (const [event, list] of Object.entries(hooks) as [string, any][]) {
      if (!Array.isArray(list)) continue;
      const spec = HOOK_SPECS.find((s) => s.event === event);
      if (!spec) {
        // an event an older version had: only our hooks go, and entries / the event left empty by that
        let removed = 0;
        const kept = list.filter((entry) => {
          if (!entry || !Array.isArray(entry.hooks) || !entry.hooks.some(isOurs)) return true;
          removed += entry.hooks.filter(isOurs).length;
          entry.hooks = entry.hooks.filter((h: any) => !isOurs(h));
          return entry.hooks.length > 0;
        });
        if (!removed) continue;
        changed += removed;
        if (kept.length) hooks[event] = kept;
        else delete hooks[event];
        continue;
      }
      for (const entry of list) {
        if (!entry || !Array.isArray(entry.hooks)) continue;
        let upgraded = false;
        for (const h of entry.hooks) {
          if (isOurs(h) && hookVersion(h.command) < version) {
            h.command = command;
            h.onFailure = 'continue';
            changed++;
            upgraded = true;
          }
        }
        // the matcher too, unless the entry also runs hooks of others (they keep their matcher)
        if (upgraded && spec && entry.hooks.every(isOurs)) {
          if (spec.matcher === undefined) delete entry.matcher;
          else entry.matcher = spec.matcher;
        }
      }
    }
  }
  return changed + addOurHooks(settings, command);
}

/** Removes only our hooks (and entries / events left empty by that). Returns how many were removed. */
export function removeOurHooks(settings: Settings): number {
  const hooks = settings?.hooks;
  if (!hooks || typeof hooks !== 'object') return 0;
  let removed = 0;
  for (const event of Object.keys(hooks)) {
    const list = hooks[event];
    if (!Array.isArray(list)) continue;
    const kept: any[] = [];
    for (const entry of list) {
      if (!entry || !Array.isArray(entry.hooks)) {
        kept.push(entry);
        continue;
      }
      const rest = entry.hooks.filter((h: any) => !isOurs(h));
      removed += entry.hooks.length - rest.length;
      if (rest.length) kept.push({ ...entry, hooks: rest });
      else if (entry.hooks.length === 0) kept.push(entry);
    }
    if (kept.length) hooks[event] = kept;
    else delete hooks[event];
  }
  if (Object.keys(hooks).length === 0) delete settings.hooks;
  return removed;
}

/**
 * The hook's files are private to the user, like Claude Code's own (hooks before 0.6.3 left them
 * readable by others): the state folder, its parent and everything in it, one level of sub-folders.
 */
export function makePrivate(dir: string): void {
  if (process.platform === 'win32') return;
  const fix = (p: string, mode: number): void => {
    try {
      const st = fs.lstatSync(p);
      if (st.isSymbolicLink() || st.uid !== process.getuid?.()) return; // not ours to change
      if ((st.mode & 0o077) !== 0) fs.chmodSync(p, mode);
    } catch {
      /* gone */
    }
  };
  fix(path.dirname(dir), 0o700);
  fix(dir, 0o700);
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return; // no state folder yet
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isFile()) fix(p, 0o600);
    else if (e.isDirectory()) {
      fix(p, 0o700);
      let names: string[] = [];
      try {
        names = fs.readdirSync(p);
      } catch {
        continue;
      }
      for (const f of names) fix(path.join(p, f), 0o600);
    }
  }
}

/**
 * A settings.json that is a link to nothing (e.g. dotfiles not cloned yet): the missing file at the
 * end of the links. Undefined for anything else.
 */
export function danglingLink(file: string): string | undefined {
  try {
    if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() || fs.existsSync(file)) return undefined;
    let p = file;
    for (let i = 0; i < 40; i++) {
      const st = fs.lstatSync(p, { throwIfNoEntry: false });
      if (!st?.isSymbolicLink()) break;
      p = path.resolve(path.dirname(p), fs.readlinkSync(p));
    }
    return p;
  } catch {
    return undefined;
  }
}

/**
 * Why settings.json cannot be written here, or undefined when it can: the file (or the file a link
 * points to) is read-only, or its folder is — the update writes a temp file next to it.
 */
export function notWritable(file: string): string | undefined {
  const w = (p: string): boolean => {
    try {
      fs.accessSync(p, fs.constants.W_OK);
      return true;
    } catch {
      return false;
    }
  };
  try {
    const st = fs.lstatSync(file, { throwIfNoEntry: false });
    if (st) {
      if (!fs.existsSync(file)) return undefined; // a link to nothing: see danglingLink
      const target = fs.realpathSync(file);
      const name = st.isSymbolicLink() ? `${file} (a link to ${target})` : file;
      if (!w(target)) return `${name} is read-only`;
      if (!w(path.dirname(target))) return `${name} is in a folder that cannot be written`;
      return undefined;
    }
    let dir = path.dirname(file);
    while (!fs.existsSync(dir) && path.dirname(dir) !== dir) dir = path.dirname(dir);
    return w(dir) ? undefined : `${dir} cannot be written, so ${file} cannot be created`;
  } catch {
    return undefined;
  }
}

const danglingError = (file: string, missing: string): Error => new Error(`${file} is a link to ${missing}, which does not exist`);

/** {} for a file that does not exist; throws for invalid JSON and for a link to nothing. */
export function readSettings(file: string): Settings {
  const missing = danglingLink(file);
  if (missing) throw danglingError(file, missing); // not an empty file: never written over
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, 'utf8');
  if (!text.trim()) return {};
  const parsed = JSON.parse(text); // throws on invalid JSON — the caller refuses to touch the file then
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('settings.json is not a JSON object');
  return parsed;
}

/**
 * Replaces the file atomically and keeps a backup of the old one next to it. A symlinked
 * settings.json (dotfiles) stays a link — the file it points to is replaced — and the file keeps
 * its mode (it can hold tokens). A link to nothing, a read-only file, or one in a folder that
 * cannot be written (e.g. a read-only store) is refused. On any error nothing is changed and no
 * file of this call is left. Returns the backup path.
 */
export function writeSettings(file: string, settings: Settings): string | undefined {
  const missing = danglingLink(file);
  if (missing) throw danglingError(file, missing);
  // A rename would replace it anyway: a file made read-only on purpose is left alone.
  const why = notWritable(file);
  if (why) throw new Error(why);
  let target = file;
  let mode: number | undefined;
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (st) {
    target = fs.realpathSync(file);
    mode = fs.statSync(target).mode & 0o7777;
  } else {
    fs.mkdirSync(path.dirname(file), { recursive: true });
  }
  // Names of this call only: two windows updating at once never write, rename or remove each other's files.
  const own = `${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  const tmp = `${target}.session-tree.${own}.tmp`;
  let tmpMade = false;
  let backup: string | undefined;
  try {
    const fd = fs.openSync(tmp, 'wx', mode ?? 0o600);
    tmpMade = true;
    try {
      fs.writeFileSync(fd, JSON.stringify(settings, null, 2) + '\n', 'utf8');
      if (mode !== undefined) fs.fchmodSync(fd, mode); // the umask applies on create
    } finally {
      fs.closeSync(fd);
    }
    if (mode !== undefined) {
      const name = `${file}.session-tree-${new Date().toISOString().replace(/[:.]/g, '-')}-${own}.bak`;
      fs.copyFileSync(target, name, fs.constants.COPYFILE_EXCL);
      backup = name;
    }
    fs.renameSync(tmp, target);
  } catch (err) {
    if (tmpMade) fs.rmSync(tmp, { force: true });
    if (backup) fs.rmSync(backup, { force: true });
    throw err;
  }
  return backup;
}

/** What the update of older hooks on start did. */
export interface StartUpgrade {
  /** Entries changed. */
  changed: number;
  /** The oldest version of our hooks before. */
  from: number;
  backup?: string;
  /** Why nothing was changed. */
  error?: string;
  /** The write failed, but another window or editor updated the hooks meanwhile: nothing to report. */
  doneElsewhere?: boolean;
}

/**
 * On start: brings hooks of an older version of this extension up to date. Undefined: nothing to
 * do. Settings that cannot be read throw — they are never touched. A write that failed is kept in
 * upgradeState for Check Setup (tried again on the next start).
 */
export function upgradeOnStart(file: string): StartUpgrade | undefined {
  upgradeState.error = undefined;
  const settings = readSettings(file);
  if (!ourHooksOutdated(settings)) return undefined;
  const from = oldestOurHookVersion(settings) ?? HOOK_VERSION;
  const changed = upgradeOurHooks(settings);
  if (!changed) return undefined;
  try {
    return { changed, from, backup: writeSettings(file, settings) };
  } catch (err) {
    const error = err instanceof Error ? err.message : String(err);
    let doneElsewhere = false;
    try {
      doneElsewhere = !ourHooksOutdated(readSettings(file));
    } catch {
      /* unreadable now: the write's error is what to report */
    }
    if (!doneElsewhere) upgradeState.error = error;
    return { changed: 0, from, error, doneElsewhere };
  }
}
