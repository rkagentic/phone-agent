import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';
import { EVENT_SOURCE_FACTORY } from '../../core/live-stream';
import { FakeEventSources } from '../../../testing/fake-event-source';
import { makeCall, turn } from '../../../testing/fixtures';
import { CallDetailPage } from './call-detail';

describe('CallDetailPage', () => {
  let http: HttpTestingController;
  let sources: FakeEventSources;
  let harness: RouterTestingHarness;

  beforeEach(async () => {
    sources = new FakeEventSources();
    TestBed.configureTestingModule({
      providers: [
        provideRouter([{ path: 'calls/:id', component: CallDetailPage }]),
        provideHttpClient(),
        provideHttpClientTesting(),
        { provide: EVENT_SOURCE_FACTORY, useValue: sources.factory },
      ],
    });
    http = TestBed.inject(HttpTestingController);
    harness = await RouterTestingHarness.create();
  });

  afterEach(() => {
    http.verify();
  });

  async function open(id: string): Promise<HTMLElement> {
    await harness.navigateByUrl(`/calls/${id}`, CallDetailPage);
    const el = harness.routeNativeElement;
    if (!el) throw new Error('the route rendered nothing');
    return el;
  }

  async function settle(): Promise<void> {
    await harness.fixture.whenStable();
  }

  it('shows the transcript, tool calls, barge-ins and latency for a finished call', async () => {
    const el = await open('c1');
    http.expectOne('/api/calls/c1').flush(makeCall());
    await settle();

    expect(el.querySelector('h1')?.textContent).toContain('Call from +15550100');
    expect(el.querySelector('.banner.fake')?.textContent).toContain('Fake providers');

    const transcript = [...el.querySelectorAll('.transcript li')];
    expect(transcript).toHaveLength(3);
    expect(transcript[1]?.textContent).toContain('Any slots?');
    const cutOff = transcript[2];
    expect(cutOff?.querySelector('.tag')?.textContent).toBe('interrupted');
    expect(cutOff?.querySelector('.text')?.textContent.trim()).toBe('Let me check what we have.');
    expect(cutOff?.querySelector('details')?.textContent).toContain('We have 10 am free.');

    const tool = el.querySelector('.tools li');
    expect(tool?.textContent).toContain('find_available_slots');
    expect(tool?.textContent).toContain('"service": "tune_up"');
    expect(tool?.textContent).toContain('"10:30"');

    const barge = el.querySelector('section[aria-labelledby="interruptions-heading"] tbody tr');
    expect(barge?.textContent).toContain('speaking');

    expect(el.querySelectorAll('app-latency-breakdown .row-plot')).toHaveLength(2);
    // A finished call is not followed live.
    expect(sources.created).toHaveLength(0);
  });

  it('follows an in-progress call over SSE until it ends', async () => {
    const el = await open('live1');
    const initial = makeCall({
      id: 'live1',
      status: 'in-progress',
      state: 'listening',
      endedAt: null,
      transcript: [],
      toolCalls: [],
      interruptions: [],
      turns: [turn(0, [null, 40, 45])],
    });
    http.expectOne('/api/calls/live1').flush(initial);
    await settle();
    expect(el.querySelector('.transcript')).toBeNull();

    const stream = sources.for('/api/calls/live1/stream');
    stream.open();
    stream.emit('call', {
      ...initial,
      state: 'speaking',
      transcript: [{ turn: 1, role: 'caller', text: 'Are you open?', at: initial.startedAt }],
      turns: [...initial.turns, turn(1, [310, 500, 505])],
    });
    await settle();
    expect(el.querySelector('.live')?.textContent).toBe('live');
    expect(el.querySelector('.transcript')?.textContent).toContain('Are you open?');
    expect(el.querySelectorAll('app-latency-breakdown .row-plot')).toHaveLength(2);

    stream.emit('call', { ...initial, status: 'completed', state: 'ended', endReason: 'stop' });
    await settle();
    expect(stream.closed).toBe(true);
    expect(el.querySelector('.live')).toBeNull();
    expect(el.textContent).toContain('Completed');
  });

  it('reports an unknown call', async () => {
    const el = await open('nope');
    http
      .expectOne('/api/calls/nope')
      .flush({ error: 'not_found' }, { status: 404, statusText: 'Not Found' });
    await settle();
    expect(el.textContent).toContain('No call with this id.');
  });

  it('shows the hand-off request', async () => {
    const el = await open('h1');
    http
      .expectOne('/api/calls/h1')
      .flush(
        makeCall({ id: 'h1', handoff: { reason: 'wants a person', at: '2026-12-08T15:00:30Z' } }),
      );
    await settle();
    expect(el.textContent).toContain('Hand-off to a person requested: “wants a person”');
  });
});
