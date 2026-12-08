import { z } from 'zod';
import { openingHours } from '../business/booking.js';
import {
  fromMinutes,
  isValidDate,
  localNow,
  weekdayOf,
  WEEKDAYS,
  type Clock,
} from '../business/clock.js';
import { SERVICE_IDS, SHOP } from '../business/shop.js';
import type { AppointmentsRepository } from '../db/appointments-repo.js';
import type { ToolOutcome, ToolSpec } from '../providers/types.js';

export interface ToolContext {
  callSid: string | null;
  timeZone: string;
  clock: Clock;
  appointments: AppointmentsRepository;
  onHandoff(reason: string): void;
}

const DateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'use YYYY-MM-DD')
  .refine(isValidDate, 'not a real calendar date')
  .describe('Calendar date, YYYY-MM-DD, in the shop time zone');

const ServiceSchema = z
  .enum(SERVICE_IDS)
  .describe('flat_repair (30 min, $20), tune_up (60 min, $75) or full_service (120 min, $180)');

export const toolSchemas = {
  get_opening_hours: z.strictObject({
    date: DateSchema.optional().describe('A specific date. Omit for the weekly schedule.'),
  }),
  find_available_slots: z.strictObject({
    service: ServiceSchema,
    date: DateSchema,
  }),
  book_appointment: z.strictObject({
    service: ServiceSchema,
    date: DateSchema,
    start_time: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'use 24-hour HH:MM')
      .describe('Start time, 24-hour HH:MM, on the 30-minute grid'),
    customer_name: z.string().trim().min(1).max(80).describe("The caller's name"),
    phone: z.string().trim().max(30).optional().describe('Callback number, if the caller gave one'),
  }),
  transfer_to_human: z.strictObject({
    reason: z.string().trim().min(1).max(300).describe('Why the caller needs a person'),
  }),
} as const;

export type ToolName = keyof typeof toolSchemas;

const descriptions: Record<ToolName, string> = {
  get_opening_hours:
    'Get the shop opening hours, either for one date or for the whole week. Use this for any question about when the shop is open.',
  find_available_slots:
    'List start times that can still be booked for a service on a date. Call this before offering times to the caller.',
  book_appointment:
    'Book a service. Only call after the caller has confirmed the service, date, time and their name. If the slot is taken the result lists alternative times.',
  transfer_to_human:
    'Ask a staff member to take over. Use when the caller asks for a person, is upset, or needs something the other tools cannot do.',
};

/** Tool definitions for the model, in a fixed order (stable prompt-cache prefix). */
export function toolSpecs(): ToolSpec[] {
  return (Object.keys(toolSchemas) as ToolName[]).map((name) => {
    const { $schema: _ignored, ...schema } = z.toJSONSchema(toolSchemas[name]);
    return { name, description: descriptions[name], inputSchema: schema };
  });
}

type Handlers = {
  [K in ToolName]: (input: z.output<(typeof toolSchemas)[K]>, ctx: ToolContext) => Promise<unknown>;
};

const handlers: Handlers = {
  get_opening_hours: (input, ctx) => {
    const today = localNow(ctx.clock(), ctx.timeZone);
    if (input.date) return Promise.resolve(hoursFor(input.date));
    return Promise.resolve({
      today: hoursFor(today.date),
      week: WEEKDAYS.map((weekday) => {
        const h = SHOP.hours[weekday];
        return h ? { weekday, opens: h.open, closes: h.close } : { weekday, closed: true };
      }),
    });
  },

  find_available_slots: async (input, ctx) => {
    const now = localNow(ctx.clock(), ctx.timeZone);
    const hours = openingHours(input.date);
    if (!hours) return { date: input.date, weekday: weekdayOf(input.date), open: false, slots: [] };
    const slots = await ctx.appointments.availableStarts(input.date, input.service, now);
    return {
      date: input.date,
      weekday: weekdayOf(input.date),
      service: SHOP.services[input.service].label,
      durationMinutes: SHOP.services[input.service].minutes,
      slots: slots.slice(0, 6),
      moreAvailable: Math.max(0, slots.length - 6),
    };
  },

  book_appointment: async (input, ctx) => {
    const now = localNow(ctx.clock(), ctx.timeZone);
    const result = await ctx.appointments.book(
      {
        date: input.date,
        service: input.service,
        startTime: input.start_time,
        customerName: input.customer_name,
        phone: input.phone ?? null,
        callSid: ctx.callSid,
      },
      now,
    );
    if (!result.booked) return result;
    const a = result.appointment;
    return {
      booked: true,
      reference: a.reference,
      date: a.date,
      weekday: weekdayOf(a.date),
      start_time: a.startTime,
      end_time: a.endTime,
      service: SHOP.services[input.service].label,
      priceUsd: SHOP.services[input.service].priceUsd,
    };
  },

  transfer_to_human: (input, ctx) => {
    ctx.onHandoff(input.reason);
    return Promise.resolve({
      status: 'callback_requested',
      note: 'No live transfer line is connected. Tell the caller a team member will call them back today.',
    });
  },
};

function hoursFor(date: string) {
  const h = openingHours(date);
  return h
    ? {
        date,
        weekday: weekdayOf(date),
        open: true,
        opens: fromMinutes(h.open),
        closes: fromMinutes(h.close),
      }
    : { date, weekday: weekdayOf(date), open: false };
}

function isToolName(name: string): name is ToolName {
  return Object.hasOwn(toolSchemas, name);
}

/**
 * Validate the model's tool input and run the tool. Invalid input never reaches a handler: with
 * eager input streaming the API does not validate tool input, so this is the only check.
 */
export async function executeTool(
  name: string,
  rawInput: unknown,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  if (!isToolName(name)) {
    return { isError: true, output: { error: 'unknown_tool', name } };
  }
  const parsed = toolSchemas[name].safeParse(rawInput);
  if (!parsed.success) {
    return {
      isError: true,
      output: {
        error: 'invalid_arguments',
        issues: parsed.error.issues.map((i) => `${i.path.join('.') || '(input)'}: ${i.message}`),
      },
    };
  }
  try {
    const run = handlers[name] as (input: unknown, ctx: ToolContext) => Promise<unknown>;
    return { isError: false, output: await run(parsed.data, ctx) };
  } catch (err) {
    return {
      isError: true,
      output: { error: 'tool_failed', message: err instanceof Error ? err.message : String(err) },
    };
  }
}
