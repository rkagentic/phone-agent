import { describe, expect, it } from 'vitest';
import {
  availableStarts,
  blocksFor,
  checkBooking,
  freeBays,
  overlaps,
  type BookedInterval,
} from '../../src/business/booking.js';
import { isValidDate, localNow, weekdayOf, type LocalNow } from '../../src/business/clock.js';

// Tuesday 8 December 2026, 15:00 local.
const NOW: LocalNow = { date: '2026-12-08', minutes: 15 * 60, weekday: 'tuesday', timeZone: 'UTC' };
const WED = '2026-12-09';
const SAT = '2026-12-12';
const SUN = '2026-12-13';

const at = (bay: number, start: string, end: string): BookedInterval => {
  const m = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
  return { bay, startMinutes: m(start), endMinutes: m(end) };
};

describe('overlap and free mechanics', () => {
  it('treats intervals as half-open: back-to-back jobs do not overlap', () => {
    expect(overlaps(600, 660, 660, 720)).toBe(false);
    expect(overlaps(600, 661, 660, 720)).toBe(true);
    expect(overlaps(600, 720, 630, 650)).toBe(true);
    expect(overlaps(630, 650, 600, 720)).toBe(true);
  });

  it('lists mechanics with nothing overlapping', () => {
    const existing = [at(0, '09:00', '11:00')];
    expect(freeBays(existing, 600, 660)).toEqual([1]);
    expect(freeBays(existing, 660, 720)).toEqual([0, 1]);
    expect(freeBays([...existing, at(1, '10:30', '11:30')], 600, 660)).toEqual([]);
  });
});

describe('checkBooking', () => {
  const req = (
    service: 'flat_repair' | 'tune_up' | 'full_service',
    date: string,
    startTime: string,
  ) => ({
    service,
    date,
    startTime,
  });

  it('accepts a free slot and reports the free mechanics', () => {
    const r = checkBooking(req('tune_up', WED, '10:00'), [], NOW);
    expect(r).toEqual({ ok: true, freeBays: [0, 1], startMinutes: 600, endMinutes: 660 });
  });

  it('rejects when every mechanic is busy for any part of the job (conflict)', () => {
    const existing = [at(0, '09:00', '11:00'), at(1, '10:00', '11:00')];
    expect(checkBooking(req('tune_up', WED, '10:30'), existing, NOW)).toEqual({
      ok: false,
      reason: 'slot_unavailable',
    });
    // Starts exactly when both jobs end: fine.
    expect(checkBooking(req('tune_up', WED, '11:00'), existing, NOW).ok).toBe(true);
    // One mechanic free: fine, and only that one is offered.
    const one = checkBooking(req('flat_repair', WED, '09:30'), [at(0, '09:00', '11:00')], NOW);
    expect(one).toMatchObject({ ok: true, freeBays: [1] });
  });

  it('rejects closed days, off-grid starts and jobs that run past closing', () => {
    expect(checkBooking(req('tune_up', SUN, '10:00'), [], NOW)).toEqual({
      ok: false,
      reason: 'closed',
    });
    expect(checkBooking(req('tune_up', WED, '10:15'), [], NOW)).toEqual({
      ok: false,
      reason: 'off_grid',
    });
    expect(checkBooking(req('tune_up', WED, '08:30'), [], NOW)).toEqual({
      ok: false,
      reason: 'outside_hours',
    });
    // Saturday closes at 16:00; a two-hour job at 15:00 would overrun.
    expect(checkBooking(req('full_service', SAT, '15:00'), [], NOW)).toEqual({
      ok: false,
      reason: 'outside_hours',
    });
    expect(checkBooking(req('full_service', SAT, '14:00'), [], NOW).ok).toBe(true);
  });

  it('applies the notice period today, and rejects past or far-future dates', () => {
    expect(checkBooking(req('flat_repair', NOW.date, '15:30'), [], NOW)).toEqual({
      ok: false,
      reason: 'too_soon',
    });
    expect(checkBooking(req('flat_repair', NOW.date, '16:00'), [], NOW).ok).toBe(true);
    expect(checkBooking(req('flat_repair', '2026-12-07', '10:00'), [], NOW)).toEqual({
      ok: false,
      reason: 'in_past',
    });
    expect(checkBooking(req('flat_repair', '2027-03-01', '10:00'), [], NOW)).toEqual({
      ok: false,
      reason: 'too_far',
    });
  });
});

describe('availableStarts', () => {
  it('lists half-hour starts that fit before closing', () => {
    const starts = availableStarts(SAT, 'full_service', [], NOW);
    expect(starts[0]).toBe('10:00');
    expect(starts.at(-1)).toBe('14:00');
    expect(starts).toHaveLength(9);
  });

  it('skips starts where both mechanics are busy', () => {
    const existing = [at(0, '09:00', '10:00'), at(1, '09:00', '10:30')];
    const starts = availableStarts(WED, 'tune_up', existing, NOW);
    expect(starts).not.toContain('09:00');
    expect(starts).not.toContain('09:30'); // 09:30-10:30 overlaps both jobs
    expect(starts).toContain('10:00'); // mechanic 0 is free from 10:00
  });

  it('respects the same-day notice period and closed days', () => {
    const today = availableStarts(NOW.date, 'flat_repair', [], NOW);
    expect(today[0]).toBe('16:00');
    expect(availableStarts(SUN, 'tune_up', [], NOW)).toEqual([]);
  });

  it('splits a job into the 30-minute blocks it occupies', () => {
    expect(blocksFor(600, 720)).toEqual([600, 630, 660, 690]);
  });
});

describe('clock helpers', () => {
  it('validates calendar dates', () => {
    expect(isValidDate('2028-02-29')).toBe(true);
    expect(isValidDate('2026-02-29')).toBe(false);
    expect(isValidDate('2026-13-01')).toBe(false);
    expect(isValidDate('26-1-1')).toBe(false);
  });

  it('computes local date and time in the business time zone', () => {
    const now = new Date('2026-12-09T03:30:00Z');
    expect(localNow(now, 'America/New_York')).toEqual({
      date: '2026-12-08',
      minutes: 22 * 60 + 30,
      weekday: 'tuesday',
      timeZone: 'America/New_York',
    });
    expect(weekdayOf('2026-12-13')).toBe('sunday');
  });
});
