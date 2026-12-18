/**
 * Sub-agents of a session (Agent / Task tool, workflows), shown under the session in the tree.
 * Pure module: no VS Code imports, unit-tested.
 *
 * Sources:
 * - <project>/<session>/subagents/agent-<id>.meta.json (and workflows/<run>/agent-<id>.meta.json),
 *   written by Claude Code: description, agentType, workflowPhase, requestShape, finished (set at
 *   the end for background and some foreground agents, never for workflow agents);
 * - the hook: every event of a sub-agent goes to state/<session>.agents/<agent>.json
 *   (scripts in core/hooks.ts);
 * - the end of the agent's own transcript: the result handed back and accepted (toolEndsTurn), a
 *   final text answer, an API error, or "[Request interrupted by user" — Claude Code sends no
 *   SubagentStop for the last two. This works without the hook too (hooks off, older sessions).
 */
import * as fs from 'fs';
import * as path from 'path';
import { field, HookEvent, statusFromEvent } from './status';
import type { TaskTool } from './tasks';
import { extractAgentSignals } from './transcripts';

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
  /** The same for its second line (sessionTree.showSubagentSecondLine): as a session's line says it ("Run tests", "Allow? Edit tree.ts"), and its kind (the icon). */
  line?: string;
  lineKind?: ActivityKind;
  /**
   * Not a sub-agent: a task the session started in the background that still runs (core/tasks.ts),
   * shown as a row like an agent's — its tool. Always "running"; no second line of its own.
   */
  task?: TaskTool;
}

/** Finished agents stay under the session this long, then the list folds away. */
export const AGENT_LINGER_MS = 3 * 60 * 1000;
/** At most this many finished agents are shown (a workflow can finish dozens at once). */
export const AGENT_DONE_MAX = 8;
/** An agent without any sign of life for this long is dropped (it was killed or the window closed). */
export const AGENT_DROP_MS = 60 * 60 * 1000;
/**
 * A probable end (a refusal, a hand-back without the end-of-turn mark) counts after this long
 * without writes. Claude Code retries a refusal after up to ~2.5 minutes now and then.
 */
export const SOFT_END_MS = 5 * 60 * 1000;
/** A stop mark (SubagentStop, meta "finished") is final unless the transcript was written this long after it. */
export const RESUME_GRACE_MS = 5000;
/** Meta files / workflow folders changed this recently are scanned for agents that have not sent an event yet. */
const SCAN_WINDOW_MS = 10 * 60 * 1000;
/** An agent id with a hook event but no meta file found: all workflow folders are searched again at most this often. */
const FULL_SCAN_EVERY_MS = 60 * 1000;
/** How often an open window also looks at agent transcripts (an agent quiet for an hour may go on). */
const TRANSCRIPT_SCAN_EVERY_MS = 60 * 1000;
/** Workflow run folders changed within this time may hold an agent that went quiet and goes on. */
const RUN_LOOK_BACK_MS = 24 * 3600 * 1000;
/** Tools an agent ends with: it hands its result back to whoever started it. */
const FINAL_TOOLS = new Set(['StructuredOutput', 'SubagentHandback']);
/**
 * The user line Claude Code usually writes when an agent is stopped (Esc, TaskStop, Stop all) — not
 * always: a stopped background agent or workflow may end without it (see AgentStatusInput.overAt).
 */
const INTERRUPTED = '[Request interrupted by user';
/** How much of the end of an agent's transcript is read to find its last message (more if needed, up to the max). */
const TAIL_BYTES = 256 * 1024;
const MAX_TAIL_BYTES = 4 * 1024 * 1024;

const clip = (s: string, n: number): string => {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
};

/** Command wrappers skipped to get to the program that runs. */
const WRAPPERS = new Set(['env', 'nohup', 'time', 'command', 'exec']);
/** Options of those wrappers that take no argument (any other one may take a folder or file name). */
const WRAPPER_FLAGS = new Set(['-i', '-0', '-p', '-l', '-v', '-V', '-c', '--']);

interface ShellWord {
  text: string;
  /** No quotes, escapes, substitutions or parentheses in it. */
  plain: boolean;
  /** NAME=value (or NAME+=value, NAME[index]=value) */
  assign: boolean;
  /** Has a $ or `…` outside single quotes: a substitution whose inner quotes this scanner does not follow. */
  subst: boolean;
}

/**
 * The words of the first command, the way a shell splits them: quotes ('…', "…", $'…'),
 * backslash escapes, `…`, $(…) and (…) keep their spaces inside one word.
 * undefined when something is not closed — then nothing is shown rather than a wrong piece.
 */
