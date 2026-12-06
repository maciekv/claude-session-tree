import type { Status } from './status';

export interface AttentionCandidate {
  id: string;
  status: Status;
  lastActivity: number;
  event?: { at: number };
  /** Marked as unread ("Mark as Unread") at: it counts as finished from then on. */
  markedUnread?: number;
}

const RANK: Partial<Record<Status, number>> = { waiting: 0, done: 1 };

/**
 * Sessions that need you, in the order "go to next" visits them: everything waiting for you
 * first, then finished-but-unseen — each group first-come, first-served (longest waiting first).
 * A session marked as unread waits from the moment it was marked.
 */
export function attentionOrder(sessions: AttentionCandidate[]): string[] {
  return sessions
    .filter((s) => RANK[s.status] !== undefined)
    .map((s) => ({ id: s.id, rank: RANK[s.status]!, since: s.markedUnread ?? s.event?.at ?? s.lastActivity }))
    .sort((a, b) => a.rank - b.rank || a.since - b.since || a.id.localeCompare(b.id))
    .map((s) => s.id);
}

/**
 * Repeated presses cycle: the one after the session visited last time. A session you dealt
 * with drops out of the list, so the next press starts again at the most urgent one.
 */
export function nextInCycle(order: string[], lastId?: string): string | undefined {
  if (!order.length) return undefined;
  const i = lastId === undefined ? -1 : order.indexOf(lastId);
  return order[(i + 1) % order.length];
}
