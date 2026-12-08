import Anthropic from '@anthropic-ai/sdk';
import type { AppConfig } from '../config.js';
import type { Logger } from '../logger.js';
import type { Conversation, LanguageModel, LlmEvent, ToolRunner, ToolSpec } from './types.js';

type BetaMessageParam = Anthropic.Beta.Messages.BetaMessageParam;
type BetaContentBlock = Anthropic.Beta.Messages.BetaContentBlock;
type BetaContentBlockParam = Anthropic.Beta.Messages.BetaContentBlockParam;
type BetaToolResultBlockParam = Anthropic.Beta.Messages.BetaToolResultBlockParam;
type BetaToolUseBlock = Anthropic.Beta.Messages.BetaToolUseBlock;
type BetaTool = Anthropic.Beta.Messages.BetaTool;

/** Tool round-trips allowed inside one caller turn before we stop and let the caller speak. */
const MAX_TOOL_ROUNDS = 4;
/** Re-issues of a round whose stream failed before any text was spoken (not API errors). */
const MAX_STREAM_RETRIES = 2;

/**
 * Claude via the official `@anthropic-ai/sdk`, streamed, with client tools.
 *
 * - Streaming manual loop (`client.beta.messages.stream` + `finalMessage()`), because the call
 *   pipeline must start TTS on the first sentence and abort mid-stream on barge-in (the request
 *   option `signal`).
 * - `output_config.effort` defaults to `low`: on Claude Opus 5.5 thinking is always on and effort
 *   is the latency control.
 * - Tools set `eager_input_streaming: true`; inputs are validated with Zod before running
 *   (see tools/registry.ts), and a `max_tokens`/`refusal` stop never runs that turn's tools.
 * - The history is append-only (completed assistant turns are replayed verbatim, thinking blocks
 *   included) and strictly alternates user/assistant. An interruption is recorded by annotating
 *   the *next* user turn, never by editing an earlier one; if the history already ends with a user
 *   message, the new blocks are appended to it (see `appendUserContent`).
 * - Refusal fallback: `fallbacks: "default"` with beta `server-side-fallback-2026-07-01` on
 *   models that support it (configurable with ANTHROPIC_REFUSAL_FALLBACK).
 */
export class AnthropicLanguageModel implements LanguageModel {
  readonly name: string;
  private readonly client: Anthropic;

  constructor(
    private readonly config: AppConfig['anthropic'],
    private readonly logger: Logger,
    client?: Anthropic,
  ) {
    // Zero-arg client: resolves ANTHROPIC_API_KEY (or another configured credential) from the env.
    this.client = client ?? new Anthropic();
    this.name = `anthropic:${config.model}`;
  }

  startConversation(options: { system: string; tools: ToolSpec[] }): Conversation {
    return new AnthropicConversation(this.client, this.config, options, this.logger);
  }
}

class AnthropicConversation implements Conversation {
  private readonly messages: BetaMessageParam[] = [];
  private readonly tools: BetaTool[];
  private pendingNote: string | null = null;

