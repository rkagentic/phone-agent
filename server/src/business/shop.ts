import type { Weekday } from './clock.js';

/**
 * The business the agent answers for. Northgate Cycle Works is fictional: it exists only to give
 * the agent something concrete to do (opening hours, service bookings, a hand-off).
 */

export const SERVICE_IDS = ['flat_repair', 'tune_up', 'full_service'] as const;
export type ServiceId = (typeof SERVICE_IDS)[number];

export interface Service {
  id: ServiceId;
  label: string;
  minutes: number;
  priceUsd: number;
}

export const SHOP = {
  name: 'Northgate Cycle Works',
  address: '12 Example Lane',
  /** Mechanics working in parallel: at most this many jobs can overlap. */
  mechanics: 2,
  /** Bookings start on this grid. */
  slotMinutes: 30,
  /** Same-day bookings need this much notice. */
  minNoticeMinutes: 60,
  /** How far ahead bookings are accepted. */
  maxDaysAhead: 60,
  hours: {
    monday: { open: '09:00', close: '18:00' },
    tuesday: { open: '09:00', close: '18:00' },
    wednesday: { open: '09:00', close: '18:00' },
    thursday: { open: '09:00', close: '19:00' },
    friday: { open: '09:00', close: '18:00' },
    saturday: { open: '10:00', close: '16:00' },
    sunday: null,
  } satisfies Record<Weekday, { open: string; close: string } | null>,
  services: {
    flat_repair: { id: 'flat_repair', label: 'flat tyre repair', minutes: 30, priceUsd: 20 },
    tune_up: { id: 'tune_up', label: 'standard tune-up', minutes: 60, priceUsd: 75 },
    full_service: { id: 'full_service', label: 'full service', minutes: 120, priceUsd: 180 },
  } satisfies Record<ServiceId, Service>,
} as const;
