/**
 * The second line under a session (setting sessionTree.showSecondLine): a row of its own, so what
 * the session does, asks or answered last gets the whole width of the view instead of the end of
 * a row that a narrow view cuts. Pure module: no VS Code imports, unit-tested.
 */
import type { ActivityKind } from './agents';
import type { Status } from './status';

/** What the line is made from — a SessionView fits as it is. */
export interface SecondLineInput {
  status: Status;
  /** What the session itself does or asks (core/agents.ts sessionActivity). */
  action?: string;
  actionKind?: ActivityKind;
  /** The status comes from a sub-agent, not from the session itself. */
  viaAgents?: boolean;
  resume?: { lastPrompt?: string; lastReply?: string; gitBranch?: string };
  /** Tasks it started in the background that still run (core/tasks.ts). */
  backgroundTasks?: number;
  /** Its turn stopped on an API error: Claude Code's word for it ('' when it gives none). */
  apiError?: string;
}

export interface SecondLineOptions {
  /** sessionTree.showSessionActivity: tools, file names, what is asked. */
  showActivity: boolean;
  /** sessionTree.showConversationInTooltip: your last prompt and Claude's last reply. */
  showConversation: boolean;
  /** workbench.reduceMotion is "on": nothing spins. */
  reduceMotion: boolean;
}

/** Theme colours the line uses: orange = waiting for you (as the session's icon), dimmed = past conversation. */
export type LineColor = 'charts.orange' | 'disabledForeground';

export interface SecondLine {
  text: string;
  /** A codicon id (ThemeIcon). */
  icon: string;
  color?: LineColor;
}

const WAITING: LineColor = 'charts.orange';
const DIM: LineColor = 'disabledForeground';

/** Icons of what a session does (working) or asks (waiting). */
export const KIND_ICONS: Record<ActivityKind, string> = {
  shell: 'terminal',
  edit: 'edit',
  read: 'file',
  search: 'search',
  web: 'globe',
  agent: 'type-hierarchy-sub',
  mcp: 'plug',
  tool: 'tools',
  permission: 'key',
  question: 'question',
  plan: 'checklist',
  input: 'comment',
};

const ASKS: ReadonlySet<ActivityKind> = new Set(['permission', 'question', 'plan', 'input']);

/** "1 task in the background", "2 tasks in the background". */
export const tasksText = (n: number): string => `${n} task${n === 1 ? '' : 's'} in the background`;

