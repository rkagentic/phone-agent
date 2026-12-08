const integer = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

/** `1,234 ms`, or an em dash when the value was not measured. */
export function formatMs(ms: number | null | undefined): string {
  return ms === null || ms === undefined ? '—' : `${integer.format(ms)} ms`;
}

/** `42s`, `3m 05s`. */
export function formatDuration(startIso: string, endIso: string | null, now = Date.now()): string {
  const end = endIso ? Date.parse(endIso) : now;
  const total = Math.max(0, Math.round((end - Date.parse(startIso)) / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes > 0 ? `${minutes}m ${String(seconds).padStart(2, '0')}s` : `${seconds}s`;
}
