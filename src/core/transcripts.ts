import * as fs from 'fs';
import * as path from 'path';

/**
 * Reads session titles from Claude Code transcripts (~/.claude/projects/<dir>/<sessionId>.jsonl).
 * Files can be hundreds of MB, so only the head and the tail are read — the same places
 * Claude Code itself looks for titles.
 */
export interface SessionInfo {
  id: string;
  file: string;
  mtimeMs: number;
  size: number;
  title: string;
  interrupted: boolean;
  /**
   * Its last conversation message is Claude Code's error message of a turn that stopped on an API
   * error (isApiErrorMessage): Claude Code's word for the error (rate_limit, server_error, …), '' when
   * it gives none. No Stop hook event follows such a turn.
   */
  apiError?: string;
  /**
   * Time of the last conversation message. The file's mtime is NOT activity: Claude Code
   * appends title / owner / cost lines (without timestamps) whenever it restores a session.
   */
  lastMessageAt?: number;
  /**
   * Time of the last message of the conversation itself: not a compaction summary or a reminder
   * that Claude Code writes on its own (it compacts a long, idle session in the background, and no
   * hook event follows). Brings a hidden session back (store).
   */
  lastWorkAt?: number;
  /** Where the conversation stopped (tooltip): your last prompt, the start of Claude's reply to it, the git branch. */
  lastPrompt?: string;
  lastReply?: string;
  gitBranch?: string;
  /** What the transcript says about the session's sub-agents. */
  agentSignals?: AgentSignals;
  /** The folder the session ran in (names a project of another window that published nothing). */
  cwd?: string;
}

const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 256 * 1024;
/** How far back from the end a big transcript is read when its tail holds no message that tells whether it was interrupted or when it last worked. */
const BACK_BYTES = 2 * 1024 * 1024;
const MAX_TITLE = 120;
const MAX_PREVIEW = 280;

function readRange(fd: number, start: number, length: number): string {
  const buf = Buffer.alloc(length);
  const n = fs.readSync(fd, buf, 0, length, start);
  return buf.toString('utf8', 0, n);
}

/** Splits a chunk into lines. A tail chunk starts mid-line, so its first line is dropped. */
export function chunkLines(chunk: string, startsMidLine: boolean): string[] {
  const lines = chunk.split('\n');
  if (startsMidLine) lines.shift();
  return lines.filter((l) => l.trim().length > 0);
}

function cleanTitle(s: string, max = MAX_TITLE): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > max ? one.slice(0, max - 1) + '…' : one;
}

/** How much of the end Claude Code reads for a session's custom title (and of the start): 64 KB. */
export const CLAUDE_TITLE_BYTES = 64 * 1024;

/** The lines of the last `bytes` of a file, from lines read further back (the tail). */
export function lastBytesOf(lines: string[], bytes: number): string[] {
  let n = 0;
  let i = lines.length;
  while (i > 0) {
    const size = Buffer.byteLength(lines[i - 1], 'utf8') + 1;
    if (n + size > bytes) break;
    n += size;
    i--;
  }
  return lines.slice(i);
}

function lastOf(lines: string[], type: string, key: string, max = MAX_TITLE): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l.includes(`"${type}"`)) continue;
    try {
      const o = JSON.parse(l);
      if (o && o.type === type && typeof o[key] === 'string' && o[key].trim()) return cleanTitle(o[key], max);
    } catch {
      /* partial line */
    }
  }
  return undefined;
}

function messageText(o: any): string {
  const c = o?.message?.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c
      .filter((p: any) => p && p.type === 'text' && typeof p.text === 'string')
      .map((p: any) => p.text)
      .join(' ');
  }
  return '';
}

