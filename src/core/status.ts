/**
 * Live status of a session, derived from the latest Claude Code hook event.
 * Pure module: no VS Code imports, unit-tested.
 */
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
    agentId: field(text, 'agent_id'),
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
    case 'PreCompact':
    case 'PostCompact':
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
      // SessionStart, SessionEnd and anything unknown
      return 'idle';
  }
}

export interface StatusContext {
  now: number;
  /** When the user last looked at this session (tab focused / clicked in the tree). */
  seenAt?: number;
  /** Transcript mtime, when its last message is "[Request interrupted by user…". */
  interruptedAt?: number;
  staleAfterMs: number;
}

export function effectiveStatus(e: HookEvent | undefined, ctx: StatusContext): Status {
  if (!e) return 'idle';
  const s = statusFromEvent(e);
  // Esc in Claude does not fire Stop, but it writes an "interrupted" line to the transcript.
  if ((s === 'running' || s === 'waiting') && ctx.interruptedAt !== undefined && ctx.interruptedAt >= e.at - 2000) {
    return 'idle';
  }
  if (s === 'running' && ctx.now - e.at > ctx.staleAfterMs) return 'stale';
  if (s === 'done' && ctx.seenAt !== undefined && ctx.seenAt >= e.at) return 'idle';
  return s;
}