function shellWords(command: string, max = 32): ShellWord[] | undefined {
  const s = command;
  const n = s.length;
  const words: ShellWord[] = [];
  const ends = (ch: string) => ch === ' ' || ch === '\t' || ch === '\n' || ch === ';' || ch === '&' || ch === '|' || ch === '<' || ch === '>';
  /** Index after the quote that closes a quoted part starting at j (with backslash escapes when `escapes`); -1: not closed. */
  const close = (j: number, quote: string, escapes: boolean): number => {
    let k = j;
    while (k < n && s[k] !== quote) k += escapes && s[k] === '\\' ? 2 : 1;
    return k < n ? k + 1 : -1;
  };
  let i = 0;
  while (words.length < max) {
    while (i < n && (s[i] === ' ' || s[i] === '\t')) i++;
    if (i >= n || ends(s[i])) break;
    const start = i;
    const assignLen = /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/.exec(s.slice(i, i + 256))?.[0].length ?? 0;
    let text = '';
    let plain = true;
    let subst = false;
    let depth = 0;
    while (i < n) {
      const ch = s[i];
      if (depth === 0 && ends(ch)) break;
      if (ch === '\\') {
        if (i + 1 >= n) return undefined;
        text += s[i + 1];
        i += 2;
        plain = false;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`' || (ch === '$' && s[i + 1] === "'")) {
        const from = ch === '$' ? i + 2 : i + 1;
        const to = close(from, ch === '$' ? "'" : ch, ch !== "'");
        if (to < 0) return undefined;
        const inner = s.slice(from, to - 1);
        if (ch === '`' || (ch === '"' && /[$`]/.test(inner))) subst = true;
        text += inner;
        i = to;
        plain = false;
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')' && --depth < 0) return undefined;
      if (ch === '$') subst = true;
      if (ch === '(' || ch === ')' || ch === '$') plain = false;
      text += ch;
      i++;
    }
    if (depth > 0) return undefined;
    // a[x y]=v is one word to the shell, but this scanner stopped at the space: not plain, so
    // program() stops at this piece instead of taking a later one for the program
    const cut = assignLen > i - start;
    words.push({ text, plain: plain && !cut, assign: assignLen > 0 && !cut, subst });
  }
  return words;
}

/**
 * The program of a shell command, by its file name: no arguments, and no leading
 * NAME=value assignments (they can hold secrets, e.g. API_KEY=… npm test). Nothing is shown
 * when it is not certain which word is the program — a program in quotes or from a
 * substitution, an assignment with $(…), ${…} or `…` (quotes inside those are not followed),
 * an unknown option of env / time / exec (it may take a folder or file name), a word with
 * "=" or a leading comment.
 */
export function program(command: string): string | undefined {
  const words = shellWords(command);
  if (!words) return undefined;
  let wrapped = false;
  for (const w of words) {
    if (w.assign) {
      if (w.subst) return undefined;
      continue;
    }
    if (w.plain && WRAPPERS.has(w.text)) {
      wrapped = true;
      continue;
    }
    if (wrapped && w.plain && w.text.startsWith('-')) {
      // env -i, time -p, env --chdir=dir (the value is skipped with it); env -C dir: unknown
      if (WRAPPER_FLAGS.has(w.text) || (w.text.startsWith('--') && w.text.includes('='))) continue;
      return undefined;
    }
    if (!w.plain || !w.text) return undefined;
    // An assignment the scanner does not know (HASŁO=… in zsh, env A.B=…) or a comment (#…):
    // not the program, and the file name of it could be part of a value or a folder name.
    // Checked on the whole word: the file name of HASŁO=/run/secrets/key has no "=" left.
    if (w.text.includes('=') || w.text.startsWith('#')) return undefined;
    const name = path.basename(w.text);
    return name ? clip(name, 24) : undefined;
  }
  return undefined;
}

/**
 * A short line about a tool call: the file name, not the path; the description that comes with
 * a shell command (free text: it may name a file or what is searched for), or just its
 * program — never the full command line, Grep patterns or WebSearch queries.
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
    case 'Glob': {
      // only the last part ("*.ts"): a pattern can be an absolute path
      const last = (f('pattern') ?? '').split(/[\\/]/).filter(Boolean).pop();
      detail = last ? clip(last, 30) : undefined;
      break;
    }
    case 'WebFetch': {
      const u = f('url');
      try {
        detail = u ? new URL(u).hostname : undefined;
      } catch {
        detail = undefined;
      }
      break;
    }
    case 'Agent':
    case 'Task':
      detail = f('description') ? clip(f('description')!, 40) : undefined;
      break;
    // Grep patterns and WebSearch queries are often the very thing searched for (a key, an email, a name)
  }
  return detail ? `${name} ${detail}` : name;
}

/**
 * What the session itself is doing, or what it asks you, from its latest hook event — the same
 * short line as a sub-agent row (describeAction; a shell command by its description alone, without
 * "Bash:"), so nothing more shows: a question only by its
 * short header, a permission by the tool and its file name or description. undefined: nothing to
 * show (a new prompt, the end of a turn). The permission-prompt notification that follows a
 * permission request a few seconds later names only the tool, in Claude Code's own words ("Claude
 * needs your permission to use Write", "…to use Click" for mcp__chrome-devtools__click): the caller
 * keeps the request's line when it saw it (keepsRequestLine).
 */
export function sessionActivity(text: string, ev: HookEvent): string | undefined {
  const at = text.indexOf('"tool_input"');
  const input = at >= 0 ? text.slice(at) : '';
  // a shell command by its description alone ("Run the tests"): next to a title there is little room
  const tool = (): string | undefined => {
    const d = ev.toolName === 'Bash' && input ? field(input, 'description') : undefined;
    return d ? clip(d, 48) : describeAction(text, ev.toolName);
  };
  // A question or a plan: what it asks, whichever event says so. Claude Code asks for both through
  // its permission flow too, so a PermissionRequest for them follows the PreToolUse a moment later.
  const asks = (name: string | undefined): string | undefined => {
    if (name === 'AskUserQuestion') {
      const header = input ? field(input, 'header') : undefined;
      return header ? `Question: ${clip(header, 30)}` : 'Question';
    }
    return name === 'ExitPlanMode' ? 'Plan to approve' : undefined;
  };
  switch (ev.event) {
    case 'PreToolUse':
      return asks(ev.toolName) ?? tool();
    case 'PostToolUse':
    case 'PostToolUseFailure':
      // answered: Claude goes on with the answer, not with the question
      if (ev.toolName === 'AskUserQuestion' || ev.toolName === 'ExitPlanMode') return undefined;
      return tool();
    case 'PermissionRequest': {
      const q = ev.toolName ? asks(ev.toolName) : undefined;
      if (q) return q;
      const a = tool();
      return a ? `Allow? ${a}` : undefined;
    }
    case 'Notification': {
      if (ev.notificationType === 'elicitation_dialog') return 'Asks for input';
      if (ev.notificationType !== 'permission_prompt') return undefined;
      const tool = permissionPromptTool(text);
      // the notification has no input: a question without its header
      const q = asks(tool);
      if (q) return q;
      // an MCP tool by its server only from older versions: current ones send "Click", "Get Issue"
      const mcp = tool ? /^mcp__(.+?)__(.+)$/.exec(tool) : null;
      return tool ? `Allow? ${clip(mcp ? `${mcp[1]}: ${mcp[2]}` : tool, 40)}` : 'Allow?';
    }
    default:
      return undefined;
  }
}

