/**
 * Tasks a session started in the background that still run — a shell command, an agent, a
 * workflow, a monitor: Claude Code may end its turn while they go on. Read from the session's
 * transcript, only what was added since the last look. Whether the process of the session still
 * lives (they die with it) is core/registry.ts's part. Pure Node, no VS Code imports, unit-tested.
 *
 * The lines (Claude Code 2.1):
 * - a start: the assistant's tool call (Bash or Agent with input.run_in_background, Workflow,
 *   Monitor — a call moved to the background later has no such input) and its tool result, whose
 *   top-level toolUseResult says it went to the background: backgroundTaskId (Bash), taskId
 *   (Monitor), status "async_launched" with agentId (Agent) or taskId (Workflow). An error is no start;
 * - an end: Claude Code's task notification — <task-notification> with <tool-use-id> and / or
 *   <task-id> and a <status> (completed, failed, stopped, killed); a monitor's events come the same
 *   way, without a status: it goes on — but the one that says it stopped, timed out or expired
 *   ("[Monitor expired after 30m …]") has none either, and a monitor that is not persistent ends at
 *   its timeout anyway (its tool result says how long: timeoutMs). It is queued first (a "queue-operation" line, "enqueue", the
 *   notification as its content), then handed to Claude as a user line with origin.kind
 *   "task-notification" — or, while Claude works, as an "attachment" line of a queued command with
 *   that origin. Or a TaskStop call (input task_id) whose result is no error.
 * When its process ends, Claude Code writes nothing: see core/registry.ts.
 *
 * Since Claude Code 2.1.145 the Stop hook lists what still runs as the turn ends (hookTasks): after
 * such a Stop that list is what runs (reconcileTasks) — a task the transcript has not shown (a start
 * far back in a long session, one moved to the background, a kind not read here) gets a row too, one
 * it leaves out has ended. Without the list (an older Claude Code, a list cut off with the event)
 * and after the next event of the session, the transcript alone.
 */
import * as fs from 'fs';
import { program } from './agents';

/** 'Other': a kind only Claude Code's Stop hook names (an MCP server's task, a kind newer than this code). */
export type TaskTool = 'Bash' | 'Agent' | 'Workflow' | 'Monitor' | 'Other';

export interface BackgroundTask {
  /** The tool call that started it (its tool_use id). */
  id: string;
  /** Claude Code's id of the task (backgroundTaskId, taskId, agentId): TaskStop and notifications name it. */
  taskId: string;
  tool: TaskTool;
  /** What the call said it does (Bash, Agent, Monitor): free text Claude wrote. */
  description?: string;
  /** A shell command or a monitor without a description: its program (core/agents.ts program), never the command. */
  program?: string;
  /** When it went to the background (its tool result). */
  startedAt: number;
  /** A monitor that is not persistent: Claude Code ends it at its timeout (with a margin) — also when the notice of that is missed. */
  expiresAt?: number;
}

/** What is known about one transcript, read up to `offset`. */
export interface TaskScan {
  /** Bytes read (up to the end of the last whole line). */
  offset: number;
  /** `offset` is inside a line (a look that started back in the file): the rest of that line is skipped. */
  midLine: boolean;
  /** Tool calls whose result has not come yet (a few: most results follow their call at once). */
  calls: Map<string, Call>;
  /** Started in the background and not ended, by tool call id. */
  running: Map<string, BackgroundTask>;
  /**
   * Tool call ids and task ids of ended tasks (a few): Claude Code may queue the notification of a task
   * that ends at once before it writes the tool result that started it.
   */
  ended: Set<string>;
}

interface Call {
  tool: TaskTool | 'TaskStop';
  description?: string;
  program?: string;
  /** TaskStop: the task it stops. */
  stops?: string;
  at: number;
}

export const newTaskScan = (): TaskScan => ({ offset: 0, midLine: false, calls: new Map(), running: new Map(), ended: new Set() });