  constructor(
    private readonly client: Anthropic,
    private readonly config: AppConfig['anthropic'],
    private readonly options: { system: string; tools: ToolSpec[] },
    private readonly logger: Logger,
  ) {
    this.tools = options.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema as Anthropic.Beta.Messages.BetaTool.InputSchema,
      eager_input_streaming: true,
    }));
  }

  noteInterruption(heardText: string): void {
    this.pendingNote = heardText
      ? `[The caller interrupted your last reply. They only heard: "${heardText}"]`
      : '[The caller interrupted your last reply before hearing any of it.]';
  }

  async *reply(
    userText: string,
    { signal, runTool }: { signal: AbortSignal; runTool: ToolRunner },
  ): AsyncIterable<LlmEvent> {
    const content: BetaContentBlockParam[] = [];
    if (this.pendingNote) {
      content.push({ type: 'text', text: this.pendingNote });
      this.pendingNote = null;
    }
    content.push({ type: 'text', text: userText });
    this.appendUserContent(content);

    for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
      let message: Anthropic.Beta.Messages.BetaMessage | null = null;
      for (let attempt = 0; message === null; attempt++) {
        const stream = this.client.beta.messages.stream(this.requestParams(), { signal });
        let spoke = false;
        try {
          for await (const event of stream) {
            if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
              spoke = true;
              yield { type: 'text', text: event.delta.text };
            }
          }
          message = await stream.finalMessage();
        } catch (err) {
          if (signal.aborted || err instanceof Anthropic.APIUserAbortError) return; // barge-in
          // API errors (auth, rate limit, overload) are not retried here: the SDK already retried.
          if (err instanceof Anthropic.APIError || spoke || attempt >= MAX_STREAM_RETRIES)
            throw err;
          // Unparseable eager tool input or a dropped connection before any speech: re-issue.
          this.logger.warn({ err }, 'LLM stream failed before any text; re-issuing the round');
        }
      }

      if (message.stop_reason === 'refusal') {
        // Partial output of a refused response is discarded, not added to the history.
        yield { type: 'done', stopReason: 'refusal' };
        return;
      }

      const assistantContent = echoableContent(message.content);
      this.messages.push({
        role: 'assistant',
        content: assistantContent as BetaContentBlockParam[],
      });

      const toolUses = assistantContent.filter((b): b is BetaToolUseBlock => b.type === 'tool_use');
      if (toolUses.length === 0) {
        yield { type: 'done', stopReason: message.stop_reason ?? 'end_turn' };
        return;
      }

      // Every tool_use must be answered, or the next request is invalid.
      const results: BetaToolResultBlockParam[] = [];
      for (const use of toolUses) {
        if (message.stop_reason !== 'tool_use') {
          results.push(
            errorResult(use.id, 'Tool input was cut off (max_tokens); the tool did not run.'),
          );
        } else if (signal.aborted) {
          results.push(
            errorResult(use.id, 'Not run: the caller interrupted before this tool ran.'),
          );
        } else {
          const outcome = await runTool({ id: use.id, name: use.name, input: use.input });
          results.push({
            type: 'tool_result',
            tool_use_id: use.id,
            content: JSON.stringify(outcome.output),
            is_error: outcome.isError,
          });
        }
      }
      this.messages.push({ role: 'user', content: results });

      if (signal.aborted) return;
      if (message.stop_reason !== 'tool_use') {
        yield { type: 'done', stopReason: message.stop_reason ?? 'end_turn' };
        return;
      }
    }
    yield { type: 'done', stopReason: 'tool_round_limit' };
  }

  /**
   * Add the caller's turn so that roles keep strictly alternating. The history can already end
   * with a user message when the previous reply produced no assistant turn: a barge-in or a
   * refusal mid-stream, an API error, or the tool-round limit (which leaves the `tool_result`
   * turn last). The new blocks are then appended to that message after its existing content, so
   * `tool_result` blocks stay first and everything already sent remains an unchanged prefix.
   */
  private appendUserContent(content: BetaContentBlockParam[]): void {
    const last = this.messages.at(-1);
    if (last?.role !== 'user') {
      this.messages.push({ role: 'user', content });
      return;
    }
    const existing: BetaContentBlockParam[] =
      typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : last.content;
    this.messages[this.messages.length - 1] = {
      role: 'user',
      content: [...existing, ...content],
    };
  }

  private requestParams(): Anthropic.Beta.Messages.MessageCreateParamsStreaming {
    return {
      model: this.config.model,
      max_tokens: this.config.maxTokens,
      system: [{ type: 'text', text: this.options.system }],
      tools: this.tools,
      messages: this.messages,
      output_config: { effort: this.config.effort },
      // Top-level automatic caching: the stable system prompt + tools prefix is reused each turn.
      cache_control: { type: 'ephemeral' },
      stream: true,
      ...(this.config.refusalFallback === 'default'
        ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const }
        : {}),
    };
  }
}

function errorResult(toolUseId: string, message: string): BetaToolResultBlockParam {
  return { type: 'tool_result', tool_use_id: toolUseId, content: message, is_error: true };
}

/**
 * Content to replay as the assistant turn. After a mid-output server-side fallback, thinking,
 * redacted_thinking and tool_use blocks that appear before the last `fallback` block are omitted;
 * the `fallback` block itself stays where it was (skill guidance on echoing fallback turns).
 */
export function echoableContent(content: BetaContentBlock[]): BetaContentBlock[] {
  const lastFallback = content.map((b) => b.type).lastIndexOf('fallback');
  if (lastFallback === -1) return content;
  return content.filter(
    (block, i) =>
      i >= lastFallback ||
      !(
        block.type === 'thinking' ||
        block.type === 'redacted_thinking' ||
        block.type === 'tool_use'
      ),
  );
}
