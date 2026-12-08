import { randomBytes } from 'node:crypto';
import { MongoServerError } from 'mongodb';
import {
  availableStarts,
  blocksFor,
  checkBooking,
  type BookedInterval,
  type BookingRejection,
} from '../business/booking.js';
import { fromMinutes, toMinutes, type LocalNow } from '../business/clock.js';
import type { ServiceId } from '../business/shop.js';
import type { Collections } from './mongo.js';
import type { AppointmentDoc } from './types.js';

export interface BookingInput {
  date: string;
  service: ServiceId;
  startTime: string;
  customerName: string;
  phone: string | null;
  callSid: string | null;
}

export type BookingResult =
  | { booked: true; appointment: AppointmentDoc }
  | { booked: false; reason: BookingRejection; alternatives: string[] };

const DUPLICATE_KEY = 11000;

export class AppointmentsRepository {
  constructor(private readonly collections: Pick<Collections, 'appointments' | 'slotClaims'>) {}

  async bookedIntervals(date: string): Promise<BookedInterval[]> {
    return this.collections.appointments
      .find({ date }, { projection: { _id: 0, bay: 1, startMinutes: 1, endMinutes: 1 } })
      .toArray();
  }

  async availableStarts(date: string, service: ServiceId, now: LocalNow): Promise<string[]> {
    return availableStarts(date, service, await this.bookedIntervals(date), now);
  }

  /**
   * Book a slot. The rules are checked against current appointments, then the chosen mechanic's
   * 30-minute blocks are claimed by inserting documents with deterministic `_id`s. A concurrent
   * booking that got there first makes the insert fail with a duplicate key, in which case our
   * partial claims are released and the next free mechanic is tried. This needs no transactions
   * (so it works on a standalone MongoDB) and cannot double-book a mechanic.
   */
  async book(input: BookingInput, now: LocalNow): Promise<BookingResult> {
    const existing = await this.bookedIntervals(input.date);
    const check = checkBooking(input, existing, now);
    if (!check.ok) {
      return {
        booked: false,
        reason: check.reason,
        alternatives: await this.alternatives(input, now),
      };
    }

    for (const bay of check.freeBays) {
      const reference = makeReference();
      const claims = blocksFor(check.startMinutes, check.endMinutes).map((block) => ({
        _id: `${input.date}|${bay}|${block}`,
        reference,
      }));
      try {
        await this.collections.slotClaims.insertMany(claims, { ordered: true });
      } catch (err) {
        await this.collections.slotClaims.deleteMany({ reference });
        if (isDuplicateKey(err)) continue;
        throw err;
      }
      const appointment: AppointmentDoc = {
        reference,
        service: input.service,
        date: input.date,
        startTime: input.startTime,
        endTime: fromMinutes(check.endMinutes),
        startMinutes: check.startMinutes,
        endMinutes: check.endMinutes,
        bay,
        customerName: input.customerName,
        phone: input.phone,
        callSid: input.callSid,
        createdAt: new Date(),
      };
      await this.collections.appointments.insertOne({ ...appointment });
      return { booked: true, appointment };
    }
    return {
      booked: false,
      reason: 'slot_unavailable',
      alternatives: await this.alternatives(input, now),
    };
  }

  private async alternatives(input: BookingInput, now: LocalNow): Promise<string[]> {
    const starts = await this.availableStarts(input.date, input.service, now);
    // Offer the three free starts closest to what the caller asked for.
    const wanted = toMinutes(input.startTime);
    return starts
      .map((s) => ({ s, d: Math.abs(toMinutes(s) - wanted) }))
      .sort((a, b) => a.d - b.d)
      .slice(0, 3)
      .map((x) => x.s)
      .sort();
  }
}

function isDuplicateKey(err: unknown): boolean {
  return err instanceof MongoServerError && err.code === DUPLICATE_KEY;
}

/** Short, phone-friendly reference: "NCW-" + 5 characters without look-alikes. */
function makeReference(): string {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(5);
  let code = '';
  for (const b of bytes) code += alphabet.charAt(b % alphabet.length);
  return `NCW-${code}`;
}