/**
 * The tool a permission-prompt notification is about, in Claude Code's words ("Claude needs your
 * permission to use Write"). Current versions name it as they show it to people (promptToolNames),
 * so an MCP tool can come as more than one word ("…to use Get Issue"). Only what a tool's name can
 * hold (letters, digits, "_", "-", spaces): a path or quoted text after "use" gives none.
 */
export function permissionPromptTool(text: string): string | undefined {
  return /permission to use ([\w -]+)$/.exec(field(text, 'message') ?? '')?.[1].trim() || undefined;
}

/**
 * Tools Claude Code names in words of its own in that notification (Claude Code 2.1.336; REPL only
 * in some of its modes). A wording that changes only means the request's line is not kept.
 */
const PROMPT_WORDINGS: Record<string, string[]> = {
  REPL: ['Code'],
  'mcp__remote-devices__device_bash': ['Run a command on your computer'],
  'mcp__remote-devices__device_commit_files': ['Save files to your computer'],
};

/**
 * Every name a permission-prompt notification may give this tool. Current Claude Code shows it to
 * people as the part after the last "__", with "_" as a space and each word capitalised:
 * "mcp__chrome-devtools__click" → "Click", "mcp__issues__get_issue" → "Get Issue" (built-in tools
 * stay as they are). Older versions used the name itself. scripts/compat-check.js checks the rule.
 */
export function promptToolNames(toolName: string): string[] {
  const shown = (toolName.split('__').pop() || toolName).replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).trim();
  return [toolName, shown, ...(PROMPT_WORDINGS[toolName] ?? [])];
}

/** A permission request's line outlives the notification about it for this long at most. */
export const REQUEST_LINE_KEEP_MS = 60_000;

/**
 * Does the permission-prompt notification keep the line of the permission request seen before it?
 * It names only the tool, while the request's line has the file name or the command's description.
 * Only when it is about that request: the same tool (by any name Claude Code gives it there:
 * "Click" for mcp__chrome-devtools__click), asked a moment ago. A request that was not read in time
 * (no folder watcher: the 20 s refresh sees only the latest event) is not taken for the one the
 * notification is about — then the notification's own line.
 */
export function keepsRequestLine(prev: { event: string; tool?: string; at: number } | undefined, ev: HookEvent, text: string): boolean {
  if (ev.event !== 'Notification' || ev.notificationType !== 'permission_prompt' || prev?.event !== 'PermissionRequest') return false;
  if (ev.at - prev.at > REQUEST_LINE_KEEP_MS) return false;
  const tool = permissionPromptTool(text);
  return !tool || (prev.tool !== undefined && promptToolNames(prev.tool).includes(tool));
}

/**
 * What kind of thing a session does or asks — only for the icon of its second line, so the line
 * itself can stay the short text of sessionActivity. Working: by the tool; waiting: by the question.
 */
export type ActivityKind = 'shell' | 'edit' | 'read' | 'search' | 'web' | 'agent' | 'mcp' | 'tool' | 'permission' | 'question' | 'plan' | 'input';

const SHELL_TOOLS = new Set(['Bash', 'BashOutput', 'KillBash', 'KillShell', 'PowerShell']);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const SEARCH_TOOLS = new Set(['Grep', 'Glob', 'WebSearch']);

/** The kind of a tool by its name alone (nothing from its input). */
export function toolKind(toolName: string | undefined): ActivityKind {
  if (!toolName) return 'tool';
  if (SHELL_TOOLS.has(toolName)) return 'shell';
  if (EDIT_TOOLS.has(toolName)) return 'edit';
  if (toolName === 'Read' || toolName === 'NotebookRead') return 'read';
  if (SEARCH_TOOLS.has(toolName)) return 'search';
  if (toolName === 'WebFetch') return 'web';
  if (toolName === 'Agent' || toolName === 'Task') return 'agent';
  if (/^mcp__.+?__./.test(toolName)) return 'mcp';
  return 'tool';
}

/**
 * The kind of the line sessionActivity gives for the same event (keep the two in step); undefined
 * where it gives none. `text`: the event as written (a permission-prompt notification names its tool
 * only in its message).
 */
export function activityKind(ev: HookEvent, text = ''): ActivityKind | undefined {
  // a tool event that names no tool gives no line either
  if (!ev.toolName && (ev.event === 'PreToolUse' || ev.event === 'PostToolUse' || ev.event === 'PostToolUseFailure' || ev.event === 'PermissionRequest')) return undefined;
  const asks = (name: string | undefined): ActivityKind | undefined => (name === 'AskUserQuestion' ? 'question' : name === 'ExitPlanMode' ? 'plan' : undefined);
  switch (ev.event) {
    case 'PreToolUse':
      return asks(ev.toolName) ?? toolKind(ev.toolName);
    case 'PostToolUse':
    case 'PostToolUseFailure':
      if (ev.toolName === 'AskUserQuestion' || ev.toolName === 'ExitPlanMode') return undefined;
      return toolKind(ev.toolName);
    case 'PermissionRequest':
      return asks(ev.toolName) ?? 'permission';
    case 'Notification':
      if (ev.notificationType === 'elicitation_dialog') return 'input';
      return ev.notificationType === 'permission_prompt' ? asks(permissionPromptTool(text)) ?? 'permission' : undefined;
    default:
      return undefined;
  }
}

