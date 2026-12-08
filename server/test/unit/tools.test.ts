import { describe, expect, it, vi } from 'vitest';
import type { AppointmentsRepository } from '../../src/db/appointments-repo.js';
import { executeTool, toolSpecs, type ToolContext } from '../../src/tools/registry.js';

function context(overrides: Partial<ToolContext> = {}) {
  const book = vi.fn<AppointmentsRepository['book']>(() =>
    Promise.reject(new Error('book() must not be called')),
  );
  const availableStarts = vi.fn<AppointmentsRepository['availableStarts']>(() =>
    Promise.resolve(['09:00', '09:30']),
  );
  const onHandoff = vi.fn<ToolContext['onHandoff']>();
  const ctx: ToolContext = {
    callSid: 'CA-test',
    timeZone: 'UTC',
    clock: () => new Date('2026-12-08T15:00:00Z'),
    appointments: { book, availableStarts } as unknown as AppointmentsRepository,
    onHandoff,
    ...overrides,
  };
  return { ctx, book, onHandoff };
}

const VALID_BOOKING = {
  service: 'tune_up',
  date: '2026-12-09',
  start_time: '10:00',
  customer_name: 'Sam Lee',
};

describe('tool argument validation', () => {
  it.each([
    ['missing name', { ...VALID_BOOKING, customer_name: undefined }, 'customer_name'],
    ['blank name', { ...VALID_BOOKING, customer_name: '   ' }, 'customer_name'],
    ['impossible date', { ...VALID_BOOKING, date: '2026-02-30' }, 'date'],
    ['wrong date format', { ...VALID_BOOKING, date: '9 Dec 2026' }, 'date'],
    ['12-hour time', { ...VALID_BOOKING, start_time: '10am' }, 'start_time'],
    ['out of range time', { ...VALID_BOOKING, start_time: '24:00' }, 'start_time'],
    ['unknown service', { ...VALID_BOOKING, service: 'paint_job' }, 'service'],
    ['extra property', { ...VALID_BOOKING, discount: 50 }, '(input)'],
    ['not an object', 'book me in', '(input)'],
  ])('rejects %s without running the tool', async (_label, input, path) => {
    const { ctx, book } = context();
    const outcome = await executeTool('book_appointment', input, ctx);
    expect(outcome.isError).toBe(true);
    const output = outcome.output as { error: string; issues: string[] };
    expect(output.error).toBe('invalid_arguments');
    expect(output.issues.some((i) => i.startsWith(path))).toBe(true);
    expect(book).not.toHaveBeenCalled();
  });

  it('rejects unknown tools', async () => {
    const outcome = await executeTool('delete_everything', {}, context().ctx);
    expect(outcome).toEqual({
      isError: true,
      output: { error: 'unknown_tool', name: 'delete_everything' },
    });
  });

  it('passes valid, trimmed input to the handler', async () => {
    const { ctx, book } = context();
    book.mockResolvedValueOnce({
      booked: false,
      reason: 'slot_unavailable',
      alternatives: ['10:30'],
    });
    const outcome = await executeTool(
      'book_appointment',
      { ...VALID_BOOKING, customer_name: '  Sam Lee ' },
      ctx,
    );
    expect(outcome).toEqual({
      isError: false,
      output: { booked: false, reason: 'slot_unavailable', alternatives: ['10:30'] },
    });
    expect(book).toHaveBeenCalledWith(
      expect.objectContaining({ customerName: 'Sam Lee', startTime: '10:00', phone: null }),
      expect.objectContaining({ date: '2026-12-08' }),
    );
  });

  it('reports a thrown handler error as a tool error', async () => {
    const outcome = await executeTool('book_appointment', VALID_BOOKING, context().ctx);
    expect(outcome).toEqual({
      isError: true,
      output: { error: 'tool_failed', message: 'book() must not be called' },
    });
  });

  it('answers opening hours for a date and for the week', async () => {
    const day = await executeTool('get_opening_hours', { date: '2026-12-13' }, context().ctx);
    expect(day.output).toEqual({ date: '2026-12-13', weekday: 'sunday', open: false });
    const week = await executeTool('get_opening_hours', {}, context().ctx);
    expect(week.output).toMatchObject({
      today: { weekday: 'tuesday', open: true, opens: '09:00', closes: '18:00' },
    });
  });

  it('records a hand-off request', async () => {
    const { ctx, onHandoff } = context();
    const outcome = await executeTool('transfer_to_human', { reason: 'wants a quote' }, ctx);
    expect(outcome.isError).toBe(false);
    expect(onHandoff).toHaveBeenCalledWith('wants a quote');
  });
});

describe('tool specs for the model', () => {
  it('exposes strict JSON schemas in a stable order', () => {
    const specs = toolSpecs();
    expect(specs.map((s) => s.name)).toEqual([
      'get_opening_hours',
      'find_available_slots',
      'book_appointment',
      'transfer_to_human',
    ]);
    const booking = specs.find((s) => s.name === 'book_appointment')?.inputSchema;
    expect(booking).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['service', 'date', 'start_time', 'customer_name'],
    });
    expect(booking).not.toHaveProperty('$schema');
    expect(JSON.stringify(toolSpecs())).toBe(JSON.stringify(specs));
  });
});
