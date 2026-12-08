import { DatePipe } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { RouterLink } from '@angular/router';
import { CallsApi } from '../../core/calls-api';
import type { LiveStatus } from '../../core/live-stream';
import type { CallSummary } from '../../core/models';
import { CallStatusBadge } from '../call-status-badge';

/** Newest first. */
function byStartDesc(a: CallSummary, b: CallSummary): number {
  return b.startedAt.localeCompare(a.startedAt);
}

@Component({
  selector: 'app-call-list',
  imports: [DatePipe, RouterLink, CallStatusBadge],
  templateUrl: './call-list.html',
  styleUrl: './call-list.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CallListPage {
  private readonly api = inject(CallsApi);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly calls = signal<CallSummary[]>([]);
  protected readonly loadState = signal<'loading' | 'ready' | 'error'>('loading');
  protected readonly live = signal<LiveStatus>('connecting');
  protected readonly inProgress = computed(
    () => this.calls().filter((c) => c.status === 'in-progress').length,
  );

  /** Ids updated over SSE while a list request is in flight: those updates are newer. */
  private updatedDuringFetch: Set<string> | null = null;

  constructor() {
    this.fetchList();
    this.api
      .watchSummaries()
      .pipe(takeUntilDestroyed())
      .subscribe((event) => {
        if (event.type === 'status') {
          const reconnected = event.status === 'open' && this.live() === 'reconnecting';
          this.live.set(event.status);
          // Updates may have been missed while disconnected.
          if (reconnected) this.fetchList();
          return;
        }
        this.updatedDuringFetch?.add(event.data.id);
        this.upsert(event.data);
      });
  }

  private fetchList(): void {
    const updated = new Set<string>();
    this.updatedDuringFetch = updated;
    this.api
      .listCalls()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (list) => {
          this.calls.update((current) => {
            const merged = new Map(list.map((c) => [c.id, c]));
            for (const c of current) {
              if (updated.has(c.id) || !merged.has(c.id)) merged.set(c.id, c);
            }
            return [...merged.values()].sort(byStartDesc);
          });
          this.loadState.set('ready');
          if (this.updatedDuringFetch === updated) this.updatedDuringFetch = null;
        },
        error: () => {
          this.loadState.set('error');
        },
      });
  }

  private upsert(summary: CallSummary): void {
    this.calls.update((current) =>
      [...current.filter((c) => c.id !== summary.id), summary].sort(byStartDesc),
    );
  }
}