interface Meta {
  agentType?: string;
  description?: string;
  workflowPhase?: string;
  requestShape?: string;
  model?: string;
  finished?: boolean;
  /** Set by TaskStop / Stop all (cleared again when the agent is resumed). */
  stoppedByUser?: boolean;
  inWorkflowRun?: boolean;
  spawnDepth?: number;
}

/**
 * What the end of an agent's transcript says:
 * - 'ended': the result was handed back and accepted, a final answer, an API error, or it was stopped;
 * - 'soft': probably ended, but Claude Code may still go on (a refusal is retried with another
 *   model now and then; a hand-back without the end-of-turn mark) — counts after SOFT_END_MS;
 * - 'prompt': a new prompt is the last message — the agent starts, or is resumed (SendMessage,
 *   a task notification) also right after it stopped;
 * - 'open': it works (a tool call, a tool result, a message being written).
 */
export type TranscriptEnd = 'ended' | 'soft' | 'prompt' | 'open';

export function transcriptEnd(file: string): TranscriptEnd {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    // Claude Code may append big attachment lines after the last message: read more when needed
    for (let tail = TAIL_BYTES; ; tail *= 4) {
      const start = Math.max(0, size - tail);
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const verdict = lastMessageEnd(buf.toString('utf8'), start > 0);
      if (verdict !== undefined) return verdict;
      if (start === 0 || tail >= MAX_TAIL_BYTES) return 'open';
    }
  } catch {
    return 'open';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Did the agent end for sure? (see transcriptEnd) */
export function transcriptEnded(file: string): boolean {
  return transcriptEnd(file) === 'ended';
}

/** undefined: no complete message in this piece of the transcript. */
function lastMessageEnd(text: string, partialFirst: boolean): TranscriptEnd | undefined {
  const lines = text.split('\n');
  if (partialFirst) lines.shift();
  /** A tool result without the end-of-turn mark came after the call looked at next. */
  let result = false;
  /**
   * The last message is still being written (thinking, a text without its end): the agent works.
   * What came before it tells whether that is a new run (a resume prompt right after a stop).
   */
  let going = false;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    let o: any;
    try {
      o = JSON.parse(line);
    } catch {
      continue; // being written right now
    }
    if (!o || typeof o !== 'object') continue;
    if (o.type === 'user') {
      const content = o.message?.content;
      const blocks: any[] = Array.isArray(content) ? content.filter((b: any) => b && typeof b === 'object') : [];
      // stopped by the user (Esc, TaskStop, Stop all): Claude Code sends no SubagentStop then. Its
      // line starts with the mark; a prompt or a compact summary may only quote it.
      const marks = (t: unknown) => String(t ?? '').trimStart().startsWith(INTERRUPTED);
      if (o.isCompactSummary !== true && o.isMeta !== true && (typeof content === 'string' ? marks(content) : blocks.some((b) => b.type === 'text' && marks(b.text)))) {
        return going ? 'open' : 'ended';
      }
      const results = blocks.filter((b) => b.type === 'tool_result');
      // a new prompt (often isMeta): the agent starts or is resumed — also when its answer has begun
      if (!results.length) return o.isCompactSummary === true ? 'open' : 'prompt';
      if (going) return 'open';
      if (results.some((b) => b.is_error === true)) return 'open'; // the call failed (e.g. the output schema): it goes on
      if (o.toolEndsTurn === true) return 'ended'; // the result was handed back and accepted
      result = true;
      continue;
    }
    if (o.type !== 'assistant') continue;
    // an API error (usage or rate limit, overload): the agent stops, and no SubagentStop is sent
    if (o.isApiErrorMessage === true && o.message?.stop_reason !== 'tool_use') return going ? 'open' : 'ended';
    const content = o.message?.content;
    const tools = Array.isArray(content) ? content.filter((x: any) => x && x.type === 'tool_use').map((x: any) => String(x.name)) : [];
    if (tools.length) return !going && result && FINAL_TOOLS.has(tools[tools.length - 1]) ? 'soft' : 'open';
    if (result) return 'open';
    const stop = o.message?.stop_reason;
    // thinking only, or a text not finished yet: the same message goes on in the next line
    if (!Array.isArray(content) || !content.some((x: any) => x && x.type === 'text') || (stop !== 'end_turn' && stop !== 'refusal')) {
      going = true;
      continue;
    }
    if (going) return 'open'; // it went on after this end without a new prompt
    return stop === 'end_turn' ? 'ended' : 'soft';
  }
  return going ? 'open' : undefined;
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

/** The time of the first line of a transcript (for file systems without birth times). */
function firstTimestamp(file: string): number | undefined {
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const m = /"timestamp"\s*:\s*"([^"]{10,40})"/.exec(buf.toString('utf8', 0, n));
    const at = m ? Date.parse(m[1]) : NaN;
    return at > 0 ? at : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export interface AgentStatusInput {
  now: number;
  staleAfterMs: number;
  /** Latest hook event of the agent (state/<session>.agents/<agent>.json). */
  event?: HookEvent;
  /** The meta file says it finished (or was stopped by the user). */
  finished?: boolean;
  /** When the meta file was last written (Claude Code rewrites it with "finished": true at the end). */
  metaAt: number;
  /**
   * Its run is over, seen from outside the agent: the workflow run it belongs to ended (killed
   * too), or the session got a task notification that it completed, failed or was stopped.
   * Claude Code does not always write a stop mark into the agent's own transcript then.
   */
  overAt?: number;
  /** Agent transcript mtime. */
  writtenAt: number;
  /** What the end of the transcript says (see transcriptEnd). */
  end?: TranscriptEnd;
  /** The session's turn waits for it: a plain Agent call, not in the background, not in a workflow. */
  waited: boolean;
  /** Latest event of the session itself — a new prompt or a Stop ends the agents its turn waited for. */
  parentEvent?: HookEvent;
  /** The session was interrupted with Esc at this time. */
  parentInterruptedAt?: number;
  /** The session's latest SessionEnd, kept after it resumed: its process ended with it. */
  parentEndedAt?: number;
}

