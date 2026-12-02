import * as fs from 'fs';
import * as path from 'path';

/**
 * Claude Code hooks that feed the live status. The hook is a tiny POSIX shell command:
 * it keeps the first 8 KB of the event (session id, event name, tool name come first),
 * drains the rest of stdin and atomically replaces <state dir>/<session id>.json.
 * It prints nothing and always exits 0, so it can never block or change Claude's work.
 */
export const MARKER = 'session-tree/state';

export const HOOK_COMMAND =
  'd="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/session-tree/state"; ' +
  'h=$(head -c 8192); cat >/dev/null; ' +
  `s=$(printf '%s' "$h" | LC_ALL=C grep -o '"session_id":"[0-9A-Za-z_-]*"' | head -n 1 | cut -d'"' -f4); ` +
  '[ -n "$s" ] || exit 0; ' +
  // A sub-agent's events carry its agent_id before "tool_input" (so text Claude is writing cannot
  // fake one): they also go to <session>.agents/<agent>.json. SubagentStop goes there only — the
  // end of a sub-agent must not change the status of the session.
  'p=${h%%\\"tool_input\\"*}; ' +
  `a=$(printf '%s' "$p" | LC_ALL=C grep -o '"agent_id":"[0-9A-Za-z_-]*"' | head -n 1 | cut -d'"' -f4); ` +
  'if [ -n "$a" ]; then mkdir -p "$d/$s.agents" && printf \'%s\' "$h" > "$d/$s.agents/$a.$$.tmp" && mv -f "$d/$s.agents/$a.$$.tmp" "$d/$s.agents/$a.json"; ' +
  `case "$p" in *'"hook_event_name":"SubagentStop"'*) exit 0;; esac; fi; ` +
  // SessionStart also fires when VS Code reloads and Claude Code restores its tabs:
  // keep the status the session already has (finished / waiting) instead of resetting it.
  `case "$h" in *'"hook_event_name":"SessionStart"'*) [ -f "$d/$s.json" ] && exit 0;; esac; ` +
  'mkdir -p "$d" && printf \'%s\' "$h" > "$d/$s.$$.tmp" && mv -f "$d/$s.$$.tmp" "$d/$s.json"; ' +
  'exit 0';

export interface HookSpec {
  event: string;
  matcher?: string;
}

/** Only long-standing events, so older Claude Code versions accept the settings file. */
export const HOOK_SPECS: HookSpec[] = [
  { event: 'SessionStart' },
  { event: 'UserPromptSubmit' },
  { event: 'PreToolUse', matcher: '*' },
  { event: 'PostToolUse', matcher: '*' },
  { event: 'PermissionRequest', matcher: '*' },
  { event: 'Notification', matcher: 'permission_prompt|elicitation_dialog' },
  { event: 'Stop' },
  { event: 'SubagentStop' },
  { event: 'PreCompact' },
  { event: 'SessionEnd' },
];

type Settings = Record<string, any>;

const isOurs = (h: any): boolean => !!h && typeof h.command === 'string' && h.command.includes(MARKER);

function entryHasOurs(entry: any): boolean {
  return !!entry && Array.isArray(entry.hooks) && entry.hooks.some(isOurs);
}

export function hasOurHooks(settings: Settings): boolean {
  const hooks = settings?.hooks;
  if (!hooks || typeof hooks !== 'object') return false;
  return HOOK_SPECS.every((spec) => Array.isArray(hooks[spec.event]) && hooks[spec.event].some(entryHasOurs));
}

/** Adds missing entries; keeps every existing hook untouched. Returns how many were added. */
export function addOurHooks(settings: Settings, command = HOOK_COMMAND): number {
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
    entry.hooks = [{ type: 'command', command, timeout: 5 }];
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

/** Installed by an older version: a different command or a missing event. */
export function ourHooksOutdated(settings: Settings, command = HOOK_COMMAND): boolean {
  if (!hasAnyOurHooks(settings)) return false;
  if (!hasOurHooks(settings)) return true;
  for (const list of Object.values(settings.hooks) as any[]) {
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (!entry || !Array.isArray(entry.hooks)) continue;
      for (const h of entry.hooks) if (isOurs(h) && h.command !== command) return true;
    }
  }
  return false;
}

/** Brings our entries to the current version; never touches other hooks. Returns how many entries changed. */
export function upgradeOurHooks(settings: Settings, command = HOOK_COMMAND): number {
  let changed = 0;
  const hooks = settings?.hooks;
  if (hooks && typeof hooks === 'object') {
    for (const list of Object.values(hooks) as any[]) {
      if (!Array.isArray(list)) continue;
      for (const entry of list) {
        if (!entry || !Array.isArray(entry.hooks)) continue;
        for (const h of entry.hooks) {
          if (isOurs(h) && h.command !== command) {
            h.command = command;
            changed++;
          }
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

export function readSettings(file: string): Settings {
  if (!fs.existsSync(file)) return {};
  const text = fs.readFileSync(file, 'utf8');
  if (!text.trim()) return {};
  const parsed = JSON.parse(text); // throws on invalid JSON — the caller refuses to touch the file then
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('settings.json is not a JSON object');
  return parsed;
}

/** Backs the file up next to itself, then replaces it atomically. Returns the backup path. */
export function writeSettings(file: string, settings: Settings): string | undefined {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let backup: string | undefined;
  if (fs.existsSync(file)) {
    backup = `${file}.session-tree-${new Date().toISOString().replace(/[:.]/g, '-')}.bak`;
    fs.copyFileSync(file, backup);
  }
  const tmp = `${file}.session-tree.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
  return backup;
}
