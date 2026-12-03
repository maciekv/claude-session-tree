/** Human "time ago": now, 5m, 3h, 27h, 4d, 2w. Used in tooltips. */
export function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return 'now';
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  const d = Math.round(h / 24);
  if (d < 14) return `${d}d`;
  return `${Math.round(d / 7)}w`;
}

/** "just now" or "5m ago": for sentences ("last signal …", "finished …"). */
export function agoText(ms: number, now = Date.now()): string {
  const a = ago(ms, now);
  return a === 'now' ? 'just now' : `${a} ago`;
}

/**
 * At most 2 characters — VS Code's limit for file decoration badges, which stay visible
 * at the right edge however narrow the view gets: 1m…9m, ½h, 1h…9h, 1d…9d, 1w…9w, 2M…9M, 1y….
 */
export function compactAgo(ms: number, now = Date.now()): string {
  const min = Math.max(0, (now - ms) / 60_000);
  if (min < 9.5) return `${Math.max(1, Math.round(min))}m`;
  if (min < 45) return '½h';
  const h = min / 60;
  if (h < 9.5) return `${Math.round(h)}h`;
  const d = h / 24;
  if (d < 9.5) return `${Math.max(1, Math.round(d))}d`;
  const w = d / 7;
  if (w < 9.5) return `${Math.round(w)}w`;
  const mo = d / 30.44;
  if (mo < 9.5) return `${Math.round(mo)}M`;
  return `${Math.min(9, Math.max(1, Math.round(d / 365)))}y`;
}