export function agentStatus(i: AgentStatusInput): { status: AgentStatus; doneAt?: number; lastAt: number } {
  const lastAt = Math.max(i.event?.at ?? 0, i.writtenAt);
  // A stop mark is final unless the agent went on after it: the transcript was written well after
  // it, or its last message is a new prompt (it was resumed — Claude Code may write the prompt a
  // moment before or after the mark, and the answer to it may already have begun).
  const final = (at: number) => i.writtenAt <= at + RESUME_GRACE_MS && i.end !== 'prompt';
  if (i.event?.event === 'SubagentStop' && final(i.event.at)) return { status: 'done', doneAt: i.event.at, lastAt };
  if (i.finished && final(i.metaAt)) return { status: 'done', doneAt: i.metaAt, lastAt };
  if (i.end === 'ended') return { status: 'done', doneAt: i.writtenAt, lastAt };
  // Its run ended, or Claude Code reported the task over: final unless the agent wrote after that.
  // A prompt written before it was its first one, stopped before any answer (a resume comes after).
  if (i.overAt !== undefined && i.writtenAt <= i.overAt + RESUME_GRACE_MS && !(i.end === 'prompt' && i.writtenAt > i.overAt)) {
    // cut off long before (a stopped workflow run resumed later): it ended back then, not now
    return { status: 'done', doneAt: i.overAt - i.writtenAt > i.staleAfterMs ? i.writtenAt : i.overAt, lastAt };
  }
  if (i.end === 'soft' && i.now - lastAt > SOFT_END_MS) return { status: 'done', doneAt: i.writtenAt, lastAt };
  const p = i.parentEvent;
  const after = (at?: number) => at !== undefined && at > lastAt + 1000;
  // the session ended: no agent of it goes on (its agents may still write a line while they stop) —
  // also after the session was resumed: an agent silent since then died with the old process
  const endedAt = Math.max(p?.event === 'SessionEnd' ? p.at : 0, i.parentEndedAt ?? 0);
  if (endedAt && endedAt >= lastAt - 2000) return { status: 'done', doneAt: endedAt, lastAt };
  if (i.waited) {
    // the turn that waited for it is over (also when it was interrupted): the agent ended or was stopped
    if (p && (p.event === 'Stop' || p.event === 'UserPromptSubmit') && after(p.at)) return { status: 'done', doneAt: p.at, lastAt };
    if (after(i.parentInterruptedAt)) return { status: 'done', doneAt: i.parentInterruptedAt, lastAt };
  }
  if (i.event && statusFromEvent(i.event) === 'waiting') return { status: 'waiting', lastAt };
  if (i.now - lastAt <= i.staleAfterMs) return { status: 'running', lastAt };
  // silent for long: it may be in a long tool call, or it was killed without any mark
  return { status: 'stale', lastAt };
}

/**
 * Does the session's turn wait for the agent? A plain Agent call does; one started in the
 * background or moved there, a workflow's agent, an agent's agent (it belongs to that agent's turn)
 * and a resumed one (the turn that resumed it goes on) do not.
 */
export function agentWaited(a: { requestShape?: string; inWorkflow: boolean; spawnDepth?: number; resumed: boolean; detached: boolean }): boolean {
  return a.requestShape !== 'background' && !a.inWorkflow && (a.spawnDepth ?? 1) <= 1 && !a.resumed && !a.detached;
}

/**
 * Running / waiting / stale ones first, then the latest finished ones; each in start order. One
 * that waits for you stays however long it waits (like a session; its hook file goes after a day).
 */
export function visibleAgents(agents: AgentView[], now: number): AgentView[] {
  const active = agents.filter((a) => a.status === 'waiting' || (a.status !== 'done' && now - a.lastAt < AGENT_DROP_MS));
  const done = agents
    .filter((a) => a.status === 'done' && a.doneAt !== undefined && now - a.doneAt < AGENT_LINGER_MS)
    .sort((a, b) => b.doneAt! - a.doneAt!)
    .slice(0, AGENT_DONE_MAX);
  const byStart = (a: AgentView, b: AgentView) => a.startedAt - b.startedAt || a.id.localeCompare(b.id);
  return [...active.sort(byStart), ...done.sort(byStart)];
}

/** "2 working, 1 waiting for you, 1 no signal, 3 finished" (only the states present). */
export function agentCounts(agents: readonly { status: AgentStatus }[]): string {
  const n = (st: AgentStatus) => agents.filter((a) => a.status === st).length;
  return (
    [
      [n('running'), 'working'],
      [n('waiting'), 'waiting for you'],
      [n('stale'), 'no signal'],
      [n('done'), 'finished'],
    ] as const
  )
    .filter(([count]) => count)
    .map(([count, what]) => `${count} ${what}`)
    .join(', ');
}