/** Bounds (a long session makes many calls; a runaway one could start many tasks). */
const MAX_CALLS = 200;
const MAX_RUNNING = 50;
const MAX_ENDED = 200;
/** A monitor that is not persistent counts this long after its timeout at most (Claude Code ends it then). */
export const MONITOR_GRACE_MS = 60_000;
/** The event of a monitor's notification that says it is over (it has no <status>). */
const MONITOR_OVER = /<event>\s*\[Monitor (?:stopped|timed out|expired)\b/;
/** Ids as they go into row ids and URIs (tool_use ids, task ids, agent ids). */
const ID = /^[0-9A-Za-z_-]{1,100}$/;
const TOOLS = new Set<string>(['Bash', 'Agent', 'Workflow', 'Monitor']);
/** An assistant line worth parsing: a call of one of these (Task: the Agent tool's earlier name). */
const CALL = /"name":"(Bash|Agent|Task|Workflow|Monitor|TaskStop)"/;

const isObj = (x: unknown): x is Record<string, any> => typeof x === 'object' && x !== null && !Array.isArray(x);
const clip = (s: string, n: number): string => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};
const text = (x: unknown, n: number): string | undefined => (typeof x === 'string' && x.trim() ? clip(x, n) : undefined);

/** The task's id in the tool result when it went to the background (undefined: it ran in the foreground). */
function backgroundId(tool: TaskTool, r: Record<string, any>): string | undefined {
  const id = tool === 'Bash' ? r.backgroundTaskId : tool === 'Monitor' ? r.taskId : r.status === 'async_launched' || r.isAsync === true ? (tool === 'Agent' ? r.agentId : r.taskId) : undefined;
  return typeof id === 'string' && ID.test(id) ? id : undefined;
}

/** The text of a user line: a string, or its text blocks. */
function textOf(o: any): string {
  const c = o?.message?.content;
  if (typeof c === 'string') return c;
  return Array.isArray(c) ? c.filter((b: any) => b && b.type === 'text' && typeof b.text === 'string').map((b: any) => b.text).join('\n') : '';
}

/**
 * The text of a task notification Claude Code wrote, in any of its forms (see the top); undefined
 * for any other line. Only Claude Code's own: a prompt of yours that quotes one is none.
 */
function notificationText(o: any): string | undefined {
  const fromClaudeCode = (x: any) => x?.origin?.kind === 'task-notification';
  if (o.type === 'user' && fromClaudeCode(o)) return textOf(o);
  if (o.type === 'attachment' && isObj(o.attachment) && fromClaudeCode(o.attachment) && typeof o.attachment.prompt === 'string') return o.attachment.prompt;
  // a queued one has no origin: only one that is nothing but notifications
  if (o.type === 'queue-operation' && o.operation === 'enqueue' && typeof o.content === 'string' && o.content.trimStart().startsWith('<task-notification>')) return o.content;
  return undefined;
}

function end(scan: TaskScan, by: { id?: string; taskId?: string }): void {
  // both ids of a task that ends are noted, whichever named it: a Stop's list names it by its task id
  const ids = new Set([by.id, by.taskId]);
  const gone = by.id ? scan.running.get(by.id) : undefined;
  if (gone) {
    ids.add(gone.taskId);
    scan.running.delete(by.id!);
  }
  if (by.taskId) {
    for (const [k, t] of scan.running) {
      if (t.taskId !== by.taskId) continue;
      ids.add(k);
      scan.running.delete(k);
    }
  }
  for (const x of ids) {
    if (!x) continue;
    scan.ended.add(x);
    if (scan.ended.size > MAX_ENDED) scan.ended.delete(scan.ended.values().next().value!);
  }
}

/**
 * Takes in whole lines of a transcript, in order. Only lines that can be a start or an end are
 * parsed: a call of one of those tools, the result of a call waiting for one, a task notification.
 * `now`: the start of a task whose lines carry no time.
 */
