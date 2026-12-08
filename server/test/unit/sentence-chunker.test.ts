import { describe, expect, it } from 'vitest';
import { cleanForSpeech, SentenceChunker } from '../../src/text/sentence-chunker.js';

function chunkAll(text: string, pieceSize: number, options = {}): string[] {
  const chunker = new SentenceChunker(options);
  const out: string[] = [];
  for (let i = 0; i < text.length; i += pieceSize)
    out.push(...chunker.push(text.slice(i, i + pieceSize)));
  out.push(...chunker.flush());
  return out;
}

describe('SentenceChunker', () => {
  it('emits sentences as soon as they are complete', () => {
    const c = new SentenceChunker();
    expect(c.push('Hello there. How')).toEqual(['Hello there.']);
    expect(c.push(' are you?')).toEqual([]);
    expect(c.flush()).toEqual(['How are you?']);
  });

  it('waits when a terminator ends the buffer (it might be a decimal point)', () => {
    const c = new SentenceChunker();
    expect(c.push('It costs 3.')).toEqual([]);
    expect(c.push('5 dollars. Ok')).toEqual(['It costs 3.5 dollars.']);
  });

  it('does not split on abbreviations, initials or times like a.m.', () => {
    expect(chunkAll('Dr. Smith is in. Yes.', 100)).toEqual(['Dr. Smith is in.', 'Yes.']);
    expect(chunkAll('We open at 9 a.m. tomorrow. Bye.', 100)).toEqual([
      'We open at 9 a.m. tomorrow.',
      'Bye.',
    ]);
    expect(chunkAll('Ask for J. Rivera at the desk. Thanks.', 100)).toEqual([
      'Ask for J. Rivera at the desk.',
      'Thanks.',
    ]);
  });

  it('handles ! ? ellipses and closing quotes', () => {
    expect(chunkAll('Great! Is ten okay? Sure... "Fine." Done', 100)).toEqual([
      'Great!',
      'Is ten okay?',
      'Sure...',
      '"Fine."',
      'Done',
    ]);
  });

  it('treats newlines as boundaries and strips list markers and markdown', () => {
    expect(chunkAll('**Options:**\n1. A tune-up\n2. A full service\n', 100)).toEqual([
      'Options:',
      'A tune-up',
      'A full service',
    ]);
  });

  it('produces the same sentences regardless of how the stream is split', () => {
    const text = 'Sure, let me check. We have ten thirty, eleven, and two p.m. free. Which works?';
    const whole = chunkAll(text, text.length);
    for (const size of [1, 2, 3, 7, 13]) expect(chunkAll(text, size)).toEqual(whole);
    expect(whole).toEqual([
      'Sure, let me check.',
      'We have ten thirty, eleven, and two p.m. free.',
      'Which works?',
    ]);
  });

  it('merges sentences shorter than minChars into the next one', () => {
    expect(chunkAll('Sure. I can help with that. Ok', 100, { minChars: 10 })).toEqual([
      'Sure. I can help with that.',
      'Ok',
    ]);
  });

  it('force-splits a run-on sentence at a comma once it exceeds maxChars', () => {
    const c = new SentenceChunker({ maxChars: 40 });
    const out = c.push('one two three four five six, seven eight nine ten eleven twelve thirteen');
    // The remainder is still over 40 characters, so it is split again at the last space.
    expect(out).toEqual(['one two three four five six,', 'seven eight nine ten eleven twelve']);
    expect(c.flush()).toEqual(['thirteen']);
  });

  it('never emits empty chunks', () => {
    expect(chunkAll('   \n\n  ', 1)).toEqual([]);
  });
});

describe('cleanForSpeech', () => {
  it('removes markdown syntax and collapses whitespace', () => {
    expect(cleanForSpeech('## Hours\n- **Mon**: `9-6`')).toBe('Hours Mon: 9-6');
    expect(cleanForSpeech('Here:\n```js\nx()\n```\nDone')).toBe('Here: Done');
  });
});