/** Markdown previews are already one line; prompts and branch names may still hold line breaks. */
const oneLine = (s: string | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim();

/** A turn that stopped on an API error, by what Claude Code says the error was (its transcript's `error`). */
export function apiErrorText(error: string | undefined): string {
  switch (error) {
    case 'rate_limit':
      return 'Stopped: usage or rate limit';
    case 'overloaded':
    case 'server_error': // an overload (HTTP 529) comes so too
      return 'Stopped: the API is overloaded or failing';
    case 'authentication_failed':
    case 'oauth_org_not_allowed':
    case 'account_on_hold':
    case 'verification_required':
    case 'billing_error':
    case 'cloud_credential_error':
      return 'Stopped: a problem with the account';
    case 'max_output_tokens':
      return 'Stopped: the reply hit its length limit';
    default:
      return 'Stopped on an API error';
  }
}


/**
 * What the second line of a session says, and its icon:
 * - working / no signal with a known action → the action ("Edit tree.ts", "Run the tests");
 * - working without one yet → "Thinking…" (or, when only a sub-agent works, that);
 * - waiting → what it asks ("Allow? Write .env", "Question: Auth method"), or that a sub-agent asks;
 * - finished, not seen yet → where it stopped: the beginning of Claude's last reply, else your
 *   last prompt (the news of a finished session) — or, when its turn stopped on an API error, that;
 * - no signal without an action → "No signal";
 * - idle (finished and seen) → the tree shows no line at all (SessionTreeProvider.activeLine): a
 *   line on every quiet session buries the ones going on; "Idle" only if asked — unless tasks it
 *   started in the background still run: "1 task in the background" (a number only, whatever the
 *   privacy settings).
 * The privacy settings hold here too: no action without showActivity, no conversation text
 * without showConversation.
 */

export function secondLine(v: SecondLineInput, o: SecondLineOptions): SecondLine {
  const action = o.showActivity ? oneLine(v.action) : '';
  const kind = action ? v.actionKind ?? 'tool' : undefined;
  if (v.status === 'waiting') {
    // a sub-agent asks: the session's own line (if any) is about the work it waits on, not the question
    if (v.viaAgents) return { text: 'A sub-agent is waiting for you', icon: 'type-hierarchy-sub', color: WAITING };
    if (action) return { text: action, icon: kind && ASKS.has(kind) ? KIND_ICONS[kind] : 'bell', color: WAITING };
    return { text: 'Waiting for you', icon: 'bell', color: WAITING };
  }
  if ((v.status === 'running' || v.status === 'stale') && action) return { text: action, icon: KIND_ICONS[kind!] };
  if (v.status === 'running') {
    // its own turn is over (or nothing known about it) while a background agent or a workflow works
    if (v.viaAgents) return { text: 'A sub-agent is working', icon: 'type-hierarchy-sub' };
    return { text: 'Thinking…', icon: o.reduceMotion ? 'ellipsis' : 'loading~spin' };
  }
  if (v.status === 'stale') return { text: 'No signal', icon: 'debug-disconnect', color: DIM };
  if (v.status === 'done' && v.apiError !== undefined) return { text: apiErrorText(v.apiError), icon: 'warning' };
  if (v.status === 'done' && o.showConversation) {
    const reply = oneLine(v.resume?.lastReply);
    if (reply) return { text: reply, icon: 'comment', color: DIM };
    const prompt = oneLine(v.resume?.lastPrompt);
    if (prompt) return { text: `You: ${prompt}`, icon: 'comment', color: DIM };
  }
  if (v.status === 'done') return { text: 'Finished', icon: 'check', color: DIM };
  if (v.backgroundTasks) return { text: tasksText(v.backgroundTasks), icon: 'server-process' };
  return { text: 'Idle', icon: 'blank', color: DIM };
}

/** What a sub-agent's line is made from — an AgentView fits as it is. */
export interface AgentLineInput {
  status: 'running' | 'waiting' | 'stale' | 'done';
  /** What it does or asks now, or did last (core/agents.ts sessionActivity of its latest event). */
  line?: string;
  lineKind?: ActivityKind;
}

/**
 * The second line under a sub-agent (sessionTree.showSubagentSecondLine): what it does or asks,
 * with the icon of a session's line — and once it finished, what it did last, dimmed, when that
 * is known (not a question it had asked), else "Finished". Without showActivity only its state,
 * as for a session.
 */
export function agentLine(a: AgentLineInput, o: Pick<SecondLineOptions, 'showActivity' | 'reduceMotion'>): SecondLine {
  const text = o.showActivity ? oneLine(a.line) : '';
  const icon = KIND_ICONS[a.lineKind ?? 'tool'];
  switch (a.status) {
    case 'waiting':
      if (!text) return { text: 'Waiting for you', icon: 'bell', color: WAITING };
      return { text, icon: a.lineKind && ASKS.has(a.lineKind) ? icon : 'bell', color: WAITING };
    case 'done':
      return text && !(a.lineKind && ASKS.has(a.lineKind)) ? { text, icon, color: DIM } : { text: 'Finished', icon: 'check', color: DIM };
    case 'stale':
      return text ? { text, icon } : { text: 'No signal for a while', icon: 'debug-disconnect' };
    default:
      return text ? { text, icon } : { text: 'Thinking…', icon: o.reduceMotion ? 'ellipsis' : 'loading~spin' };
  }
}

/** Compares two lines (the tree re-renders a line row only when this changes). */
export function lineKey(l: SecondLine): string {
  return `${l.icon}\u0001${l.color ?? ''}\u0001${l.text}`;
}
