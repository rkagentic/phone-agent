import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { LocalNow } from '../../src/business/clock.js';
import { AppointmentsRepository, type BookingInput } from '../../src/db/appointments-repo.js';
import { connectDatabase, type Database } from '../../src/db/mongo.js';

/** Booking against a real MongoDB, including concurrent requests for the same slot. */

const MONGODB_URI = process.env.MONGODB_URI ?? 'mongodb://localhost:27119';
const NOW: LocalNow = { date: '2026-12-08', minutes: 10 * 60, weekday: 'tuesday', timeZone: 'UTC' };
const WED = '2026-12-09';

let db: Database;
let repo: AppointmentsRepository;

const input = (customerName: string, overrides: Partial<BookingInput> = {}): BookingInput => ({
  date: WED,
  service: 'tune_up',
  startTime: '10:00',
  customerName,
  phone: null,
  callSid: null,
  ...overrides,
});

beforeAll(async () => {
  db = await connectDatabase(MONGODB_URI, `phone_agent_appt_${process.pid}_${Date.now()}`);
  repo = new AppointmentsRepository(db.collections);
});

beforeEach(async () => {
  await db.collections.appointments.deleteMany({});
  await db.collections.slotClaims.deleteMany({});
});

afterAll(async () => {
  await db.db.dropDatabase();
  await db.close();
});

describe('AppointmentsRepository', () => {
  it('never books more overlapping jobs than there are mechanics, even concurrently', async () => {
    const results = await Promise.all(
      ['A', 'B', 'C', 'D', 'E', 'F'].map((name) => repo.book(input(name), NOW)),
    );
    const booked = results.filter((r) => r.booked);
    expect(booked).toHaveLength(2);
    const bays = booked.map((r) => r.appointment.bay).sort();
    expect(bays).toEqual([0, 1]);
    for (const r of results.filter((x) => !x.booked)) {
      expect(r).toMatchObject({ booked: false, reason: 'slot_unavailable' });
    }
    // Two mechanics x two 30-minute blocks; losers released their partial claims.
    expect(await db.collections.slotClaims.countDocuments()).toBe(4);
    expect(await db.collections.appointments.countDocuments()).toBe(2);
  });

  it('blocks a longer job that overlaps an existing one on every mechanic', async () => {
    await repo.book(input('A', { startTime: '11:00' }), NOW);
    await repo.book(input('B', { startTime: '11:30', service: 'flat_repair' }), NOW);
    const overlapping = await repo.book(
      input('C', { startTime: '10:00', service: 'full_service' }),
      NOW,
    );
    expect(overlapping).toMatchObject({ booked: false, reason: 'slot_unavailable' });
    // 09:00-11:00 ends exactly when A starts: no overlap.
    const ok = await repo.book(input('D', { startTime: '09:00', service: 'full_service' }), NOW);
    expect(ok).toMatchObject({ booked: true });
  });

  it('offers the closest free alternatives when a slot is taken', async () => {
    await repo.book(input('A'), NOW);
    await repo.book(input('B'), NOW);
    const result = await repo.book(input('C'), NOW);
    expect(result).toMatchObject({ booked: false, reason: 'slot_unavailable' });
    if (!result.booked) expect(result.alternatives).toEqual(['09:00', '11:00', '11:30']);
  });

  it('rejects rule violations without claiming anything', async () => {
    const result = await repo.book(input('A', { date: '2026-12-13' }), NOW); // Sunday
    expect(result).toMatchObject({ booked: false, reason: 'closed', alternatives: [] });
    expect(await db.collections.slotClaims.countDocuments()).toBe(0);
  });
});
