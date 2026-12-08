/**
 * Splits streamed LLM text into speakable chunks so TTS can start on the first sentence while
 * the model is still generating the rest.
 *
 * A boundary is `.`, `!` or `?` (optionally followed by closing quotes/brackets) followed by
 * whitespace, or a newline. A terminator at the very end of the buffer is not a boundary yet,
 * because the next delta may turn "3." into "3.5". Common abbreviations ("Dr.", "a.m.") and
 * single-letter initials do not end a sentence.
 */

const ABBREVIATIONS = new Set([
  'mr.',
  'mrs.',
  'ms.',
  'dr.',
  'st.',
  'ave.',
  'rd.',
  'jr.',
  'sr.',
  'vs.',
  'etc.',
  'e.g.',
  'i.e.',
  'a.m.',
  'p.m.',
  'approx.',
  'no.',
  'mon.',
  'tue.',
  'wed.',
  'thu.',
  'fri.',
  'sat.',
  'sun.',
]);

const TERMINATORS = new Set(['.', '!', '?']);
const CLOSERS = new Set(['"', "'", ')', ']', '”', '’']);

export interface SentenceChunkerOptions {
  /** Sentences shorter than this are merged with the next one. */
  minChars?: number;
  /** With no boundary in sight, force a split (at a comma or space) beyond this length. */
  maxChars?: number;
}

export class SentenceChunker {
  private buffer = '';
  private readonly minChars: number;
  private readonly maxChars: number;

  constructor(options: SentenceChunkerOptions = {}) {
    this.minChars = options.minChars ?? 1;
    this.maxChars = options.maxChars ?? 240;
  }

  /** Add streamed text; returns any sentences that are now complete. */
  push(text: string): string[] {
    this.buffer += text;
    const out: string[] = [];
    for (;;) {
      const end = this.findBoundary();
      if (end === -1) break;
      out.push(...this.take(end));
    }
    while (this.buffer.length > this.maxChars) {
      out.push(...this.take(this.forcedSplit()));
    }
    return out;
  }

  /** End of the stream: return whatever is left. */
  flush(): string[] {
    const rest = cleanForSpeech(this.buffer);
    this.buffer = '';
    return rest ? [rest] : [];
  }

  private take(end: number): string[] {
    const sentence = cleanForSpeech(this.buffer.slice(0, end));
    this.buffer = this.buffer.slice(end);
    return sentence ? [sentence] : [];
  }

  /** Index just past the first acceptable boundary, or -1. */
  private findBoundary(): number {
    const buf = this.buffer;
    for (let i = 0; i < buf.length; i++) {
      const ch = buf[i] ?? '';
      if (ch === '\n') {
        if (buf.slice(0, i).trim().length >= this.minChars) return i + 1;
        continue;
      }
      if (!TERMINATORS.has(ch)) continue;

      let j = i + 1;
      while (j < buf.length && (TERMINATORS.has(buf[j] ?? '') || CLOSERS.has(buf[j] ?? ''))) j++;
      if (j >= buf.length) return -1; // can't decide until more text arrives
      if (!/\s/.test(buf[j] ?? '')) {
        i = j - 1;
        continue;
      }
      if (ch === '.' && this.isAbbreviationOrMarker(i)) continue;
      if (buf.slice(0, j).trim().length < this.minChars) continue;
      return j;
    }
    return -1;
  }

  private isAbbreviationOrMarker(dotIndex: number): boolean {
    const before = this.buffer.slice(0, dotIndex + 1);
    const word = /(\S+)$/.exec(before)?.[1]?.toLowerCase() ?? '';
    const bare = word.replace(/^["'(“‘]+/, '');
    if (ABBREVIATIONS.has(bare)) return true;
    if (/^[a-z]\.$/i.test(bare)) return true; // initials: "J. Smith"
    // A numbered-list marker ("1.") at the start of a line is not a sentence.
    if (/^\d+\.$/.test(bare)) {
      const lineStart = before.lastIndexOf('\n') + 1;
      return before.slice(lineStart).trim() === bare;
    }
    return false;
  }

  private forcedSplit(): number {
    const window = this.buffer.slice(0, this.maxChars);
    const punct = Math.max(
      window.lastIndexOf(', '),
      window.lastIndexOf('; '),
      window.lastIndexOf(': '),
    );
    if (punct > 0) return punct + 1;
    const space = window.lastIndexOf(' ');
    return space > 0 ? space : this.maxChars;
  }
}

/** Remove markdown and list syntax that a TTS engine would read aloud; collapse whitespace. */
export function cleanForSpeech(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s*(?:[-*•]|\d+\.)\s+/gm, '')
    .replace(/^\s*#+\s*/gm, '')
    .replace(/[*`#]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}
