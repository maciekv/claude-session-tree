/**
 * Sub-agents of a session (Agent / Task tool, workflows), shown under the session in the tree.
 * Pure module: no VS Code imports, unit-tested.
 *
 * Sources:
 * - <project>/<session>/subagents/agent-<id>.meta.json (and workflows/<run>/agent-<id>.meta.json),
 *   written by Claude Code: description, agentType, workflowPhase, requestShape, finished (background
 *   agents only);
 * - the hook: every event of a sub-agent also goes to state/<session>.agents/<agent>.json, and
 *   SubagentStop only there (scripts in core/hooks.ts).
 */
import * as fs from 'fs';
import * as path from 'path';
import { field, HookEvent, statusFromEvent } from './status';

export type AgentStatus = 'running' | 'waiting' | 'stale' | 'done';

export interface AgentView {
  id: string;
  sessionId: string;
  description: string;
  /** agentType from the meta file: general-purpose, Explore, fork, workflow-subagent, … */
  type: string;
  /** workflowPhase of a workflow agent */
  phase?: string;
  /** started with run_in_background: the session's turn does not wait for it */
  background: boolean;
  model?: string;
  status: AgentStatus;
  startedAt: number;
  /** Last sign of life: hook event or transcript write. */
  lastAt: number;
  doneAt?: number;
  /** What it is doing (or did last): "Bash: Run tests", "Edit tree.ts", … */
  action?: string;
}

/** Finished agents stay under the session this long, then the list folds away. */
export const AGENT_LINGER_MS = 3 * 60 * 1000;
/** At most this many finished agents are shown (a workflow can finish dozens at once). */
export const AGENT_DONE_MAX = 8;
/** An agent without any sign of life for this long is dropped (it was killed or the window closed). */
export const AGENT_DROP_MS = 60 * 60 * 1000;
/** Without hook events, an agent counts as working while its transcript was written this recently. */
const NO_HOOK_ALIVE_MS = 90 * 1000;
/** Meta files / workflow folders changed this recently are scanned for agents that have not sent an event yet. */
const SCAN_WINDOW_MS = 10 * 60 * 1000;

const clip = (s: string, n: number): string => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

/**
 * A short, screen-share-safe line about a tool call: the file name, not the path; the
 * description of a shell command, or just its program — never the full command line.
 */
export function describeAction(text: string, toolName?: string): string | undefined {
  if (!toolName) return undefined;
  const at = text.indexOf('"tool_input"');
  const rest = at >= 0 ? text.slice(at) : '';
  const f = (name: string) => (rest ? field(rest, name) : undefined);
  const base = (p?: string) => (p ? clip(path.basename(p), 40) : undefined);
  const mcp = /^mcp__(.+?)__(.+)$/.exec(toolName);
  const name = mcp ? `${mcp[1]}: ${mcp[2]}` : toolName;
  let detail: string | undefined;
  switch (toolName) {
    case 'Bash': {
      const d = f('description');
      const c = f('command');
      detail = d ? clip(d, 48) : c ? clip(c.trim().split(/\s+/)[0] ?? '', 24) : undefined;
      return detail ? `Bash: ${detail}` : 'Bash';
    }
    case 'Read':
    case 'Edit':
    case 'Write':
    case 'MultiEdit':
      detail = base(f('file_path'));
      break;
    case 'NotebookEdit':
      detail = base(f('notebook_path'));
      break;
    case 'Grep':
    case 'Glob':
      detail = f('pattern') ? clip(f('pattern')!, 30) : undefined;
      break;
    case 'WebFetch': {
      const u = f('url');
      try {
        detail = u ? new URL(u).hostname : undefined;
      } catch {
        detail = undefined;
      }
      break;
    }
    case 'WebSearch':
      detail = f('query') ? clip(f('query')!, 40) : undefined;
      break;
    case 'Agent':
    case 'Task':
      detail = f('description') ? clip(f('description')!, 40) : undefined;
      break;
  }
  return detail ? `${name} ${detail}` : name;
}

interface Meta {
  agentType?: string;
  description?: string;
  workflowPhase?: string;
  requestShape?: string;
  model?: string;
  finished?: boolean;
}

function readMeta(file: string): Meta | undefined {
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    return o && typeof o === 'object' && !Array.isArray(o) ? (o as Meta) : undefined;
  } catch {
    return undefined;
  }
}

const statOrUndefined = (file: string): fs.Stats | undefined => {
  try {
    return fs.statSync(file);
  } catch {
    return undefined;
  }
};

export interface AgentStatusInput {
  now: number;
  staleAfterMs: number;
  /** Latest hook event of the agent (state/<session>.agents/<agent>.json). */
  event?: HookEvent;
  finished?: boolean;
  /** When the meta file was last written (it gets "finished": true at the end). */
  metaAt: number;
  /** Agent transcript mtime. */
  writtenAt: number;
  background: boolean;
  /** Latest event of the session itself — a new prompt or a Stop ends its foreground agents. */
  parentEvent?: HookEvent;
  /** The session was interrupted with Esc at this time. */
  parentInterruptedAt?: number;
}

