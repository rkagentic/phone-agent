import { DatePipe, JsonPipe } from '@angular/common';
import { HttpErrorResponse } from '@angular/common/http';
import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, RouterLink } from '@angular/router';
import {
  catchError,
  distinctUntilChanged,
  filter,
  finalize,
  map,
  type Observable,
  of,
  startWith,
  switchMap,
  takeWhile,
  tap,
} from 'rxjs';
import { CallsApi } from '../../core/calls-api';
import { formatDuration, formatMs } from '../../core/format';
import type { LiveEvent, LiveStatus } from '../../core/live-stream';
import type { Call } from '../../core/models';
import { CallStatusBadge } from '../call-status-badge';
import { LatencyBreakdown } from '../latency/latency-breakdown';

type DetailView =
  { kind: 'loading' } | { kind: 'loaded'; call: Call } | { kind: 'not-found' } | { kind: 'error' };

function isData<T>(event: LiveEvent<T>): event is { type: 'data'; data: T } {
  return event.type === 'data';
}

@Component({
  selector: 'app-call-detail',
  imports: [DatePipe, JsonPipe, RouterLink, CallStatusBadge, LatencyBreakdown],
  templateUrl: './call-detail.html',
  styleUrl: './call-detail.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CallDetailPage {
  private readonly api = inject(CallsApi);
  private readonly route = inject(ActivatedRoute);

  /** Live-update connection state while the call is in progress; null once it has ended. */
  protected readonly live = signal<LiveStatus | null>(null);
  protected readonly view = toSignal(
    this.route.paramMap.pipe(
      map((params) => params.get('id') ?? ''),
      distinctUntilChanged(),
      switchMap((id) => this.load(id)),
    ),
    { initialValue: { kind: 'loading' } },
  );
  protected readonly call = computed(() => {
    const view = this.view();
    return view.kind === 'loaded' ? view.call : null;
  });
  protected readonly formatMs = formatMs;
  protected readonly formatDuration = formatDuration;

  /** Fetch the call; if it is still in progress, follow it over SSE until it ends. */
  private load(id: string): Observable<DetailView> {
    return this.api.getCall(id).pipe(
      switchMap((call) => (call.status === 'in-progress' ? this.follow(id, call) : of(call))),
      map((call): DetailView => ({ kind: 'loaded', call })),
      catchError((err: unknown) =>
        of<DetailView>(
          err instanceof HttpErrorResponse && err.status === 404
            ? { kind: 'not-found' }
            : { kind: 'error' },
        ),
      ),
      startWith<DetailView>({ kind: 'loading' }),
    );
  }

  private follow(id: string, initial: Call): Observable<Call> {
    return this.api.watchCall(id).pipe(
      tap((event) => {
        if (event.type === 'status') this.live.set(event.status);
      }),
      filter(isData),
      map((event) => event.data),
      startWith(initial),
      takeWhile((call) => call.status === 'in-progress', true),
      finalize(() => {
        this.live.set(null);
      }),
    );
  }
}