export function scanTaskLines(lines: Iterable<string>, scan: TaskScan, now = Date.now()): void {
  for (const l of lines) {
    // copies of what was sent to the API (big, and they quote calls and notifications): never one
    if (l.startsWith('{"type":"api-request')) continue;
    const call = l.includes('"tool_use"') && CALL.test(l);
    const notified = l.includes('<task-notification>');
    let result = false;
    if (!call && !notified && scan.calls.size && l.includes('"tool_result"')) for (const id of scan.calls.keys()) if (l.includes(id)) result = true;
    if (!call && !notified && !result) continue;
    let o: any;
    try {
      o = JSON.parse(l);
    } catch {
      continue;
    }
    if (!isObj(o)) continue;
    const at = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : NaN;
    const blocks: any[] = Array.isArray(o.message?.content) ? o.message.content.filter(isObj) : [];
    if (o.type === 'assistant') {
      for (const b of blocks) {
        if (b.type !== 'tool_use' || typeof b.id !== 'string' || !ID.test(b.id)) continue;
        const name = b.name === 'Task' ? 'Agent' : b.name;
        const input = isObj(b.input) ? b.input : {};
        let c: Call | undefined;
        if (name === 'TaskStop') c = typeof input.task_id === 'string' ? { tool: 'TaskStop', stops: input.task_id, at } : undefined;
        else if (TOOLS.has(name)) {
          const shell = name === 'Bash' || name === 'Monitor';
          c = { tool: name as TaskTool, description: text(input.description, 120), program: shell && typeof input.command === 'string' ? program(input.command) : undefined, at };
        }
        if (!c) continue;
        scan.calls.set(b.id, c);
        if (scan.calls.size > MAX_CALLS) scan.calls.delete(scan.calls.keys().next().value!);
      }
      continue;
    }
    const note = notified ? notificationText(o) : undefined;
    if (note !== undefined) {
      // one line may hold more than one; a monitor's event has no status: it goes on, unless it says
      // the monitor stopped, timed out or expired
      for (const m of note.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
        const body = m[1];
        if (!/<status>[a-z_]{1,20}<\/status>/.test(body) && !MONITOR_OVER.test(body)) continue;
        end(scan, { id: /<tool-use-id>([0-9A-Za-z_-]{1,100})<\/tool-use-id>/.exec(body)?.[1], taskId: /<task-id>([0-9A-Za-z_-]{1,100})<\/task-id>/.exec(body)?.[1] });
      }
      continue;
    }
    if (o.type !== 'user') continue;
    const results = blocks.filter((b) => b.type === 'tool_result' && typeof b.tool_use_id === 'string');
    for (const r of results) {
      const c = scan.calls.get(r.tool_use_id);
      if (!c) continue;
      scan.calls.delete(r.tool_use_id);
      if (r.is_error === true) continue;
      if (c.tool === 'TaskStop') {
        end(scan, { taskId: c.stops });
        continue;
      }
      // the line's toolUseResult belongs to its one result
      const res = results.length === 1 && isObj(o.toolUseResult) ? o.toolUseResult : undefined;
      const taskId = res && backgroundId(c.tool, res);
      if (!taskId || scan.ended.has(r.tool_use_id) || scan.ended.has(taskId)) continue; // in front, or over already
      const startedAt = at > 0 ? at : c.at > 0 ? c.at : now;
      const timeout = c.tool === 'Monitor' && res.persistent !== true && typeof res.timeoutMs === 'number' && res.timeoutMs > 0 ? res.timeoutMs : undefined;
      scan.running.set(r.tool_use_id, {
        id: r.tool_use_id,
        taskId,
        tool: c.tool,
        ...(c.description ? { description: c.description } : {}),
        ...(c.program ? { program: c.program } : {}),
        startedAt,
        ...(timeout !== undefined ? { expiresAt: startedAt + timeout + MONITOR_GRACE_MS } : {}),
      });
      if (scan.running.size > MAX_RUNNING) scan.running.delete(scan.running.keys().next().value!);
    }
  }
}

/**
 * What a task's row says — by the rules of a session's activity (core/agents.ts sessionActivity): a
 * shell command or a monitor by its description alone, else its program, never the command line; an
 * agent by its description; a workflow only as "Workflow" (its name comes from its script). Without
 * sessionTree.showSessionActivity nothing of it: "Task".
 */
export function taskLabel(t: BackgroundTask, showActivity: boolean): string {
  if (!showActivity) return 'Task';
  const said = t.description ? clip(t.description, 48) : undefined;
  switch (t.tool) {
    case 'Bash':
      return said ?? t.program ?? 'Shell command';
    case 'Monitor':
      return said ?? t.program ?? 'Monitor';
    case 'Agent':
      return said ?? 'Sub-agent';
    case 'Workflow':
      return 'Workflow';
    default:
      return said ?? 'Task';
  }
}

