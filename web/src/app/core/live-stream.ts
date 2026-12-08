import { InjectionToken } from '@angular/core';
import { Observable } from 'rxjs';

/** The part of the browser's EventSource this app uses; tests substitute a fake. */
export interface EventSourceLike {
  readonly readyState: number;
  addEventListener(type: string, listener: (event: Event) => void): void;
  close(): void;
}

export type EventSourceFactory = (url: string) => EventSourceLike;

export const EVENT_SOURCE_FACTORY = new InjectionToken<EventSourceFactory>('EVENT_SOURCE_FACTORY', {
  providedIn: 'root',
  factory: () => (url: string) => new EventSource(url),
});

/** EventSource.readyState once the browser has given up (it will not reconnect by itself). */
const CLOSED = 2;

/**
 * `connecting` before the first open, `open` while connected, `reconnecting` after a drop (the
 * browser retries on its own), `closed` when the server refused the stream (e.g. 401/404).
 */
export type LiveStatus = 'connecting' | 'open' | 'reconnecting' | 'closed';

export type LiveEvent<T> = { type: 'status'; status: LiveStatus } | { type: 'data'; data: T };

/** Server-Sent Events as an Observable. Unsubscribing closes the connection. */
export function liveStream<T>(
  factory: EventSourceFactory,
  url: string,
  eventName: string,
): Observable<LiveEvent<T>> {
  return new Observable<LiveEvent<T>>((subscriber) => {
    const source = factory(url);
    subscriber.next({ type: 'status', status: 'connecting' });
    source.addEventListener('open', () => {
      subscriber.next({ type: 'status', status: 'open' });
    });
    source.addEventListener('error', () => {
      const status = source.readyState === CLOSED ? 'closed' : 'reconnecting';
      subscriber.next({ type: 'status', status });
    });
    source.addEventListener(eventName, (event) => {
      const { data } = event as MessageEvent<string>;
      subscriber.next({ type: 'data', data: JSON.parse(data) as T });
    });
    return () => {
      source.close();
    };
  });
}
