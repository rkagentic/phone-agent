import Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../src/config.js';
import { silentLogger } from '../../src/logger.js';
import { AnthropicLanguageModel, echoableContent } from '../../src/providers/anthropic-llm.js';
import type { LlmEvent, ToolRunner } from '../../src/providers/types.js';

/**
 * Drives the adapter through the real SDK with a `fetch` that returns canned Server-Sent Events
 * (the raw stream format from the claude-api skill / Messages streaming docs). No network.
 */

type Sse = Record<string, unknown>;

function sse(events: Sse[]): string {
  return events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

function messageEvents(
  blocks: (
    { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: unknown }
  )[],
  stopReason: string,
): Sse[] {
  const out: Sse[] = [
    {
      type: 'message_start',
      message: {
        id: 'msg_test',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    },
  ];
  blocks.forEach((b, index) => {
    if (b.type === 'text') {
      out.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } });
      out.push({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text } });
    } else {
      out.push({
        type: 'content_block_start',
        index,
        content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} },
      });
      out.push({
        type: 'content_block_delta',
        index,
        delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input) },
      });
    }
    out.push({ type: 'content_block_stop', index });
  });
  out.push({
    type: 'message_delta',
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: 20 },
  });
  out.push({ type: 'message_stop' });
  return out;
}

interface Captured {
  body: Record<string, unknown>;
  headers: Headers;
}

function fakeFetch(responses: (string | ((signal: AbortSignal) => ReadableStream<Uint8Array>))[]) {
  const requests: Captured[] = [];
  const fetch = vi.fn((_url: unknown, init?: RequestInit) => {
    requests.push({
      body: JSON.parse(init?.body as string) as Record<string, unknown>,
      headers: new Headers(init?.headers),
    });
    const next = responses.shift();
    if (next === undefined) throw new Error('unexpected extra request');
    const body =
      typeof next === 'string' ? next : next(init?.signal ?? new AbortController().signal);
    return Promise.resolve(
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );
  });
  return { fetch, requests };
}

const CONFIG: AppConfig['anthropic'] = {
  model: 'claude-opus-5-5',
  effort: 'low',
  maxTokens: 16000,
  refusalFallback: 'default',
};

