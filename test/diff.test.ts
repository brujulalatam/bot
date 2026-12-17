import { describe, expect, it } from 'vitest';
import { applyLineFix, applySearchReplace } from '@/diff/edits';
import { annotatePatch, isRangeCommentable, parsePatch } from '@/diff/patch';

const PATCH = [
  '@@ -1,4 +1,5 @@',
  ' import { a } from "a";',
  '-const x = 1;',
  '+const x = 2;',
  '+const y = 3;',
  ' ',
  ' export { x };',
  '@@ -20,2 +21,3 @@ function tail() {',
  ' one();',
  '+two();',
  ' three();',
  '\\ No newline at end of file',
].join('\n');

describe('parsePatch', () => {
  it('maps new-file line numbers for added and context lines', () => {
    const parsed = parsePatch(PATCH);
    expect([...parsed.newLines.keys()]).toEqual([1, 2, 3, 4, 5, 21, 22, 23]);
    expect(parsed.newLines.get(2)).toBe('const x = 2;');
    expect([...parsed.addedLines]).toEqual([2, 3, 22]);
  });

  it('annotates lines with their new number and leaves deleted lines unnumbered', () => {
    const annotated = annotatePatch(parsePatch(PATCH)).split('\n');
    expect(annotated[1]).toBe('   1  import { a } from "a";');
    expect(annotated[2]).toBe('     -const x = 1;');
    expect(annotated[3]).toBe('   2 +const x = 2;');
  });

  it('only allows ranges inside a single hunk', () => {
    const parsed = parsePatch(PATCH);
    expect(isRangeCommentable(parsed, 2, 3)).toBe(true);
    expect(isRangeCommentable(parsed, 5, 21)).toBe(false);
    expect(isRangeCommentable(parsed, 10, 10)).toBe(false);
  });
});

describe('applySearchReplace', () => {
  it('replaces a unique snippet', () => {
    expect(applySearchReplace('a\nb\nc\n', 'b\n', 'B\n')).toEqual({ ok: true, content: 'a\nB\nc\n' });
  });

  it('keeps CRLF line endings', () => {
    const result = applySearchReplace('a\r\nb\r\nc\r\n', 'a\nb', 'x\ny');
    expect(result).toEqual({ ok: true, content: 'x\r\ny\r\nc\r\n' });
  });

  it('rejects missing and ambiguous snippets', () => {
    expect(applySearchReplace('a a', 'a', 'b')).toMatchObject({ ok: false });
    expect(applySearchReplace('abc', 'z', 'b')).toMatchObject({ ok: false });
  });

  it('creates files only when they do not exist', () => {
    expect(applySearchReplace(null, '', 'new')).toEqual({ ok: true, content: 'new' });
    expect(applySearchReplace('old', '', 'new')).toMatchObject({ ok: false });
  });
});

describe('applyLineFix', () => {
  const content = 'one\ntwo\nthree\nfour\n';

  it('replaces the exact line range', () => {
    const result = applyLineFix(content, { startLine: 2, endLine: 3, original: 'two\nthree', replacement: 'TWO' });
    expect(result).toEqual({ ok: true, content: 'one\nTWO\nfour\n' });
  });

  it('follows code that moved', () => {
    const moved = `zero\n${content}`;
    const result = applyLineFix(moved, { startLine: 2, endLine: 3, original: 'two\nthree', replacement: 'TWO' });
    expect(result).toEqual({ ok: true, content: 'zero\none\nTWO\nfour\n' });
  });

  it('reports stale fixes', () => {
    const result = applyLineFix('one\nchanged\n', { startLine: 2, endLine: 2, original: 'two', replacement: 'TWO' });
    expect(result).toMatchObject({ ok: false });
  });
});
