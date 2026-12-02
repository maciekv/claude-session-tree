/**
 * Sub-agents of a session (Agent / Task tool, workflows), shown under the session in the tree.
 * Pure module: no VS Code imports, unit-tested.
 *
 * Sources:
 * - <project>/<session>/subagents/agent-<id>.meta.json (and workflows/<run>/agent-<id>.meta.json),
 *   written by Claude Code: description, agentType, workflowPhase, requestShape, finished (background
 *   agents only);
 * - the hook: every event of a sub-agent also goes to state/<session>.agents/<agent>.json, and
 *   SubagentStop only there (scripts in core/hooks.ts);
 * - the end of the agent's own transcript: an agent ends by handing its result back
 *   (StructuredOutput in workflows, SubagentHandback) or with a final text answer — this works
 *   without the hook too (sessions started before it was installed, hooks off).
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
  /** The session's turn does not wait for it: started in the background, by a workflow or by another agent. */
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
/** Meta files / workflow folders changed this recently are scanned for agents that have not sent an event yet. */
const SCAN_WINDOW_MS = 10 * 60 * 1000;
/** An agent id with a hook event but no meta file found: all workflow folders are searched again at most this often. */
const FULL_SCAN_EVERY_MS = 60 * 1000;
/** Tools an agent ends with: it hands its result back to whoever started it. */
const FINAL_TOOLS = new Set(['StructuredOutput', 'SubagentHandback']);
/** How much of the end of an agent's transcript is read to find its last message (more if needed, up to the max). */
const TAIL_BYTES = 256 * 1024;
const MAX_TAIL_BYTES = 4 * 1024 * 1024;

const clip = (s: string, n: number): string => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

/** Command wrappers skipped to get to the program that runs. */
const WRAPPERS = new Set(['env', 'nohup', 'time', 'command', 'exec']);

/**
 * The program of a shell command, by its file name: no arguments, and no leading
 * NAME=value assignments (they can hold secrets, e.g. API_KEY=… npm test).
 */
export function program(command: string): string | undefined {
  const words = command.trim().split(/\s+/);
  for (const w of words) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || WRAPPERS.has(w)) continue;
    const name = path.basename(w.replace(/^["']+|["';&|()]+$/g, ''));
    return name ? clip(name, 24) : undefined;
  }
  return undefined;
}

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
      detail = d ? clip(d, 48) : c ? program(c) : undefined;
      return detail ? `Bash: ${detail}` : 'Bash';
    }
    case 'StructuredOutput':
    case 'SubagentHandback':
      return 'Handing back the result';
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
  inWorkflowRun?: boolean;
  spawnDepth?: number;
}

/**
 * Did the agent end? Its last message hands the result back (StructuredOutput, SubagentHandback)
 * or is a final text answer. A message still being written, or a tool call, means it goes on.
 */
export function transcriptEnded(file: string): boolean {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    // Claude Code may append big attachment lines after the last message: read more when needed
    for (let tail = TAIL_BYTES; ; tail *= 4) {
      const start = Math.max(0, size - tail);
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const verdict = lastMessageEnds(buf.toString('utf8'), start > 0);
      if (verdict !== undefined) return verdict;
      if (start === 0 || tail >= MAX_TAIL_BYTES) return false;
    }
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** undefined: no complete assistant message in this piece of the transcript. */
function lastMessageEnds(text: string, partialFirst: boolean): boolean | undefined {
  const lines = text.split('\n');
  if (partialFirst) lines.shift();
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue; // being written right now
    }
    if (!o || o.type !== 'assistant') continue;
    const content = o.message?.content;
    if (!Array.isArray(content)) return false;
    const tools = content.filter((x: any) => x && x.type === 'tool_use').map((x: any) => String(x.name));
    if (tools.length) return FINAL_TOOLS.has(tools[tools.length - 1]);
    const stop = o.message?.stop_reason;
    return stop === 'end_turn' || stop === 'refusal';
  }
  return undefined;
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
  /** When the meta file was last written (background agents get "finished": true at the end). */
  metaAt: number;
  /** Agent transcript mtime. */
  writtenAt: number;
  /** The transcript ends with the agent's final message (see transcriptEnded). */
  ended?: boolean;
  /** The session's turn waits for it: a plain Agent call, not in the background, not in a workflow. */
  waited: boolean;
  /** Agents of this session send hook events: a silent one is "no signal", not finished. */
  hooked: boolean;
  /** Latest event of the session itself — a new prompt or a Stop ends the agents its turn waited for. */
  parentEvent?: HookEvent;
  /** The session was interrupted with Esc at this time. */
  parentInterruptedAt?: number;
}

