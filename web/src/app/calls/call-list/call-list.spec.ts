import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { EVENT_SOURCE_FACTORY } from '../../core/live-stream';
import { FakeEventSources } from '../../../testing/fake-event-source';
import { makeSummary } from '../../../testing/fixtures';
import { CallListPage } from './call-list';

describe('CallListPage', () => {
  let fixture: ComponentFixture<CallListPage>;
  let http: HttpTestingController;
  let sources: FakeEventSources;
  let el: HTMLElement;

  beforeEach(async () => {
    sources = new FakeEventSources();
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: EVENT_SOURCE_FACTORY, useValue: sources.factory },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    fixture = TestBed.createComponent(CallListPage);
    el = fixture.nativeElement as HTMLElement;
    await fixture.whenStable();
  });

  afterEach(() => {
    http.verify();
  });

  const rowIds = () =>
    [...el.querySelectorAll<HTMLElement>('tbody tr')].map((tr) => tr.dataset['callId']);
  const row = (id: string) => el.querySelector(`tr[data-call-id="${id}"]`);

  it('lists calls newest first with links to their detail pages', async () => {
    http
      .expectOne('/api/calls')
      .flush([
        makeSummary({ id: 'old', startedAt: '2026-12-08T09:00:00.000Z' }),
        makeSummary({ id: 'new', startedAt: '2026-12-08T10:00:00.000Z', providerMode: 'fake' }),
      ]);
    await fixture.whenStable();

    expect(rowIds()).toEqual(['new', 'old']);
    expect(row('new')?.querySelector('a')?.getAttribute('href')).toBe('/calls/new');
    expect(row('new')?.querySelector('.chip.fake')?.textContent).toBe('fake');
    expect(row('old')?.textContent).toContain('Completed');
  });

  it('applies live updates and adds new calls at the top', async () => {
    http
      .expectOne('/api/calls')
      .flush([makeSummary({ id: 'a', status: 'in-progress', state: 'listening' })]);
    const stream = sources.for('/api/calls/stream');
    stream.open();
    await fixture.whenStable();
    expect(el.querySelector('.live')?.textContent).toContain('Live updates on');
    expect(el.querySelector('.live')?.textContent).toContain('1 in progress');
    expect(row('a')?.textContent).toContain('In progress · listening');

    stream.emit(
      'call-summary',
      makeSummary({ id: 'a', status: 'in-progress', state: 'speaking', interruptionCount: 2 }),
    );
    stream.emit(
      'call-summary',
      makeSummary({ id: 'b', status: 'in-progress', startedAt: '2026-12-08T16:00:00.000Z' }),
    );
    await fixture.whenStable();

    expect(rowIds()).toEqual(['b', 'a']);
    expect(row('a')?.textContent).toContain('In progress · speaking');
    expect(row('a')?.querySelectorAll('td.num')[1]?.textContent).toBe('2');

    stream.emit('call-summary', makeSummary({ id: 'a', status: 'failed', state: 'ended' }));
    await fixture.whenStable();
    expect(row('a')?.textContent).toContain('Failed');
  });

  it('keeps a live update that arrives while the list request is still in flight', async () => {
    const stream = sources.for('/api/calls/stream');
    stream.open();
    stream.emit('call-summary', makeSummary({ id: 'a', turnCount: 5 }));
    http.expectOne('/api/calls').flush([makeSummary({ id: 'a', turnCount: 4 })]);
    await fixture.whenStable();
    expect(row('a')?.querySelectorAll('td.num')[0]?.textContent).toBe('5');
  });

  it('refetches the list after the live stream reconnects', async () => {
    http.expectOne('/api/calls').flush([]);
    const stream = sources.for('/api/calls/stream');
    stream.open();
    stream.fail();
    await fixture.whenStable();
    expect(el.querySelector('.live')?.textContent).toContain('reconnecting');

    stream.open();
    http.expectOne('/api/calls').flush([makeSummary({ id: 'missed' })]);
    await fixture.whenStable();
    expect(rowIds()).toEqual(['missed']);
  });

  it('explains how to place a call when there are none', async () => {
    http.expectOne('/api/calls').flush([]);
    await fixture.whenStable();
    expect(el.textContent).toContain('No calls yet.');
    expect(el.textContent).toContain('PROVIDER_MODE=fake');
  });

  it('closes the live stream when the page is destroyed', () => {
    http.expectOne('/api/calls').flush([]);
    fixture.destroy();
    expect(sources.for('/api/calls/stream').closed).toBe(true);
  });
});
