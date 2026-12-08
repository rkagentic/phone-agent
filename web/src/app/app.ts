import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { RouterLink, RouterOutlet } from '@angular/router';
import { catchError, map, of } from 'rxjs';
import { CallsApi } from './core/calls-api';
import type { Health } from './core/models';

type HealthView = { kind: 'loading' } | { kind: 'ok'; health: Health } | { kind: 'down' };

@Component({
  selector: 'app-root',
  imports: [RouterLink, RouterOutlet],
  templateUrl: './app.html',
  styleUrl: './app.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class App {
  protected readonly health = toSignal(
    inject(CallsApi)
      .health()
      .pipe(
        map((health): HealthView => ({ kind: 'ok', health })),
        catchError(() => of<HealthView>({ kind: 'down' })),
      ),
    { initialValue: { kind: 'loading' } },
  );
}
