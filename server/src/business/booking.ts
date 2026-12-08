import { daysBetween, fromMinutes, toMinutes, weekdayOf, type LocalNow } from './clock.js';
import { SHOP, type ServiceId } from './shop.js';

/**
 * Pure booking rules. The repository (db/appointments-repo.ts) applies these against stored
 * appointments and then claims the chosen mechanic's time blocks atomically.
 */

export interface BookedInterval {
  bay: number;
  startMinutes: number;
  endMinutes: number;
}

export type BookingRejection =
  'in_past' | 'too_far' | 'closed' | 'off_grid' | 'outside_hours' | 'too_soon' | 'slot_unavailable';

export type BookingCheck =
  | { ok: true; freeBays: number[]; startMinutes: number; endMinutes: number }
  | { ok: false; reason: BookingRejection };

export function openingHours(date: string): { open: number; close: number } | null {
  const hours = SHOP.hours[weekdayOf(date)];
  return hours ? { open: toMinutes(hours.open), close: toMinutes(hours.close) } : null;
}

/** Half-open intervals [aStart, aEnd) and [bStart, bEnd) overlap. */
export function overlaps(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  return aStart < bEnd && bStart < aEnd;
}

/** Mechanics (0-based) with nothing booked that overlaps [start, end). */
export function freeBays(
  existing: readonly BookedInterval[],
  start: number,
  end: number,
  bays: number = SHOP.mechanics,
): number[] {
  const busy = new Set(
    existing.filter((b) => overlaps(b.startMinutes, b.endMinutes, start, end)).map((b) => b.bay),
  );
  return Array.from({ length: bays }, (_, i) => i).filter((bay) => !busy.has(bay));
}

export function checkBooking(
  request: { date: string; service: ServiceId; startTime: string },
  existing: readonly BookedInterval[],
  now: LocalNow,
): BookingCheck {
  const ahead = daysBetween(now.date, request.date);
  if (ahead < 0) return { ok: false, reason: 'in_past' };
  if (ahead > SHOP.maxDaysAhead) return { ok: false, reason: 'too_far' };

  const hours = openingHours(request.date);
  if (!hours) return { ok: false, reason: 'closed' };

  const start = toMinutes(request.startTime);
  const end = start + SHOP.services[request.service].minutes;
  if (start % SHOP.slotMinutes !== 0) return { ok: false, reason: 'off_grid' };
  if (start < hours.open || end > hours.close) return { ok: false, reason: 'outside_hours' };
  if (ahead === 0 && start < now.minutes + SHOP.minNoticeMinutes) {
    return { ok: false, reason: 'too_soon' };
  }

  const bays = freeBays(existing, start, end);
  if (bays.length === 0) return { ok: false, reason: 'slot_unavailable' };
  return { ok: true, freeBays: bays, startMinutes: start, endMinutes: end };
}

/** Start times (HH:MM) on `date` that could take a booking for `service` right now. */
export function availableStarts(
  date: string,
  service: ServiceId,
  existing: readonly BookedInterval[],
  now: LocalNow,
): string[] {
  const hours = openingHours(date);
  if (!hours) return [];
  const out: string[] = [];
  const duration = SHOP.services[service].minutes;
  for (let s = hours.open; s + duration <= hours.close; s += SHOP.slotMinutes) {
    const startTime = fromMinutes(s);
    if (checkBooking({ date, service, startTime }, existing, now).ok) out.push(startTime);
  }
  return out;
}

/** The 30-minute blocks [start, end) covers, as minute offsets. Used for atomic claims. */
export function blocksFor(startMinutes: number, endMinutes: number): number[] {
  const blocks: number[] = [];
  for (let b = startMinutes; b < endMinutes; b += SHOP.slotMinutes) blocks.push(b);
  return blocks;
}