/** What is remembered about one session's agents between refreshes. */
export interface MetaIndex {
  /** agent id → meta file */
  files: Map<string, string>;
  /** When all workflow folders were last searched (0: never — the first look also checks transcripts). */
  fullScanAt: number;
  /** When agent transcripts were last looked at for writes (see TRANSCRIPT_SCAN_EVERY_MS). */
  transcriptScanAt: number;
  /** Ids with events that a full search found no meta file for (internal agents): not searched again. */
  missing: Set<string>;
  /**
   * Agents seen at the last refresh that are not out of view yet: working, finished a moment ago,
   * or gone quiet without hook events (they are watched for an hour in case they write again).
   */
  live: Set<string>;
  /** Parsed meta files, as of their mtime. */
  metas: Map<string, { mtime: number; meta: Meta }>;
  /** When each agent started — fixed once known, a later meta rewrite must not move it. */
  started: Map<string, number>;
  /** Workflow run folders where agents may still start or work (changed lately, or with agents in view). */
  runs: string[];
  /** Agents the session's transcript says were started in or moved to the background (kept: the line leaves its tail). */
  detached: Set<string>;
  /** Agent id → when the session got its last task notification saying it completed, failed or was stopped. */
  taskEnds: Map<string, number>;
  /** Transcripts searched for a resume (see promptAfterEnd). */
  resumeScans: Map<string, ResumeScan>;
  /** How far the session's own transcript was searched for those signals (see readParentSignals). */
  parentScan: { offset: number };
}

export const newMetaIndex = (): MetaIndex => ({
  files: new Map(),
  fullScanAt: 0,
  transcriptScanAt: 0,
  missing: new Set(),
  live: new Set(),
  metas: new Map(),
  started: new Map(),
  runs: [],
  detached: new Set(),
  taskEnds: new Map(),
  resumeScans: new Map(),
  parentScan: { offset: 0 },
});

/** What the session's own transcript says about its agents (read from its tail, see transcripts.ts). */
export interface ParentSignals {
  /** Agents started in the background or moved there (the tool result "async_launched"). */
  detached: readonly string[];
  /** Task notifications with a final status (completed, failed, stopped, killed), by task id = agent id. */
  taskEnds: readonly { id: string; at: number }[];
}

/** Transcript file → what its end says, as of its mtime and size (read again only when it changes). */
export type EndCache = Map<string, { mtime: number; size: number; end: TranscriptEnd }>;

const AGENT_FILE = /^agent-([0-9A-Za-z_-]+)\.meta\.json$/;

/**
 * Remembers every meta file of a folder; returns the agents changed since `since`: by the meta
 * file, and with `transcripts` also by the transcript (the meta is written only at start and end).
 */