export function agentStatus(i: AgentStatusInput): { status: AgentStatus; doneAt?: number; lastAt: number } {
  const lastAt = Math.max(i.event?.at ?? 0, i.writtenAt);
  if (i.event?.event === 'SubagentStop') return { status: 'done', doneAt: i.event.at, lastAt };
  if (i.finished) return { status: 'done', doneAt: i.metaAt, lastAt };
  if (i.ended) return { status: 'done', doneAt: i.writtenAt, lastAt };
  const p = i.parentEvent;
  const after = (at?: number) => at !== undefined && at > lastAt + 1000;
  // the session ended: no agent of it goes on
  if (p && p.event === 'SessionEnd' && after(p.at)) return { status: 'done', doneAt: p.at, lastAt };
  if (i.waited) {
    // the turn that waited for it is over (also when it was interrupted): the agent ended or was stopped
    if (p && (p.event === 'Stop' || p.event === 'UserPromptSubmit') && after(p.at)) return { status: 'done', doneAt: p.at, lastAt };
    if (after(i.parentInterruptedAt)) return { status: 'done', doneAt: i.parentInterruptedAt, lastAt };
  }
  if (i.event && statusFromEvent(i.event) === 'waiting') return { status: 'waiting', lastAt };
  if (i.now - lastAt <= i.staleAfterMs) return { status: 'running', lastAt };
  // silent for long: with hook events that is "no signal"; without them nothing more will tell
  return i.hooked ? { status: 'stale', lastAt } : { status: 'done', doneAt: lastAt, lastAt };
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

/** agent id → meta file, remembered per session; when all workflow folders were last searched. */
export interface MetaIndex {
  files: Map<string, string>;
  fullScanAt: number;
}

export const newMetaIndex = (): MetaIndex => ({ files: new Map(), fullScanAt: 0 });

/** Transcript file → whether it ended, as of its mtime (read again only when it changes). */
export type EndCache = Map<string, { mtime: number; ended: boolean }>;

const AGENT_FILE = /^agent-([0-9A-Za-z_-]+)\.meta\.json$/;

function indexDir(dir: string, index: Map<string, string>, onlyChangedSince?: number): string[] {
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
  ends: EndCache;
}

/** All agents of a session worth looking at: with hook events or a recently changed meta file. */
export function collectAgents(c: CollectInput): AgentView[] {
  const since = c.now - SCAN_WINDOW_MS;
  const ids = new Set<string>(c.events.keys());
  const files = c.index.files;
  for (const id of indexDir(c.dir, files, since)) ids.add(id);
  const wfRoot = path.join(c.dir, 'workflows');
  let runs: string[] = [];
  try {
    runs = fs.readdirSync(wfRoot);
  } catch {
    /* no workflows */
  }
  // a new agent in a run changes the folder; an agent with events may sit in an older run
  const searchAll = [...ids].some((id) => !files.has(id)) && c.now - c.index.fullScanAt >= FULL_SCAN_EVERY_MS;
  if (searchAll) c.index.fullScanAt = c.now;
  for (const run of runs) {
    const runDir = path.join(wfRoot, run);
    const st = statOrUndefined(runDir);
    if (!st || !st.isDirectory()) continue;
    if (st.mtimeMs >= since) for (const id of indexDir(runDir, files, since)) ids.add(id);
    else if (searchAll) indexDir(runDir, files);
  }

  const out: AgentView[] = [];
  for (const id of ids) {
    const metaFile = files.get(id) ?? path.join(c.dir, `agent-${id}.meta.json`);
    const metaSt = statOrUndefined(metaFile);
    if (!metaSt) continue; // only real agents: an id without a meta file is ignored
    const meta = readMeta(metaFile) ?? {};
    const transcript = metaFile.replace(/\.meta\.json$/, '.jsonl');
    const tSt = statOrUndefined(transcript);
    if (!c.firstSeen.has(id)) c.firstSeen.set(id, Math.min(metaSt.mtimeMs, tSt?.mtimeMs ?? Infinity, c.now));
    const born = metaSt.birthtimeMs > 0 ? metaSt.birthtimeMs : c.firstSeen.get(id)!;
    const event = c.events.get(id);
    const inWorkflow = meta.inWorkflowRun === true || meta.agentType === 'workflow-subagent' || metaFile.includes(`${path.sep}workflows${path.sep}`);
    // workflows run on after the turn that started them; an agent of an agent belongs to that agent's turn
    const waited = meta.requestShape !== 'background' && !inWorkflow && (meta.spawnDepth ?? 1) <= 1;
    const finished = meta.finished === true;
    let ended: boolean | undefined;
    if (tSt && event?.event !== 'SubagentStop' && !finished) {
      const cached = c.ends.get(transcript);
      if (cached && cached.mtime === tSt.mtimeMs) ended = cached.ended;
      else {
        ended = transcriptEnded(transcript);
        c.ends.set(transcript, { mtime: tSt.mtimeMs, ended });
      }
    }
    const s = agentStatus({
      now: c.now,
      staleAfterMs: c.staleAfterMs,
      event,
      finished,
      metaAt: metaSt.mtimeMs,
      writtenAt: tSt?.mtimeMs ?? metaSt.mtimeMs,
      ended,
      waited,
      hooked: c.events.size > 0,
      parentEvent: c.parentEvent,
      parentInterruptedAt: c.parentInterruptedAt,
    });
    out.push({
      id,
      sessionId: c.sessionId,
      description: (meta.description ?? '').trim() || meta.agentType || 'Sub-agent',
      type: meta.agentType ?? 'agent',
      phase: meta.workflowPhase,
      background: !waited,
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