const TOOLS = [
  {
    name: 'get_opening_hours',
    description: 'hours',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

function model(fetch: ReturnType<typeof fakeFetch>['fetch'], config = CONFIG) {
  const client = new Anthropic({ apiKey: 'test', fetch, maxRetries: 0 });
  return new AnthropicLanguageModel(config, silentLogger, client);
}

async function collect(iter: AsyncIterable<LlmEvent>): Promise<LlmEvent[]> {
  const out: LlmEvent[] = [];
  for await (const e of iter) out.push(e);
  return out;
}

describe('AnthropicLanguageModel', () => {
  it('streams text, runs tools between rounds, and keeps the history append-only', async () => {
    const { fetch, requests } = fakeFetch([
      sse(
        messageEvents(
          [
            { type: 'text', text: 'Let me check. ' },
            { type: 'tool_use', id: 'toolu_1', name: 'get_opening_hours', input: {} },
          ],
          'tool_use',
        ),
      ),
      sse(messageEvents([{ type: 'text', text: "We're open nine to six." }], 'end_turn')),
    ]);
    const runTool = vi.fn<ToolRunner>(() =>
      Promise.resolve({ isError: false, output: { opens: '09:00', closes: '18:00' } }),
    );
    const convo = model(fetch).startConversation({ system: 'SYSTEM', tools: TOOLS });

    const events = await collect(
      convo.reply('When are you open?', { signal: new AbortController().signal, runTool }),
    );

    expect(events).toEqual([
      { type: 'text', text: 'Let me check. ' },
      { type: 'text', text: "We're open nine to six." },
      { type: 'done', stopReason: 'end_turn' },
    ]);
    expect(runTool).toHaveBeenCalledExactlyOnceWith({
      id: 'toolu_1',
      name: 'get_opening_hours',
      input: {},
    });

    const [first, second] = requests;
    expect(first?.body).toMatchObject({
      model: 'claude-opus-5-5',
      max_tokens: 16000,
      stream: true,
      output_config: { effort: 'low' },
      cache_control: { type: 'ephemeral' },
      fallbacks: 'default',
      system: [{ type: 'text', text: 'SYSTEM' }],
      tools: [{ name: 'get_opening_hours', eager_input_streaming: true }],
    });
    expect(first?.body).not.toHaveProperty('thinking');
    expect(first?.headers.get('anthropic-beta')).toContain('server-side-fallback-2026-07-01');

    const firstMessages = first?.body.messages as unknown[];
    const secondMessages = second?.body.messages as unknown[];
    // Append-only: the second request starts with exactly the first request's messages.
    expect(secondMessages.slice(0, firstMessages.length)).toEqual(firstMessages);
    expect(secondMessages.slice(firstMessages.length)).toEqual([
      {
        role: 'assistant',
        content: [
          expect.objectContaining({ type: 'text', text: 'Let me check. ' }),
          expect.objectContaining({ type: 'tool_use', id: 'toolu_1', name: 'get_opening_hours' }),
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_1',
            content: JSON.stringify({ opens: '09:00', closes: '18:00' }),
            is_error: false,
          },
        ],
      },
    ]);
  });

  it('stops promptly on abort and tells the model what the caller heard next turn', async () => {
    const encoder = new TextEncoder();
    const head = messageEvents(
      [{ type: 'text', text: 'We have lots of times. ' }],
      'end_turn',
    ).slice(0, 3);
    const hanging = (signal: AbortSignal) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(sse(head)));
          signal.addEventListener('abort', () => {
            controller.error(new DOMException('aborted', 'AbortError'));
          });
        },
      });
    const { fetch, requests } = fakeFetch([
      hanging,
      sse(messageEvents([{ type: 'text', text: 'Sure.' }], 'end_turn')),
    ]);
    const convo = model(fetch).startConversation({ system: 'S', tools: TOOLS });

    const controller = new AbortController();
    const events: LlmEvent[] = [];
    for await (const e of convo.reply('Any slots?', {
      signal: controller.signal,
      runTool: vi.fn(),
    })) {
      events.push(e);
      controller.abort(); // barge-in after the first fragment
    }
    expect(events).toEqual([{ type: 'text', text: 'We have lots of times. ' }]);

    convo.noteInterruption('');
    await collect(
      convo.reply('Book ten', { signal: new AbortController().signal, runTool: vi.fn() }),
    );
    const messages = requests[1]?.body.messages as { role: string; content: { text: string }[] }[];
    // The aborted reply is not in the history; the next user turn carries the note.
    expect(messages.map((m) => m.role)).toEqual(['user', 'user']);
    expect(messages[1]?.content.map((c) => c.text)).toEqual([
      '[The caller interrupted your last reply before hearing any of it.]',
      'Book ten',
    ]);
  });

  it('does not run tools from a response cut off at max_tokens', async () => {
    const { fetch, requests } = fakeFetch([
      sse(
        messageEvents(
          [{ type: 'tool_use', id: 'toolu_9', name: 'get_opening_hours', input: {} }],
          'max_tokens',
        ),
      ),
      sse(messageEvents([{ type: 'text', text: 'ok' }], 'end_turn')),
    ]);
    const runTool = vi.fn<ToolRunner>();
    const convo = model(fetch).startConversation({ system: 'S', tools: TOOLS });
    const events = await collect(
      convo.reply('hi', { signal: new AbortController().signal, runTool }),
    );
    expect(runTool).not.toHaveBeenCalled();
    expect(events).toEqual([{ type: 'done', stopReason: 'max_tokens' }]);

    await collect(convo.reply('again', { signal: new AbortController().signal, runTool }));
    const messages = requests[1]?.body.messages as {
      role: string;
      content: Record<string, unknown>[];
    }[];
    expect(messages[2]?.content[0]).toMatchObject({
      type: 'tool_result',
      tool_use_id: 'toolu_9',
      is_error: true,
    });
  });

  it('reports a refusal and leaves the refused output out of the history', async () => {
    const { fetch, requests } = fakeFetch([
      sse(messageEvents([{ type: 'text', text: 'I' }], 'refusal')),
      sse(messageEvents([{ type: 'text', text: 'ok' }], 'end_turn')),
    ]);
    const convo = model(fetch).startConversation({ system: 'S', tools: TOOLS });
    const events = await collect(
      convo.reply('x', { signal: new AbortController().signal, runTool: vi.fn() }),
    );
    expect(events.at(-1)).toEqual({ type: 'done', stopReason: 'refusal' });
    await collect(convo.reply('y', { signal: new AbortController().signal, runTool: vi.fn() }));
    expect((requests[1]?.body.messages as { role: string }[]).map((m) => m.role)).toEqual([
      'user',
      'user',
    ]);
  });

  it('omits the fallback beta and parameter when disabled', async () => {
    const { fetch, requests } = fakeFetch([
      sse(messageEvents([{ type: 'text', text: 'hi' }], 'end_turn')),
    ]);
    const convo = model(fetch, {
      ...CONFIG,
      model: 'claude-haiku-5-5',
      refusalFallback: 'off',
    }).startConversation({ system: 'S', tools: TOOLS });
    await collect(convo.reply('x', { signal: new AbortController().signal, runTool: vi.fn() }));
    expect(requests[0]?.body).not.toHaveProperty('fallbacks');
    expect(requests[0]?.headers.get('anthropic-beta') ?? '').not.toContain('server-side-fallback');
    expect(requests[0]?.body.model).toBe('claude-haiku-5-5');
  });
});

describe('echoableContent', () => {
  it('drops thinking and tool_use before the last fallback boundary only', () => {
    const content = [
      { type: 'thinking', thinking: '', signature: 's1' },
      { type: 'text', text: 'partial', citations: null },
      { type: 'tool_use', id: 't1', name: 'x', input: {} },
      { type: 'fallback', from: { model: 'a' }, to: { model: 'b' } },
      { type: 'thinking', thinking: '', signature: 's2' },
      { type: 'text', text: 'rest', citations: null },
    ] as unknown as Parameters<typeof echoableContent>[0];
    expect(echoableContent(content).map((b) => b.type)).toEqual([
      'text',
      'fallback',
      'thinking',
      'text',
    ]);
    const plain = content.filter((b) => b.type !== 'fallback');
    expect(echoableContent(plain)).toBe(plain);
  });
});