function indexDir(dir: string, index: Map<string, string>, since?: number, transcripts = false): string[] {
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
    if (since === undefined) continue;
    const st = statOrUndefined(file);
    if (st && st.mtimeMs >= since) found.push(m[1]);
    else if (transcripts) {
      const t = statOrUndefined(file.replace(/\.meta\.json$/, '.jsonl'));
      if (t && t.mtimeMs >= since) found.push(m[1]);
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
  parentEndedAt?: number;
  /** From the session's transcript; remembered in the index once seen. */
  parent?: ParentSignals;
  index: MetaIndex;
  ends: EndCache;
}

/**
 * All agents of a session worth looking at: with hook events, with a recently changed meta file,
 * or still in view since an earlier refresh. The first look at a session also checks transcripts,
 * so agents that started long ago and still work are found without the hook too.
 */
export function collectAgents(c: CollectInput): AgentView[] {
  const since = c.now - SCAN_WINDOW_MS;
  const first = c.index.fullScanAt === 0;
  // agents that write without hook events: on the first look, then once a minute — one that went
  // out of view after an hour of quiet (a long tool call) shows again when it goes on
  const lookAtTranscripts = c.now - c.index.transcriptScanAt >= TRANSCRIPT_SCAN_EVERY_MS;
  if (lookAtTranscripts) c.index.transcriptScanAt = c.now;
  const ids = new Set<string>([...c.events.keys(), ...c.index.live]);
  const files = c.index.files;
  for (const id of indexDir(c.dir, files, since, lookAtTranscripts)) ids.add(id);
  const wfRoot = path.join(c.dir, 'workflows');
  let runs: string[] = [];
  try {
    runs = fs.readdirSync(wfRoot);
  } catch {
    /* no workflows */
  }
  // a new agent in a run changes the folder; an agent with events may sit in an older run
  const unknown = [...ids].filter((id) => !files.has(id) && !c.index.missing.has(id));
  const searchAll = first || (unknown.length > 0 && c.now - c.index.fullScanAt >= FULL_SCAN_EVERY_MS);
  if (searchAll) c.index.fullScanAt = c.now;
  const activeRuns = new Set<string>();
  for (const run of runs) {
    const runDir = path.join(wfRoot, run);
    const st = statOrUndefined(runDir);
    if (!st || !st.isDirectory()) continue;
    if (st.mtimeMs >= since) activeRuns.add(runDir);
    if (first || st.mtimeMs >= since || (lookAtTranscripts && c.now - st.mtimeMs < RUN_LOOK_BACK_MS)) for (const id of indexDir(runDir, files, since, lookAtTranscripts)) ids.add(id);
    else if (searchAll) indexDir(runDir, files);
  }
  if (searchAll) {
    if (c.index.missing.size > 1000) c.index.missing.clear();
    for (const id of unknown) if (!files.has(id)) c.index.missing.add(id);
  }
  if (c.index.detached.size > 5000) c.index.detached.clear();
  if (c.index.taskEnds.size > 5000) c.index.taskEnds.clear();
  // The tail of the session's transcript (c.parent) loses them as the session goes on: after a
  // reload, in a second window or when VS Code starts later, the whole transcript is searched once,
  // then only what was added.
  const whole = readParentSignals(path.dirname(c.dir) + '.jsonl', c.index.parentScan);
  for (const sig of [c.parent, whole]) {
    for (const id of sig?.detached ?? []) c.index.detached.add(id);
    for (const t of sig?.taskEnds ?? []) if (t.at > (c.index.taskEnds.get(t.id) ?? 0)) c.index.taskEnds.set(t.id, t.at);
  }
  // a workflow run ends with <session>/workflows/<run>.json (also when it was killed)
  const runEnds = new Map<string, number | undefined>();
  const runOverAt = (metaFile: string): number | undefined => {
    const run = path.dirname(metaFile);
    if (path.dirname(run) !== wfRoot) return undefined;
    if (!runEnds.has(run)) runEnds.set(run, statOrUndefined(path.join(path.dirname(c.dir), 'workflows', `${path.basename(run)}.json`))?.mtimeMs);
    return runEnds.get(run);
  };

  const out: AgentView[] = [];
  for (const id of ids) {
    const event = c.events.get(id);
    const metaFile = files.get(id) ?? path.join(c.dir, `agent-${id}.meta.json`);
    const transcript = metaFile.replace(/\.meta\.json$/, '.jsonl');
    let tSt: fs.Stats | undefined;
    if (event?.event === 'SubagentStop' && c.now - event.at > AGENT_LINGER_MS) {
      // finished long ago and not written since: out of view, the meta file is not needed
      tSt = statOrUndefined(transcript);
      if (!tSt || tSt.mtimeMs <= event.at) continue;
    }
    const metaSt = statOrUndefined(metaFile);
    if (!metaSt) continue; // only real agents: an id without a meta file is ignored
    tSt ??= statOrUndefined(transcript);
    const meta = metaOf(metaFile, metaSt, c.index.metas);
    const inWorkflow = meta.inWorkflowRun === true || meta.agentType === 'workflow-subagent' || metaFile.includes(`${path.sep}workflows${path.sep}`);
    const finished = meta.finished === true || meta.stoppedByUser === true;
    // a rewritten meta alone is no proof (it is also rewritten when the agent changes worktree)
    const resumed = !!tSt && wasResumed(metaSt.birthtimeMs, tSt.birthtimeMs, finished) && promptAfterEnd(transcript, tSt, c.index.resumeScans);
    const waited = agentWaited({ requestShape: meta.requestShape, inWorkflow, spawnDepth: meta.spawnDepth, resumed, detached: c.index.detached.has(id) });
    const writtenAt = tSt?.mtimeMs ?? metaSt.mtimeMs;
    // stopped well after the last write: the end of the transcript is not needed (near the stop it
    // is — a resume prompt may come with the stop mark)
    const stopped = (event?.event === 'SubagentStop' && writtenAt <= event.at - RESUME_GRACE_MS) || (finished && writtenAt <= metaSt.mtimeMs - RESUME_GRACE_MS);
    let end: TranscriptEnd | undefined;
    if (tSt && !stopped) {
      const cached = c.ends.get(transcript);
      if (cached && cached.mtime === tSt.mtimeMs && cached.size === tSt.size) end = cached.end;
      else {
        end = transcriptEnd(transcript);
        c.ends.set(transcript, { mtime: tSt.mtimeMs, size: tSt.size, end });
      }
    }
    const s = agentStatus({
      now: c.now,
      staleAfterMs: c.staleAfterMs,
      event,
      finished,
      metaAt: metaSt.mtimeMs,
      overAt: runOverAt(metaFile) ?? c.index.taskEnds.get(id),
      writtenAt,
      end,
      waited,
      parentEvent: c.parentEvent,
      parentInterruptedAt: c.parentInterruptedAt,
      parentEndedAt: c.parentEndedAt,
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
      startedAt: startOf(id, metaSt, tSt, transcript, c),
      lastAt: s.lastAt,
      doneAt: s.doneAt,
      action: event?.action,
      line: event?.line,
      lineKind: event?.lineKind,
    });
  }
  c.index.live = new Set(
    out
      .filter((a) =>
        a.status === 'done' ? a.doneAt !== undefined && c.now - a.doneAt < AGENT_LINGER_MS : a.status === 'waiting' || c.now - a.lastAt < AGENT_DROP_MS,
      )
      .map((a) => a.id),
  );
  for (const id of c.index.live) {
    const run = path.dirname(files.get(id) ?? c.dir);
    if (path.dirname(run) === wfRoot) activeRuns.add(run);
  }
  c.index.runs = [...activeRuns];
  return out;
}

/**
 * Might the agent have been resumed? Claude Code writes its meta file anew each time the agent
 * starts again (without "finished"), so the file is born well after the transcript. The turn that
 * resumed it does not wait for it, whatever the first run was. Unknown birth times (0): no. The
 * meta is also rewritten for other reasons, so promptAfterEnd confirms it.
 */
export function wasResumed(metaBorn: number, transcriptBorn: number, finished: boolean): boolean {
  return !finished && transcriptBorn > 0 && metaBorn > transcriptBorn + 10_000;
}

/** How far a transcript was searched for a resume, and what was found. */
export interface ResumeScan {
  /** Bytes read (up to the end of the last whole line). */
  offset: number;
  /** An end mark was seen. */
  ended: boolean;
  /** A new prompt came after an end mark: the agent was resumed. */
  found: boolean;
}

const RESUME_CHUNK = 4 * 1024 * 1024;

/**
 * Does the transcript have a new prompt after an end mark (an accepted hand-back, a final
 * answer, an API error, a stop)? Only the part added since the last call is read.
 */
export function promptAfterEnd(file: string, st: { size: number }, cache: Map<string, ResumeScan>): boolean {
  let scan = cache.get(file);
  if (scan?.found) return true;
  if (!scan || st.size < scan.offset) scan = { offset: 0, ended: false, found: false };
  if (cache.size > 2000) cache.clear();
  cache.set(file, scan);
  if (st.size <= scan.offset) return false;
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    let rest = Buffer.alloc(0);
    let at = scan.offset;
    while (at < st.size && !scan.found) {
      const buf = Buffer.alloc(Math.min(RESUME_CHUNK, st.size - at));
      const n = fs.readSync(fd, buf, 0, buf.length, at);
      if (n <= 0) break;
      at += n;
      const data = rest.length ? Buffer.concat([rest, buf.subarray(0, n)]) : buf.subarray(0, n);
      const cut = data.lastIndexOf(0x0a);
      if (cut < 0) {
        rest = data;
        continue;
      }
      rest = data.subarray(cut + 1);
      for (const line of data.toString('utf8', 0, cut).split('\n')) {
        const kind = lineKind(line);
        if (kind === 'prompt' && scan.ended) {
          scan.found = true;
          break;
        }
        if (kind === 'end') scan.ended = true;
      }
      scan.offset = at - rest.length;
    }
  } catch {
    /* read again next time */
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return scan.found;
}

/**
 * Agents moved to the background and task notifications in the part of the session's transcript
 * added since the last call (the first call reads all of it). Only lines that name one are parsed.
 */
export function readParentSignals(file: string, scan: { offset: number }): ParentSignals | undefined {
  const st = statOrUndefined(file);
  if (!st) return undefined;
  if (st.size < scan.offset) scan.offset = 0;
  if (st.size <= scan.offset) return undefined;
  const lines: string[] = [];
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'r');
    let rest = Buffer.alloc(0);
    let at = scan.offset;
    while (at < st.size) {
      const buf = Buffer.alloc(Math.min(RESUME_CHUNK, st.size - at));
      const n = fs.readSync(fd, buf, 0, buf.length, at);
      if (n <= 0) break;
      at += n;
      const data = rest.length ? Buffer.concat([rest, buf.subarray(0, n)]) : buf.subarray(0, n);
      const cut = data.lastIndexOf(0x0a);
      if (cut < 0) {
        rest = data;
        continue;
      }
      rest = data.subarray(cut + 1);
      const text = data.toString('utf8', 0, cut);
      if (text.includes('"async_launched"') || text.includes('<task-notification>')) {
        for (const line of text.split('\n')) if (line.includes('"async_launched"') || line.includes('<task-notification>')) lines.push(line);
      }
      scan.offset = at - rest.length;
    }
  } catch {
    /* read again next time */
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
  return lines.length ? extractAgentSignals(lines) : undefined;
}

