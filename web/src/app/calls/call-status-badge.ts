import { ChangeDetectionStrategy, Component, input } from '@angular/core';
import type { CallStatus, TurnState } from '../core/models';

/** Call status as a dot plus a text label, so colour never carries the meaning on its own. */
@Component({
  selector: 'app-call-status-badge',
  template: `<span class="badge" [attr.data-status]="status()"
    ><span class="dot" aria-hidden="true"></span>
    @switch (status()) {
      @case ('in-progress') {
        In progress · {{ state() }}
      }
      @case ('failed') {
        Failed
      }
      @default {
        Completed
      }
    }
  </span>`,
  styles: `
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      white-space: nowrap;
    }
    .dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--axis);
    }
    [data-status='in-progress'] .dot {
      background: var(--accent);
    }
    [data-status='failed'] .dot {
      background: var(--status-critical);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CallStatusBadge {
  readonly status = input.required<CallStatus>();
  readonly state = input.required<TurnState>();
}