export function agentStatus(i: AgentStatusInput): { status: AgentStatus; doneAt?: number; lastAt: number } {
  const lastAt = Math.max(i.event?.at ?? 0, i.writtenAt);
  if (i.event?.event === 'SubagentStop') return { status: 'done', doneAt: i.event.at, lastAt };
  if (i.finished) return { status: 'done', doneAt: i.metaAt, lastAt };
  if (!i.background) {
    // a foreground agent ends with the turn that started it (also when the turn was interrupted)
    const p = i.parentEvent;
    const endedAt =
      p && (p.event === 'Stop' || p.event === 'UserPromptSubmit' || p.event === 'SessionEnd') && p.at > lastAt + 1000 ? p.at : undefined;
    const interruptedAt = i.parentInterruptedAt !== undefined && i.parentInterruptedAt > lastAt + 1000 ? i.parentInterruptedAt : undefined;
    const end = endedAt ?? interruptedAt;
    if (end !== undefined) return { status: 'done', doneAt: end, lastAt };
  }
  if (!i.event) {
    // no hook events (hooks off / older hook): the transcript is the only sign of life
    return i.now - i.writtenAt < NO_HOOK_ALIVE_MS ? { status: 'running', lastAt } : { status: 'done', doneAt: i.writtenAt, lastAt };
  }
  const s = statusFromEvent(i.event);
  if (s === 'waiting') return { status: 'waiting', lastAt };
  return { status: i.now - lastAt > i.staleAfterMs ? 'stale' : 'running', lastAt };
}

/** Running / waiting / stale ones first, then the latest finished ones; each in start order. */
export function visibleAgents(agents: AgentView[], now: number): AgentView[] {
  const active = agents.filter((a) => a.status !== 'done' && now - a.lastAt < AGENT_DROP_MS);
  const done = agents
    .filter((a) => a.status === 'done' && a.doneAt !== undefined && now - a.doneAt < AGENT_LINGER_MS)
    .sort((a, b) => b.doneAt! - a.doneAt!)
    .slice(0, AGENT_DONE_MAX);
  const byStart = (a: AgentView, b: AgentView) => a.startedAt - b.startedAt || a.id.localeCompare(b.id);
  return [...active.sort(byStart), ...done.sort(byStart)];
}

/** agent id → meta file, remembered per session folder (workflow folders are searched once). */
export type MetaIndex = Map<string, string>;

const AGENT_FILE = /^agent-([0-9A-Za-z_-]+)\.meta\.json$/;

function indexDir(dir: string, index: MetaIndex, onlyChangedSince?: number): string[] {
  const found: string[] = [];
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return found;
  }
  for (const n of names) {
    const m = AGENT_FILE.exec(n);
    if (!m) continue;
    const file = path.join(dir, n);
    index.set(m[1], file);
    if (onlyChangedSince !== undefined) {
      const st = statOrUndefined(file);
      if (st && st.mtimeMs >= onlyChangedSince) found.push(m[1]);
    }
  }
  return found;
}

export interface CollectInput {
  /** <project>/<session>/subagents */
  dir: string;
  sessionId: string;
  /** Hook events of this session's agents, by agent id. */
  events: Map<string, HookEvent>;
  now: number;
  staleAfterMs: number;
  parentEvent?: HookEvent;
  parentInterruptedAt?: number;
  index: MetaIndex;
  /** First time an agent was seen — start time where the file system has no birth time. */
  firstSeen: Map<string, number>;
}

/** All agents of a session worth looking at: with hook events or a recently changed meta file. */
export function collectAgents(c: CollectInput): AgentView[] {
  const since = c.now - SCAN_WINDOW_MS;
  const ids = new Set<string>(c.events.keys());
  for (const id of indexDir(c.dir, c.index, since)) ids.add(id);
  const wfRoot = path.join(c.dir, 'workflows');
  let runs: string[] = [];
  try {
    runs = fs.readdirSync(wfRoot);
  } catch {
    /* no workflows */
  }
  for (const run of runs) {
    const runDir = path.join(wfRoot, run);
    const st = statOrUndefined(runDir);
    if (!st || !st.isDirectory()) continue;
    // a new agent in a run changes the folder; an agent with events may sit in an older run
    const fresh = st.mtimeMs >= since;
    const missing = [...ids].some((id) => !c.index.has(id));
    if (fresh) for (const id of indexDir(runDir, c.index, since)) ids.add(id);
    else if (missing) indexDir(runDir, c.index);
  }

  const out: AgentView[] = [];
  for (const id of ids) {
    const metaFile = c.index.get(id) ?? path.join(c.dir, `agent-${id}.meta.json`);
    const metaSt = statOrUndefined(metaFile);
    if (!metaSt) continue; // only real agents: an id without a meta file is ignored
    const meta = readMeta(metaFile) ?? {};
    const transcript = metaFile.replace(/\.meta\.json$/, '.jsonl');
    const tSt = statOrUndefined(transcript);
    if (!c.firstSeen.has(id)) c.firstSeen.set(id, Math.min(metaSt.mtimeMs, tSt?.mtimeMs ?? Infinity, c.now));
    const born = metaSt.birthtimeMs > 0 ? metaSt.birthtimeMs : c.firstSeen.get(id)!;
    const event = c.events.get(id);
    const background = meta.requestShape === 'background';
    const s = agentStatus({
      now: c.now,
      staleAfterMs: c.staleAfterMs,
      event,
      finished: meta.finished === true,
      metaAt: metaSt.mtimeMs,
      writtenAt: tSt?.mtimeMs ?? metaSt.mtimeMs,
      background,
      parentEvent: c.parentEvent,
      parentInterruptedAt: c.parentInterruptedAt,
    });
    out.push({
      id,
      sessionId: c.sessionId,
      description: (meta.description ?? '').trim() || meta.agentType || 'Sub-agent',
      type: meta.agentType ?? 'agent',
      phase: meta.workflowPhase,
      background,
      model: meta.model && meta.model !== 'inherit' ? meta.model : undefined,
      status: s.status,
      startedAt: born,
      lastAt: s.lastAt,
      doneAt: s.doneAt,
      action: event?.action,
    });
  }
  return out;
}