function firstPrompt(lines: string[], max = MAX_TITLE): string | undefined {
  for (const l of lines) {
    if (!l.includes('"type":"user"')) continue;
    try {
      const o = JSON.parse(l);
      if (o.type !== 'user' || o.isMeta) continue;
      const t = messageText(o).trim();
      if (t && !t.startsWith('<')) return cleanTitle(t.split('\n')[0], max);
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

/**
 * Same priority as Claude Code: custom title → AI title → last prompt → summary → first prompt. A
 * custom title in the last 64 KB first (what Claude Code reads of the end — of the end only that, for
 * every kind of title line), then the one Claude Code
 * keeps in its side file (`side`, read only then — see sideTitleFile), then one in the head: a long
 * session's /rename line may be far from both ends. `max`: the length a title is cut to.
 */
export function extractTitle(head: string[], tail: string[], side?: string | (() => string | undefined), max = MAX_TITLE): string | undefined {
  // of the end, Claude Code reads its last 64 KB for a title
  const end = lastBytesOf(tail, CLAUDE_TITLE_BYTES);
  const fromSide = (): string | undefined => {
    const t = typeof side === 'function' ? side() : side;
    return t?.trim() ? cleanTitle(t, max) : undefined;
  };
  return (
    lastOf(end, 'custom-title', 'customTitle', max) ??
    fromSide() ??
    lastOf(head, 'custom-title', 'customTitle', max) ??
    lastOf(end, 'ai-title', 'aiTitle', max) ??
    lastOf(head, 'ai-title', 'aiTitle', max) ??
    lastOf(end, 'last-prompt', 'lastPrompt', max) ??
    lastOf(end, 'summary', 'summary', max) ??
    firstPrompt(head, max)
  );
}

/**
 * Is the last conversation message Claude Code's "[Request interrupted by user…]"? Undefined when
 * the lines hold no message that tells: none at all, or only a compaction summary and lines Claude
 * Code marks as meta (it compacts an idle session in the background and adds a reminder after the
 * summary — no new message of the conversation). Lines that are no message do not count against
 * the limit (Claude Code appends title and cost lines whenever it restores a session).
 */
function interruptedIn(lines: string[]): boolean | undefined {
  for (let i = lines.length - 1, parsed = 0; i >= 0 && parsed < 200; i--) {
    const l = lines[i];
    if (!l.includes('"type":"user"') && !l.includes('"type":"assistant"')) continue;
    parsed++;
    try {
      const o = JSON.parse(l);
      if (o.type === 'assistant') return false;
      if (o.type !== 'user' || o.isCompactSummary === true) continue;
      if (messageText(o).trim().startsWith('[Request interrupted by user')) return true;
      if (o.isMeta === true) continue;
      return false;
    } catch {
      /* partial line */
    }
  }
  return undefined;
}

/**
 * Is the last conversation message Claude Code's message of a turn that stopped on an API error
 * (an assistant line with isApiErrorMessage)? Its error word ('' when none), null when the last
 * message is another one, undefined when the lines hold no message that tells — by the rules of
 * interruptedIn (a compaction summary and meta lines do not count).
 */
function apiErrorIn(lines: string[]): string | null | undefined {
  for (let i = lines.length - 1, parsed = 0; i >= 0 && parsed < 200; i--) {
    const l = lines[i];
    if (!l.includes('"type":"user"') && !l.includes('"type":"assistant"')) continue;
    parsed++;
    try {
      const o = JSON.parse(l);
      if (o.type === 'assistant') return o.isApiErrorMessage === true ? (typeof o.error === 'string' && /^[a-z_]{1,40}$/.test(o.error) ? o.error : '') : null;
      if (o.type !== 'user' || o.isCompactSummary === true || o.isMeta === true) continue;
      return null;
    } catch {
      /* partial line */
    }
  }
  return undefined;
}

/** Claude Code's error word when the last conversation message says the turn stopped on an API error, else undefined. */
export function apiErrorOf(tail: string[]): string | undefined {
  return apiErrorIn(tail) ?? undefined;
}

/**
 * True when the last conversation message is Claude Code's "[Request interrupted by user…]". A
 * compaction summary after it, and the meta lines Claude Code adds with it, do not count: Claude
 * Code compacts an idle session in the background.
 */
export function isInterrupted(tail: string[]): boolean {
  return interruptedIn(tail) ?? false;
}

/** Timestamp of the last user / assistant message (that `skip` does not leave out), or undefined. */
function lastTime(lines: string[], skip?: (o: any) => boolean): number | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l.includes('"timestamp"') || (!l.includes('"type":"user"') && !l.includes('"type":"assistant"'))) continue;
    try {
      const o = JSON.parse(l);
      if ((o.type === 'user' || o.type === 'assistant') && typeof o.timestamp === 'string' && !skip?.(o)) {
        const t = Date.parse(o.timestamp);
        if (!Number.isNaN(t)) return t;
      }
    } catch {
      /* partial line */
    }
  }
  return undefined;
}

/** Timestamp of the last user / assistant message, or undefined. */
export function lastMessageTime(lines: string[]): number | undefined {
  return lastTime(lines);
}

