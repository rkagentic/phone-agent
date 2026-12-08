import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { App } from './app';

describe('App', () => {
  let http: HttpTestingController;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [provideRouter([]), provideHttpClient(), provideHttpClientTesting()],
    });
    http = TestBed.inject(HttpTestingController);
  });

  afterEach(() => {
    http.verify();
  });

  it('warns on every page when the server runs fake providers', async () => {
    const fixture = TestBed.createComponent(App);
    http.expectOne('/api/health').flush({
      status: 'ok',
      providerMode: 'fake',
      providers: { stt: 'fake-stt', llm: 'fake-llm', tts: 'fake-tts' },
      activeCalls: 0,
    });
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    expect(el.querySelector('.banner.fake')?.textContent).toContain('Fake providers');
    expect(el.querySelector('.server')?.textContent).toBe('server up');
  });

  it('shows no fake-provider warning for live providers', async () => {
    const fixture = TestBed.createComponent(App);
    http.expectOne('/api/health').flush({
      status: 'ok',
      providerMode: 'live',
      providers: { stt: 'deepgram', llm: 'anthropic', tts: 'deepgram' },
      activeCalls: 1,
    });
    await fixture.whenStable();
    expect((fixture.nativeElement as HTMLElement).querySelector('.banner.fake')).toBeNull();
  });

  it('says when the server cannot be reached', async () => {
    const fixture = TestBed.createComponent(App);
    http.expectOne('/api/health').error(new ProgressEvent('error'));
    await fixture.whenStable();
    expect((fixture.nativeElement as HTMLElement).querySelector('.server')?.textContent).toBe(
      'server unreachable',
    );
  });
});
