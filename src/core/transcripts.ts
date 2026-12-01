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
   * Time of the last conversation message. The file's mtime is NOT activity: Claude Code
   * appends title / owner / cost lines (without timestamps) whenever it restores a session.
   */
  lastMessageAt?: number;
}

const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 256 * 1024;
const MAX_TITLE = 120;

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

function cleanTitle(s: string): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > MAX_TITLE ? one.slice(0, MAX_TITLE - 1) + '…' : one;
}

function lastOf(lines: string[], type: string, key: string): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l.includes(`"${type}"`)) continue;
    try {
      const o = JSON.parse(l);
      if (o && o.type === type && typeof o[key] === 'string' && o[key].trim()) return cleanTitle(o[key]);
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

function firstPrompt(lines: string[]): string | undefined {
  for (const l of lines) {
    if (!l.includes('"type":"user"')) continue;
    try {
      const o = JSON.parse(l);
      if (o.type !== 'user' || o.isMeta) continue;
      const t = messageText(o).trim();
      if (t && !t.startsWith('<')) return cleanTitle(t.split('\n')[0]);
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

/** Same priority as Claude Code: custom title → AI title → last prompt → summary → first prompt. */
export function extractTitle(head: string[], tail: string[]): string | undefined {
  return (
    lastOf(tail, 'custom-title', 'customTitle') ??
    lastOf(head, 'custom-title', 'customTitle') ??
    lastOf(tail, 'ai-title', 'aiTitle') ??
    lastOf(head, 'ai-title', 'aiTitle') ??
    lastOf(tail, 'last-prompt', 'lastPrompt') ??
    lastOf(tail, 'summary', 'summary') ??
    firstPrompt(head)
  );
}

/** True when the last conversation message is Claude Code's "[Request interrupted by user…]". */
export function isInterrupted(tail: string[]): boolean {
  for (let i = tail.length - 1, seen = 0; i >= 0 && seen < 200; i--, seen++) {
    const l = tail[i];
    if (!l.includes('"type":"user"') && !l.includes('"type":"assistant"')) continue;
    try {
      const o = JSON.parse(l);
      if (o.type === 'assistant') return false;
      if (o.type === 'user') return messageText(o).trim().startsWith('[Request interrupted by user');
    } catch {
      /* partial line */
    }
  }
  return false;
}

/** Timestamp of the last user / assistant message, or undefined. */
export function lastMessageTime(lines: string[]): number | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (!l.includes('"timestamp"') || (!l.includes('"type":"user"') && !l.includes('"type":"assistant"'))) continue;
    try {
      const o = JSON.parse(l);
      if ((o.type === 'user' || o.type === 'assistant') && typeof o.timestamp === 'string') {
        const t = Date.parse(o.timestamp);
        if (!Number.isNaN(t)) return t;
      }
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

export class TranscriptCache {
  private cache = new Map<string, SessionInfo | null>();
  private stamps = new Map<string, string>();

  /** Returns undefined for sub-agent transcripts and unreadable files. */
  read(file: string): SessionInfo | undefined {
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      this.cache.delete(file);
      return undefined;
    }
    const stamp = `${st.mtimeMs}:${st.size}`;
    if (this.stamps.get(file) === stamp) return this.cache.get(file) ?? undefined;

    let info: SessionInfo | null = null;
    try {
      const fd = fs.openSync(file, 'r');
      try {
        const head = chunkLines(readRange(fd, 0, Math.min(HEAD_BYTES, st.size)), false);
        const tailStart = Math.max(0, st.size - TAIL_BYTES);
        const tail = tailStart === 0 ? head : chunkLines(readRange(fd, tailStart, st.size - tailStart), true);
        if (!isSidechain(head)) {
          info = {
            id: path.basename(file, '.jsonl'),
            file,
            mtimeMs: st.mtimeMs,
            size: st.size,
            title: extractTitle(head, tail) ?? 'Untitled session',
            interrupted: isInterrupted(tail),
            lastMessageAt: lastMessageTime(tail) ?? (tailStart === 0 ? undefined : lastMessageTime(head)),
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
