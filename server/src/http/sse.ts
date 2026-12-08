import type { Request, Response } from 'express';

/**
 * Minimal Server-Sent Events writer. Bursts of updates for the same key are coalesced so a
 * subscriber receives at most one event per key every `intervalMs`, always the latest value.
 */
export class SseChannel<T> {
  private readonly latest = new Map<string, T>();
  private timer: NodeJS.Timeout | null = null;
  private readonly heartbeat: NodeJS.Timeout;
  private closed = false;

  constructor(
    req: Request,
    private readonly res: Response,
    private readonly eventName: string,
    private readonly intervalMs = 100,
    onClose?: () => void,
  ) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // Tell reverse proxies (nginx) not to buffer the stream.
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    this.heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 15_000);
    req.on('close', () => {
      this.closed = true;
      clearInterval(this.heartbeat);
      if (this.timer) clearTimeout(this.timer);
      onClose?.();
    });
  }

  /** Send immediately (used for the initial snapshot). */
  sendNow(value: T): void {
    this.write(value);
  }

  push(key: string, value: T): void {
    if (this.closed) return;
    this.latest.set(key, value);
    this.timer ??= setTimeout(() => {
      this.timer = null;
      for (const v of this.latest.values()) this.write(v);
      this.latest.clear();
    }, this.intervalMs);
  }

  private write(value: T): void {
    if (this.closed) return;
    this.res.write(`event: ${this.eventName}\ndata: ${JSON.stringify(value)}\n\n`);
  }
}