/**
 * A task as Claude Code's Stop hook lists it (background_tasks, Claude Code 2.1.145): what still runs
 * in the background as the turn ends — running or pending.
 */
export interface HookTask {
  /** Claude Code's id of the task: the transcript's backgroundTaskId, taskId or agentId. */
  taskId: string;
  tool: TaskTool;
  description?: string;
  program?: string;
}

/** Statuses of a task that is over (a task notification's words). */
const OVER = new Set(['completed', 'failed', 'killed', 'stopped', 'cancelled', 'canceled', 'error', 'timed_out', 'expired']);

/** The kinds the hook names ("subagent"; "agent" too, in case), by the tool that starts them. */
const HOOK_KINDS: Record<string, TaskTool> = { shell: 'Bash', monitor: 'Monitor', subagent: 'Agent', agent: 'Agent', workflow: 'Workflow' };

/**
 * The JSON array that starts at `from` (at its "["), whole; undefined when the text ends inside it
 * (the hook keeps the first 8 KB of the event, and a long last reply comes before the list).
 */
function arrayAt(text: string, from: number): string | undefined {
  let depth = 0;
  let inString = false;
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (c === '[' || c === '{') depth++;
    else if ((c === ']' || c === '}') && --depth === 0) return text.slice(from, i + 1);
  }
  return undefined;
}

/**
 * The tasks a Stop event lists, from the hook's file; undefined when it lists none of them in a
 * form that can be read: an older Claude Code (no list), or a list cut off with the event. A quote
 * inside a string value is escaped, so the reply's text cannot fake the key.
 */
