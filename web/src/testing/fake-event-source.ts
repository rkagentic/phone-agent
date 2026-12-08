import type { EventSourceFactory, EventSourceLike } from '../app/core/live-stream';

/** A controllable stand-in for the browser's EventSource. */
export class FakeEventSource implements EventSourceLike {
  readyState = 0;
  closed = false;
  private readonly listeners = new Map<string, ((event: Event) => void)[]>();

  constructor(readonly url: string) {}

  addEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  close(): void {
    this.closed = true;
    this.readyState = 2;
  }

  open(): void {
    this.readyState = 1;
    this.dispatch('open', new Event('open'));
  }

  /** Deliver a named SSE event with a JSON payload, as the server writes it. */
  emit(eventName: string, data: unknown): void {
    this.dispatch(eventName, new MessageEvent(eventName, { data: JSON.stringify(data) }));
  }

  /** Connection lost; `permanent` mimics a refused stream the browser will not retry. */
  fail(permanent = false): void {
    this.readyState = permanent ? 2 : 0;
    this.dispatch('error', new Event('error'));
  }

  private dispatch(type: string, event: Event): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

export class FakeEventSources {
  readonly created: FakeEventSource[] = [];
  readonly factory: EventSourceFactory = (url) => {
    const source = new FakeEventSource(url);
    this.created.push(source);
    return source;
  };

  for(url: string): FakeEventSource {
    const source = [...this.created].reverse().find((s) => s.url === url);
    if (!source) throw new Error(`no EventSource opened for ${url}`);
    return source;
  }
}