/** An end mark, a new prompt, or neither (see lastMessageEnd for the same rules read backwards). */
function lineKind(line: string): 'end' | 'prompt' | undefined {
  if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"')) return undefined;
  let o: any;
  try {
    o = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!o || typeof o !== 'object') return undefined;
  const content = o.message?.content;
  if (o.type === 'assistant') {
    if (o.isApiErrorMessage === true) return o.message?.stop_reason !== 'tool_use' ? 'end' : undefined;
    const text = Array.isArray(content) && content.some((x: any) => x && x.type === 'text');
    return text && o.message?.stop_reason === 'end_turn' ? 'end' : undefined;
  }
  if (o.type !== 'user' || o.isCompactSummary === true) return undefined;
  const blocks: any[] = Array.isArray(content) ? content.filter((b: any) => b && typeof b === 'object') : [];
  const marks = (t: unknown) => String(t ?? '').trimStart().startsWith(INTERRUPTED);
  if (o.isMeta !== true && (typeof content === 'string' ? marks(content) : blocks.some((b) => b.type === 'text' && marks(b.text)))) return 'end';
  const results = blocks.filter((b) => b.type === 'tool_result');
  if (!results.length) return 'prompt';
  return o.toolEndsTurn === true && !results.some((b) => b.is_error === true) ? 'end' : undefined;
}

function metaOf(file: string, st: fs.Stats, cache: MetaIndex['metas']): Meta {
  const hit = cache.get(file);
  if (hit && hit.mtime === st.mtimeMs) return hit.meta;
  const meta = readMeta(file);
  if (!meta) return {}; // being replaced right now — read again next time
  cache.set(file, { mtime: st.mtimeMs, meta });
  return meta;
}

/**
 * When the agent started: the transcript's birth time (or its first line), never moved later.
 * The meta file's birth time alone is not enough — Claude Code replaces the file when the agent ends.
 */
function startOf(id: string, metaSt: fs.Stats, tSt: fs.Stats | undefined, transcript: string, c: CollectInput): number {
  const known = c.index.started.get(id);
  if (known !== undefined) return known;
  const metaBorn = metaSt.birthtimeMs > 0 ? metaSt.birthtimeMs : Infinity;
  if (tSt) {
    const at = Math.min(tSt.birthtimeMs > 0 ? tSt.birthtimeMs : firstTimestamp(transcript) ?? Infinity, metaBorn);
    if (Number.isFinite(at)) {
      if (c.index.started.size > 5000) c.index.started.clear();
      c.index.started.set(id, at);
      return at;
    }
  }
  // no transcript yet: it was just started
  return Number.isFinite(metaBorn) ? metaBorn : Math.min(metaSt.mtimeMs, c.now);
}
