/**
 * Live status of a session, derived from the latest Claude Code hook event.
 * Pure module: no VS Code imports, unit-tested.
 */
import type { ActivityKind } from './agents';

export type Status = 'running' | 'waiting' | 'done' | 'idle' | 'stale';

export interface HookEvent {
  sessionId: string;
  event: string;
  /** When the event was written (state file mtime), ms. */
  at: number;
  cwd?: string;
  transcriptPath?: string;
  toolName?: string;
  notificationType?: string;
  sessionTitle?: string;
  agentId?: string;
  /** Sub-agent events: a short line about the tool call (core/agents.ts describeAction). */
  action?: string;
  /** Sub-agent events: what it does or asks, as a session's line says it (sessionActivity), and its kind. */
  line?: string;
  lineKind?: ActivityKind;
}

/**
 * Reads the first occurrence of a top-level string field. The hook stores only the
 * first 8 KB of the payload, so the text is usually not valid JSON. Claude Code puts the
 * common fields (session_id, transcript_path, cwd, hook_event_name, tool_name) first.
 */
export function field(text: string, name: string): string | undefined {
  const re = new RegExp(`"${name}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`);
  const m = re.exec(text);
  if (!m) return undefined;
  try {
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return m[1];
  }
}

export function parseHookPayload(text: string, at: number): HookEvent | undefined {
  const sessionId = field(text, 'session_id');
  const event = field(text, 'hook_event_name');
  if (!sessionId || !event) return undefined;
  return {
    sessionId,
    event,
    at,
    cwd: field(text, 'cwd'),
    transcriptPath: field(text, 'transcript_path'),
    toolName: field(text, 'tool_name'),
    notificationType: field(text, 'notification_type'),
    sessionTitle: field(text, 'session_title'),
    // a sub-agent's events carry it before tool_input (text in the tool's input cannot fake one)
    agentId: field(text.split('"tool_input"')[0], 'agent_id'),
  };
}

/**
 * Does this event mean real work in the session? SessionStart / SessionEnd also fire when
 * VS Code reloads and Claude Code restores its tabs, so they must not count as activity.
 */
export function isActivityEvent(e: HookEvent): boolean {
  return e.event !== 'SessionStart' && e.event !== 'SessionEnd';
}

/** Tools that stop and wait for the user's answer. */
const ASKS_USER = new Set(['AskUserQuestion', 'ExitPlanMode']);

export function statusFromEvent(e: HookEvent): Status {
  switch (e.event) {
    case 'UserPromptSubmit':
    case 'PostToolUse':
    case 'PostToolUseFailure':
    case 'SubagentStart':
      return 'running';
    case 'PreToolUse':
      return e.toolName && ASKS_USER.has(e.toolName) ? 'waiting' : 'running';
    case 'PermissionRequest':
    case 'Elicitation':
    case 'Notification':
      return 'waiting';
    case 'Stop':
      return 'done';
    default:
      // SessionStart, SessionEnd, SubagentStop and PreCompact (older hooks wrote them here) and anything unknown
      return 'idle';
  }
}

export interface StatusContext {
  now: number;
  /** When the user last looked at this session (tab focused / clicked in the tree). */
  seenAt?: number;
  /** Transcript mtime, when its last message is "[Request interrupted by user…". */
  interruptedAt?: number;
  /**
   * When its turn stopped on an API error: the time of its last message, Claude Code's error message
   * (isApiErrorMessage). No Stop follows such a turn.
   */
  apiErrorAt?: number;
  staleAfterMs: number;
}

export function effectiveStatus(e: HookEvent | undefined, ctx: StatusContext): Status {
  if (!e) return 'idle';
  const s = statusFromEvent(e);
  // Esc in Claude does not fire Stop, but it writes an "interrupted" line to the transcript.
  if ((s === 'running' || s === 'waiting') && ctx.interruptedAt !== undefined && ctx.interruptedAt >= e.at - 2000) {
    return 'idle';
  }
  // an API error (a usage limit, an overload) ended the turn: finished — worth a look — until seen
  if (s === 'running' && ctx.apiErrorAt !== undefined && ctx.apiErrorAt >= e.at - 2000) {
    return ctx.seenAt !== undefined && ctx.seenAt >= ctx.apiErrorAt ? 'idle' : 'done';
  }
  if (s === 'running' && ctx.now - e.at > ctx.staleAfterMs) return 'stale';
  if (s === 'done' && ctx.seenAt !== undefined && ctx.seenAt >= e.at) return 'idle';
  return s;
}

/**
 * Does an event in the session's own state file speak for the session itself? Not a sub-agent's
 * event: hooks before 0.6.3 (another window, editor or profile may still run them) wrote those here
 * too, over the session's own. The Notification Claude Code sends a few seconds after a sub-agent
 * asked for permission carries no agent_id: the hook does not write it here. Not a compaction
 * either (hooks up to 0.8 wrote PreCompact): Claude Code also compacts an idle session in the
 * background, and nothing follows — the event before it still tells the session's state.
 */
export function isSessionEvent(ev: HookEvent): boolean {
  return ev.event !== 'SubagentStop' && ev.event !== 'PreCompact' && ev.event !== 'PostCompact' && !ev.agentId;
}

/**
 * The session's status together with its sub-agents: a sub-agent waiting for an answer makes
 * the session wait for you; a working one makes it work (also after the session's own turn
 * ended — a background agent or a workflow still runs). Agents with no signal change nothing.
 */
export function foldAgents(session: Status, agents: readonly { status: 'running' | 'waiting' | 'stale' | 'done' }[]): Status {
  if (session === 'waiting' || agents.some((a) => a.status === 'waiting')) return 'waiting';
  if (agents.some((a) => a.status === 'running')) return 'running';
  return session;
}

/**
 * "Mark as Unread": does the mark still hold — the session shown as finished, not seen yet? Until it
 * is seen after the mark, or it does something after it (`signalAt`, as for wokeSinceHidden: its
 * latest event — not SessionStart / SessionEnd, which a reload fires too — or a sub-agent's, its last
 * message of the conversation, a sub-agent's write). The message counts too: a session resumed in a
 * terminal while no window read its events leaves only its SessionEnd in the state file.
 */
export function unreadMarkHolds(markedAt: number | undefined, seenAt: number | undefined, signalAt: number): markedAt is number {
  return markedAt !== undefined && (seenAt === undefined || seenAt <= markedAt) && signalAt <= markedAt;
}

/**
 * "Hide Session": does a hidden session come back by itself? When it shows new work after it was
 * hidden. `signalAt`: when it last did something — its last message (not a compaction summary or a
 * line Claude Code adds on its own), an event of its own (not SessionStart / SessionEnd) or of a
 * sub-agent, a sub-agent's write. Not its status alone: an old event that shows as working again
 * (a larger sessionTree.staleMinutes, another window's setting) is no new work. (A session that
 * waits for you is never hidden — the store sees to that.)
 */
export function wokeSinceHidden(hiddenAt: number, signalAt: number): boolean {
  return signalAt > hiddenAt;
}
