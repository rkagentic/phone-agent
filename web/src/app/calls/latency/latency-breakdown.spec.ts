import { TestBed, type ComponentFixture } from '@angular/core/testing';
import type { TurnRecord } from '../../core/models';
import { turn } from '../../../testing/fixtures';
import { LatencyBreakdown } from './latency-breakdown';

describe('LatencyBreakdown', () => {
  let fixture: ComponentFixture<LatencyBreakdown>;
  let el: HTMLElement;

  async function render(turns: TurnRecord[]): Promise<void> {
    fixture = TestBed.createComponent(LatencyBreakdown);
    fixture.componentRef.setInput('turns', turns);
    await fixture.whenStable();
    el = fixture.nativeElement as HTMLElement;
  }

  const texts = (selector: string) =>
    [...el.querySelectorAll(selector)].map((n) => n.textContent.trim());

  it('draws one stacked bar per turn on a shared axis, with time to first audio at the tip', async () => {
    await render([turn(0, [null, 40, 45]), turn(1, [300, 520, 530]), turn(2, [250, 600, 610])]);

    expect(texts('.row-label .name')).toEqual(['Greeting', 'Turn 1', 'Turn 2']);
    expect(texts('.total')).toEqual(['45 ms', '530 ms', '610 ms']);
    expect(texts('.tick')).toEqual(['0', '200', '400', '600', '800']);

    const turn1 = el.querySelectorAll<HTMLElement>('.row-plot')[1];
    const segments = [...(turn1?.querySelectorAll<HTMLElement>('.seg') ?? [])];
    expect(segments.map((s) => s.dataset['stage'])).toEqual(['llm', 'tts', 'send']);
    // Positions are percentages of the 800 ms axis.
    expect(segments[1]?.style.left).toBe('37.5%');
    expect(segments[1]?.style.getPropertyValue('--w')).toBe('27.5%');
    expect(segments.at(-1)?.classList).toContain('last');

    // The greeting has no LLM stage.
    const greeting = el.querySelectorAll('.row-plot')[0];
    expect(greeting?.querySelector('[data-stage="llm"]')).toBeNull();
  });

  it('summarises the median over completed caller turns only', async () => {
    await render([
      turn(0, [null, 40, 45]),
      turn(1, [300, 520, 530]),
      turn(2, [250, 600, 610]),
      turn(3, [100, 200, 210], { outcome: 'interrupted' }),
    ]);
    expect(el.querySelector('.summary')?.textContent).toMatch(
      /Median time to first audio:\s*570 ms\s*over 2 completed caller\s*turns/,
    );
  });

  it('shows the exact numbers in a table, including turns that sent no audio', async () => {
    await render([
      turn(1, [300, 520, 530]),
      turn(2, [null, null, null], { outcome: 'interrupted' }),
    ]);
    const rows = [...el.querySelectorAll('table.data tbody tr')].map((tr) =>
      [...tr.children].map((c) => c.textContent.trim()),
    );
    expect(rows).toEqual([
      ['Turn 1', 'completed', '300 ms', '520 ms', '530 ms'],
      ['Turn 2', 'interrupted', '—', '—', '—'],
    ]);
    expect(el.querySelectorAll('.row-plot')[1]?.textContent).toContain('no audio sent');
  });

  it('shows a tooltip with the stage duration on hover and on keyboard focus', async () => {
    await render([turn(1, [300, 520, 530])]);
    const tts = el.querySelector<HTMLElement>('.seg[data-stage="tts"]');
    expect(tts?.getAttribute('aria-label')).toBe(
      'Turn 1, First sentence + TTS: 220 ms (300 ms to 520 ms)',
    );

    tts?.dispatchEvent(new MouseEvent('mouseenter'));
    await fixture.whenStable();
    expect(el.querySelector('.tooltip strong')?.textContent).toBe('220 ms');
    expect(el.querySelector('.tooltip')?.textContent).toContain('First sentence + TTS');

    tts?.dispatchEvent(new MouseEvent('mouseleave'));
    await fixture.whenStable();
    expect(el.querySelector('.tooltip')).toBeNull();

    el.querySelector<HTMLElement>('.seg[data-stage="llm"]')?.dispatchEvent(new FocusEvent('focus'));
    await fixture.whenStable();
    expect(el.querySelector('.tooltip strong')?.textContent).toBe('300 ms');
  });
});
