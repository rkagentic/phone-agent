import { ChangeDetectionStrategy, Component, computed, input, signal } from '@angular/core';
import { formatMs } from '../../core/format';
import type { TurnRecord } from '../../core/models';
import { latencyRows, median, niceTicks, STAGES, type Segment, type Stage } from './latency';

interface ActiveSegment {
  row: number;
  stage: Stage;
}

/**
 * Per-turn latency as horizontal stacked bars on one shared millisecond axis, one bar per turn,
 * one segment per pipeline stage, with the time to first audio at the bar's tip. The same numbers
 * are always shown in the table underneath, so hover is never the only way to read a value.
 */
@Component({
  selector: 'app-latency-breakdown',
  templateUrl: './latency-breakdown.html',
  styleUrl: './latency-breakdown.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class LatencyBreakdown {
  readonly turns = input.required<readonly TurnRecord[]>();

  protected readonly stages = STAGES;
  protected readonly formatMs = formatMs;
  protected readonly rows = computed(() => latencyRows(this.turns()));
  protected readonly ticks = computed(() =>
    niceTicks(Math.max(0, ...this.rows().map((r) => r.totalMs ?? 0))),
  );
  protected readonly axisMax = computed(() => this.ticks().at(-1) ?? 1);
  protected readonly medianFirstAudio = computed(() =>
    median(
      this.rows()
        .filter((r) => r.label !== 'Greeting' && r.outcome === 'completed' && r.totalMs !== null)
        .map((r) => r.totalMs ?? 0),
    ),
  );
  protected readonly measuredCallerTurns = computed(
    () =>
      this.rows().filter(
        (r) => r.label !== 'Greeting' && r.outcome === 'completed' && r.totalMs !== null,
      ).length,
  );
  protected readonly active = signal<ActiveSegment | null>(null);

  /** Position on the axis as a percentage, rounded to keep the inline styles short. */
  protected pct(ms: number): number {
    return Math.round((ms / this.axisMax()) * 100_000) / 1000;
  }

  protected stageLabel(stage: Stage): string {
    return STAGES.find((s) => s.stage === stage)?.label ?? stage;
  }

  protected segmentAria(rowLabel: string, segment: Segment): string {
    return `${rowLabel}, ${this.stageLabel(segment.stage)}: ${formatMs(segment.endMs - segment.startMs)} (${formatMs(segment.startMs)} to ${formatMs(segment.endMs)})`;
  }

  protected isActive(row: number, stage: Stage): boolean {
    const a = this.active();
    return a !== null && a.row === row && a.stage === stage;
  }

  protected show(row: number, stage: Stage): void {
    this.active.set({ row, stage });
  }

  protected hide(): void {
    this.active.set(null);
  }
}
