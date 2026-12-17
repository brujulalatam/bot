import { describe, expect, it } from 'vitest';
import { extractMention, parseCommand } from '@/chat/commands';

const names = ['lyzard', 'lyzard-review'];

describe('extractMention', () => {
  it('finds @mentions anywhere and returns the request', () => {
    expect(extractMention('@lyzard why is this needed?', names)).toBe('why is this needed?');
    expect(extractMention('Hey @Lyzard-Review, rename this', names)).toBe('Hey , rename this');
    expect(extractMention('@lyzard[bot] review', names)).toBe('review');
  });

  it('accepts a leading bare name like Gitar does', () => {
    expect(extractMention('Lyzard, fix the null check', names)).toBe('fix the null check');
  });

  it('ignores quotes, code, emails and longer names', () => {
    expect(extractMention('> @lyzard review\nthanks', names)).toBeNull();
    expect(extractMention('see `@lyzard review`', names)).toBeNull();
    expect(extractMention('mail me at me@lyzard.dev', names)).toBeNull();
    expect(extractMention('@lyzardo hi', names)).toBeNull();
    expect(extractMention('lyzards are cool', names)).toBeNull();
  });
});

describe('parseCommand', () => {
  it('recognizes commands in English and Spanish', () => {
    expect(parseCommand('review')).toEqual({ kind: 'review' });
    expect(parseCommand('Revisá')).toEqual({ kind: 'review' });
    expect(parseCommand('pause')).toEqual({ kind: 'pause' });
    expect(parseCommand('resume')).toEqual({ kind: 'resume' });
    expect(parseCommand('fix CI!')).toEqual({ kind: 'fix-ci' });
    expect(parseCommand('')).toEqual({ kind: 'help' });
  });

  it('treats everything else as a question or change request', () => {
    expect(parseCommand('review the error handling in auth.ts')).toEqual({
      kind: 'ask',
      text: 'review the error handling in auth.ts',
    });
  });
});
