import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import type { Observable } from 'rxjs';
import { EVENT_SOURCE_FACTORY, liveStream, type LiveEvent } from './live-stream';
import type { Call, CallSummary, Health } from './models';

/** The server's dashboard API (`server/src/http/app.ts`), same origin via the dev proxy or nginx. */
@Injectable({ providedIn: 'root' })
export class CallsApi {
  private readonly http = inject(HttpClient);
  private readonly eventSource = inject(EVENT_SOURCE_FACTORY);

  health(): Observable<Health> {
    return this.http.get<Health>('/api/health');
  }

  listCalls(): Observable<CallSummary[]> {
    return this.http.get<CallSummary[]>('/api/calls');
  }

  getCall(id: string): Observable<Call> {
    return this.http.get<Call>(`/api/calls/${encodeURIComponent(id)}`);
  }

  /** Summary of every call that changes, while it is in progress and when it ends. */
  watchSummaries(): Observable<LiveEvent<CallSummary>> {
    return liveStream<CallSummary>(this.eventSource, '/api/calls/stream', 'call-summary');
  }

  /** The full call: a snapshot first, then every change. */
  watchCall(id: string): Observable<LiveEvent<Call>> {
    return liveStream<Call>(
      this.eventSource,
      `/api/calls/${encodeURIComponent(id)}/stream`,
      'call',
    );
  }
}