export function hookTasks(payload: string): HookTask[] | undefined {
  const key = /"background_tasks"\s*:\s*\[/.exec(payload);
  if (!key) return undefined;
  const raw = arrayAt(payload, key.index + key[0].length - 1);
  if (raw === undefined) return undefined;
  let list: unknown;
  try {
    list = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(list)) return undefined;
  const out: HookTask[] = [];
  for (const t of list) {
    if (!isObj(t) || typeof t.id !== 'string' || !ID.test(t.id)) continue;
    // what goes on: the hook lists what is in flight — only a status that says it is over leaves one out
    if (typeof t.status === 'string' && OVER.has(t.status)) continue;
    const tool = (typeof t.type === 'string' && HOOK_KINDS[t.type]) || 'Other';
    const description = text(t.description, 120);
    const prog = tool === 'Bash' && typeof t.command === 'string' ? program(t.command) : undefined;
    out.push({ taskId: t.id, tool, ...(description ? { description } : {}), ...(prog ? { program: prog } : {}) });
    if (out.length >= MAX_RUNNING) break;
  }
  return out;
}

/**
 * The tasks that run after a Stop that listed them (`listed`): each as the transcript knows it (its
 * start, and a monitor's end), else as the list says it, started at `firstSeen` (when a list first
 * named it); one the transcript says ended since (a notification, a TaskStop) is left out. A task
 * the transcript has as running but the list leaves out has ended.
 */
export function reconcileTasks(listed: readonly HookTask[], transcript: readonly BackgroundTask[], ended: ReadonlySet<string>, firstSeen: (taskId: string) => number, now: number): BackgroundTask[] {
  const out: BackgroundTask[] = [];
  for (const h of listed) {
    if (ended.has(h.taskId)) continue;
    const known = transcript.find((t) => t.taskId === h.taskId);
    if (known) {
      if (known.expiresAt === undefined || known.expiresAt > now) out.push(known);
      continue;
    }
    out.push({
      id: `hook-${h.taskId}`,
      taskId: h.taskId,
      tool: h.tool,
      ...(h.description ? { description: h.description } : {}),
      ...(h.program ? { program: h.program } : {}),
      startedAt: firstSeen(h.taskId),
    });
  }
  return out;
}

/** A first look reads this much of the end of a transcript (a start further back is not found). */
export const TASK_WINDOW_BYTES = 2 * 1024 * 1024;
/** More than this added since the last look: only its end is read (what was known stays). */
const MAX_APPEND_BYTES = 16 * 1024 * 1024;
const CHUNK_BYTES = 4 * 1024 * 1024;
/**
 * A transcript not asked about for this long is forgotten: a session not looked at for a refresh or
 * two (its process read as gone for a moment) keeps what was read, also of a start far back.
 */
export const TASK_FORGET_MS = 10 * 60 * 1000;

/**
 * The background tasks of transcripts, read as they grow: only what was added since the last look —
 * the end of the file (TASK_WINDOW_BYTES) on a first look or when it shrank; when much more was
 * added, only its end, keeping what was known. A partial last line is read again next time.
 */
export class TaskTracker {
  private scans = new Map<string, TaskScan>();
  /** When each file was last asked about. */
  private asked = new Map<string, number>();

  /** The tasks still running by what the transcript says (undefined: it cannot be read). */
  read(file: string, now = Date.now()): BackgroundTask[] | undefined {
    let size: number;
    try {
      size = fs.statSync(file).size;
    } catch {
      this.scans.delete(file);
      this.asked.delete(file);
      return undefined;
    }
    this.asked.set(file, now);
    let s = this.scans.get(file);
    if (!s || size < s.offset) {
      // first look, or written anew: its end
      s = newTaskScan();
      s.offset = Math.max(0, size - TASK_WINDOW_BYTES);
      s.midLine = s.offset > 0;
      if (this.scans.size > 500) this.scans.clear();
      this.scans.set(file, s);
    } else if (size - s.offset > MAX_APPEND_BYTES) {
      // much more added: its end only — the tasks known (and calls waiting for a result) stay
      s.offset = size - TASK_WINDOW_BYTES;
      s.midLine = true;
    }
    if (size > s.offset) readAdded(file, s, size, now);
    // a monitor past its timeout: Claude Code ended it (also when its notice was missed)
    for (const [k, t] of s.running) if (t.expiresAt !== undefined && t.expiresAt <= now) end(s, { id: k });
    return [...s.running.values()];
  }

  /**
   * Forgets the files not in `keep` that were not asked about for TASK_FORGET_MS (a first look at
   * them reads only their end again).
   */
  retain(keep: ReadonlySet<string>, now = Date.now()): void {
    for (const f of [...this.scans.keys()]) {
      if (keep.has(f) || now - (this.asked.get(f) ?? 0) < TASK_FORGET_MS) continue;
      this.scans.delete(f);
      this.asked.delete(f);
    }
    for (const f of [...this.asked.keys()]) if (!this.scans.has(f)) this.asked.delete(f);
  }

  /** Tool call ids and task ids of the tasks this transcript says ended (only after a read of it). */
  ended(file: string): ReadonlySet<string> {
    return this.scans.get(file)?.ended ?? new Set();
  }

  get size(): number {
    return this.scans.size;
  }
}

function readAdded(file: string, s: TaskScan, size: number, now: number): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    // inside a line: one byte back, then up to its end (a line that starts right at `offset` is whole)
    let at = s.midLine ? s.offset - 1 : s.offset;
    let rest = Buffer.alloc(0);
    while (at < size) {
      const buf = Buffer.alloc(Math.min(CHUNK_BYTES, size - at));
      const n = fs.readSync(fd, buf, 0, buf.length, at);
      if (n <= 0) break;
      at += n;
      let data = rest.length ? Buffer.concat([rest, buf.subarray(0, n)]) : buf.subarray(0, n);
      if (s.midLine) {
        const nl = data.indexOf(0x0a);
        if (nl < 0) {
          rest = Buffer.alloc(0);
          s.offset = at;
          continue;
        }
        data = data.subarray(nl + 1);
        s.midLine = false;
        s.offset = at - data.length;
      }
      const cut = data.lastIndexOf(0x0a);
      if (cut < 0) {
        rest = data;
        continue;
      }
      rest = data.subarray(cut + 1);
      scanTaskLines(data.toString('utf8', 0, cut).split('\n'), s, now);
      s.offset = at - rest.length;
    }
  } catch {
    /* read again next time */
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
