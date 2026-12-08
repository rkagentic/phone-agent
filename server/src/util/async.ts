import type { RawData } from 'ws';

/**
 * Reads `signal.aborted` through a call so TypeScript does not narrow it across `await`s: the
 * flag flips asynchronously (barge-in), which control-flow analysis cannot see.
 */
export function isAborted(signal: AbortSignal): boolean {
  return signal.aborted;
}

/** A `ws` text message as a string, whatever buffer shape it arrived in. */
export function rawDataToString(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}