/**
 * Timestamp of the last message of the conversation itself, or undefined: not a compaction summary
 * (Claude Code also compacts an idle session in the background, on /compact and on a resume) nor a
 * line it marks as meta (reminders, caveats, what it adds on its own).
 */
export function lastWorkTime(lines: string[]): number | undefined {
  return lastTime(lines, (o) => o.isCompactSummary === true || o.isMeta === true);
}

/** One line of plain text from markdown: no code blocks, emphasis, links or list markers. */
export function plainPreview(text: string, max = MAX_PREVIEW): string {
  const plain = text
    .replace(/```[\s\S]*?(```|$)/g, ' ⟨code⟩ ')
    .replace(/`([^`\n]*)`/g, '$1')
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, '$1')
    .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gm, '')
    .replace(/(\*\*|__|~~)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > max ? plain.slice(0, max - 1).trimEnd() + '…' : plain;
}

function textParts(o: any): string[] {
  const c = o?.message?.content;
  if (typeof c === 'string') return [c];
  if (!Array.isArray(c)) return [];
  return c.filter((p: any) => p && p.type === 'text' && typeof p.text === 'string').map((p: any) => p.text);
}

/** Your own prompt — not a tool result, a reminder, a compaction summary or "[Request interrupted…]". */
function humanPrompt(o: any): string | undefined {
  if (o?.type !== 'user' || o.isMeta || o.isCompactSummary || o.isSidechain) return undefined;
  const text = textParts(o)
    .map((t) => t.trim())
    .filter((t) => t && !t.startsWith('<') && !t.startsWith('[Request interrupted'))
    .join('\n');
  if (!text) return undefined;
  return o.origin && o.origin.kind && o.origin.kind !== 'human' ? undefined : text;
}

export interface Resume {
  lastPrompt?: string;
  lastReply?: string;
  gitBranch?: string;
}

/**
 * Where a session stopped, from the tail of its transcript. The prompt itself is often far
 * before the tail (tool output is large), but Claude Code keeps re-writing a "last-prompt" line.
 * A reply older than the last prompt belongs to the previous question, so it is left out.
 */
export function extractResume(tail: string[]): Resume {
  const r: Resume = {};
  let promptIdx = -1;
  let promptText: string | undefined;
  let replyIdx = -1;
  for (let i = tail.length - 1; i >= 0; i--) {
    const l = tail[i];
    const isUser = l.includes('"type":"user"');
    const isAssistant = l.includes('"type":"assistant"');
    const isLastPrompt = !r.lastPrompt && l.includes('"last-prompt"');
    if (!isUser && !isAssistant && !isLastPrompt) continue;
    let o: any;
    try {
      o = JSON.parse(l);
    } catch {
      continue;
    }
    if (o.type === 'last-prompt' && typeof o.lastPrompt === 'string' && o.lastPrompt.trim()) {
      r.lastPrompt = plainPreview(o.lastPrompt);
      continue;
    }
    if ((o.type === 'user' || o.type === 'assistant') && !r.gitBranch && typeof o.gitBranch === 'string' && o.gitBranch) r.gitBranch = o.gitBranch;
    if (o.type === 'assistant' && replyIdx < 0 && !o.isSidechain && !o.isApiErrorMessage) {
      const text = textParts(o).join(' ').trim();
      if (text) {
        replyIdx = i;
        r.lastReply = plainPreview(text);
      }
    }
    if (o.type === 'user' && promptIdx < 0) {
      const t = humanPrompt(o);
      if (t) {
        promptIdx = i;
        promptText = t;
      }
    }
    if (r.lastPrompt && r.gitBranch && replyIdx >= 0 && promptIdx >= 0) break;
  }
  if (!r.lastPrompt && promptText) r.lastPrompt = plainPreview(promptText);
  if (promptIdx > replyIdx) delete r.lastReply; // Claude has not answered the last prompt yet
  return r;
}

/** Sub-agents started in or moved to the background, and task notifications that end one. */
export interface AgentSignals {
  detached: string[];
  taskEnds: { id: string; at: number }[];
}

const AGENT_ID = /^[0-9A-Za-z_-]{1,80}$/;
/** Final statuses of a task notification (an agent that is resumed later gets a new one). */
const TASK_DONE = new Set(['completed', 'failed', 'stopped', 'killed']);

/**
 * From the session's tail: the tool result of an Agent call that went to the background
 * ("async_launched", also when a running agent is moved there), and Claude Code's task
 * notifications — it does not always write a stop mark into a stopped agent's own transcript. A
 * notification in any of its three forms (taskNotificationText): most often it is only queued, or
 * handed over while Claude works — a user line of its own comes for few of them.
 */
export function extractAgentSignals(tail: string[]): AgentSignals {
  const r: AgentSignals = { detached: [], taskEnds: [] };
  for (const l of tail) {
    const launched = l.includes('"async_launched"');
    const notified = l.includes('<task-notification>');
    if (!launched && !notified) continue;
    let o: any;
    try {
      o = JSON.parse(l);
    } catch {
      continue;
    }
    if (!o || typeof o !== 'object') continue;
    const res = o.type === 'user' ? o.toolUseResult : undefined;
    if (launched && res && typeof res === 'object' && res.status === 'async_launched' && typeof res.agentId === 'string' && AGENT_ID.test(res.agentId)) {
      r.detached.push(res.agentId);
    }
    const text = notified ? taskNotificationText(o) : undefined;
    if (text === undefined) continue;
    const at = typeof o.timestamp === 'string' ? Date.parse(o.timestamp) : NaN;
    if (!(at > 0)) continue;
    // one line may hold more than one
    for (const m of text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
      const id = /<task-id>([0-9A-Za-z_-]{1,80})<\/task-id>/.exec(m[1])?.[1];
      const status = /<status>([a-z_]{1,20})<\/status>/.exec(m[1])?.[1];
      if (id && status && TASK_DONE.has(status)) r.taskEnds.push({ id, at });
    }
  }
  return r;
}

/**
 * The text of a task notification Claude Code wrote, in any of its three forms; undefined for any
 * other line. Handed to Claude as a user line with origin.kind "task-notification"; while Claude
 * works, as an "attachment" line of a queued command with that origin; and first queued (a
 * "queue-operation" line, "enqueue", the notification as its content — only one that is nothing
 * but notifications). Only Claude Code's own: a prompt of yours that quotes one is none.
 * (core/tasks.ts reads the same three forms for tasks in the background.)
 */
function taskNotificationText(o: any): string | undefined {
  const fromClaudeCode = (x: any) => x?.origin?.kind === 'task-notification';
  let text: string | undefined;
  if (o.type === 'user' && fromClaudeCode(o)) text = textParts(o).join('\n');
  else if (o.type === 'attachment' && o.attachment && typeof o.attachment === 'object' && fromClaudeCode(o.attachment) && typeof o.attachment.prompt === 'string') text = o.attachment.prompt;
  else if (o.type === 'queue-operation' && o.operation === 'enqueue' && typeof o.content === 'string') text = o.content;
  return text !== undefined && text.trimStart().startsWith('<task-notification>') ? text : undefined;
}

/** The cwd of the first message that has one. */
export function firstCwd(lines: string[]): string | undefined {
  for (const l of lines) {
    if (!l.includes('"cwd"')) continue;
    try {
      const o = JSON.parse(l);
      if (o && typeof o.cwd === 'string' && o.cwd) return o.cwd;
    } catch {
      /* partial line */
    }
  }
  return undefined;
}

function isSidechain(head: string[]): boolean {
  for (const l of head.slice(0, 5)) {
    if (l.includes('"isSidechain":true')) return true;
  }
  return false;
}

/**
 * Claude Code's side file with a session's custom title: <project dir>/<session id>/custom-title.json,
 * next to the transcript ({"customTitle": …, "by": …, "at": …}). Written by Claude Code, only read here.
 */
export function sideTitleFile(transcript: string): string {
  return path.join(path.dirname(transcript), path.basename(transcript, '.jsonl'), 'custom-title.json');
}

const MAX_SIDE_BYTES = 64 * 1024;

/** The custom title in Claude Code's side file, or undefined (none, unreadable, not that shape). */
export function readSideTitle(file: string): string | undefined {
  try {
    if (fs.statSync(file).size > MAX_SIDE_BYTES) return undefined;
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    return o && typeof o === 'object' && typeof o.customTitle === 'string' && o.customTitle.trim() ? o.customTitle : undefined;
  } catch {
    return undefined;
  }
}

/** The time of the side file (a title it changes is read again), '' when there is none. */
function sideStamp(file: string): string {
  try {
    const st = fs.statSync(file, { throwIfNoEntry: false });
    return st ? String(st.mtimeMs) : '';
  } catch {
    return '';
  }
}

/**
 * A session's title in full (cut as Claude Code cuts a name: 200 characters), for a box that edits
 * it — the tree's title is cut shorter. undefined: unreadable.
 */
export function fullTitle(file: string): string | undefined {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const head = chunkLines(readRange(fd, 0, Math.min(HEAD_BYTES, size)), false);
      const tailStart = Math.max(0, size - TAIL_BYTES);
      const tail = size <= HEAD_BYTES ? head : chunkLines(readRange(fd, tailStart, size - tailStart), tailStart > 0);
      return extractTitle(head, tail, () => readSideTitle(sideTitleFile(file)), CLAUDE_NAME_LENGTH);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/** The longest name Claude Code gives a session (it cuts a /rename name to this many characters). */
export const CLAUDE_NAME_LENGTH = 200;

export class TranscriptCache {
  private cache = new Map<string, SessionInfo | null>();
  private stamps = new Map<string, string>();

  /** Returns undefined for sub-agent transcripts and unreadable files. */
  read(file: string): SessionInfo | undefined {
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      // the stamp goes too: a file that comes back with the same time and size is read again
      this.cache.delete(file);
      this.stamps.delete(file);
      return undefined;
    }
    const side = sideTitleFile(file);
    const stamp = `${st.mtimeMs}:${st.size}:${sideStamp(side)}`;
    if (this.stamps.get(file) === stamp) return this.cache.get(file) ?? undefined;

    const prev = this.cache.get(file);
    let info: SessionInfo | null = null;
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const head = chunkLines(readRange(fd, 0, Math.min(HEAD_BYTES, st.size)), false);
        const tailStart = Math.max(0, st.size - TAIL_BYTES);
        // the whole file when it fits in the head; else its last TAIL_BYTES (all of it for a file up to that size)
        const tail = st.size <= HEAD_BYTES ? head : chunkLines(readRange(fd, tailStart, st.size - tailStart), tailStart > 0);
        if (!isSidechain(head)) {
          // No message that tells in the tail (a large compaction, many lines Claude Code writes on its
          // own): as read before when all that was added since is in the tail, else read back further
          // (once for both).
          const grew = prev ? st.size - prev.size : -1;
          const before = prev && grew >= 0 && grew <= TAIL_BYTES / 2 ? prev : undefined;
          const backFrom = Math.max(0, st.size - BACK_BYTES);
          let back: string[] | undefined;
          const backLines = (): string[] => (back ??= chunkLines(readRange(fd, backFrom, st.size - backFrom), backFrom > 0));
          let interrupted = interruptedIn(tail);
          if (interrupted === undefined && tailStart > 0) interrupted = before ? before.interrupted : interruptedIn(backLines());
          let apiError = apiErrorIn(tail);
          if (apiError === undefined && tailStart > 0) apiError = before ? before.apiError : apiErrorIn(backLines());
          // The same for the last work: a session resumed in a terminal, then compacted in the background
          // while no window read it, worked at its end, not at the start of the file. The head only when
          // even the lines read back hold no message of the conversation.
          let lastWorkAt = lastWorkTime(tail);
          if (lastWorkAt === undefined && tailStart > 0) {
            lastWorkAt = before ? before.lastWorkAt : (lastWorkTime(backLines()) ?? (backFrom > 0 ? lastWorkTime(head) : undefined));
          }
          info = {
            id: path.basename(file, '.jsonl'),
            file,
            mtimeMs: st.mtimeMs,
            size: st.size,
            title: extractTitle(head, tail, () => readSideTitle(side)) ?? 'Untitled session',
            interrupted: interrupted ?? false,
            ...(typeof apiError === 'string' ? { apiError } : {}),
            lastMessageAt: lastMessageTime(tail) ?? (tailStart === 0 ? undefined : lastMessageTime(head)),
            lastWorkAt,
            ...extractResume(tail),
            agentSignals: extractAgentSignals(tail),
            cwd: firstCwd(head) ?? firstCwd(tail),
          };
        }
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      info = null;
    }
    this.cache.set(file, info);
    this.stamps.set(file, stamp);
    return info ?? undefined;
  }

  /** Forgets every file not in `keep` (files of projects no longer listed). */
  retain(keep: ReadonlySet<string>): void {
    for (const file of [...this.stamps.keys()]) {
      if (keep.has(file)) continue;
      this.stamps.delete(file);
      this.cache.delete(file);
    }
  }

  get size(): number {
    return this.stamps.size;
  }
}

export function listTranscripts(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.jsonl'))
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}
