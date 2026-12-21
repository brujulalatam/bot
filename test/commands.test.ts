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

describe('parseCommand: apply option', () => {
  it('reads the option and the finding id, in English and Spanish', () => {
    expect(parseCommand('apply option 2')).toEqual({ kind: 'option', option: 2 });
    expect(parseCommand('write ci fix a1b2c3d4')).toEqual({ kind: 'ci-write', groupId: 'a1b2c3d4' });
    expect(parseCommand('write ci fix of everything')).toEqual({ kind: 'ask', text: 'write ci fix of everything' });
    expect(parseCommand('Apply option 2 to A1B2C3D.')).toEqual({ kind: 'option', option: 2, ref: 'a1b2c3d' });
    expect(parseCommand('option 3 a1b2c3d4')).toEqual({ kind: 'option', option: 3, ref: 'a1b2c3d4' });
    expect(parseCommand('apply option 1 to finding #a1b2c3d4')).toEqual({ kind: 'option', option: 1, ref: 'a1b2c3d4' });
    expect(parseCommand('aplicá la opción 2')).toEqual({ kind: 'option', option: 2 });
    expect(parseCommand('aplica opcion 2 a a1b2c3d')).toEqual({ kind: 'option', option: 2, ref: 'a1b2c3d' });
    expect(parseCommand('aplicar la opción 1 al hallazgo deadbeef')).toEqual({ kind: 'option', option: 1, ref: 'deadbeef' });
  });

  it('leaves anything else to the chat', () => {
    for (const text of ['apply option 0', 'option 12', 'apply option 2 now', 'what is option 2?', 'option 2 abc']) {
      expect(parseCommand(text)).toEqual({ kind: 'ask', text });
    }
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
