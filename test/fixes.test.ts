import { describe, expect, it } from 'vitest';
import type { StoredFinding } from '@/dashboard/state';
import { findingsToChanges } from '@/fixes/changes';

const finding = (overrides: Partial<StoredFinding>): StoredFinding => ({
  id: 'f1',
  path: 'src/user.ts',
  startLine: 2,
  endLine: 2,
  severity: 'minor',
  category: 'bug',
  title: 'Missing user',
  explanation: '',
  fix: null,
  inDiff: true,
  inlineCommentId: null,
  status: 'open',
  appliedSha: null,
  ...overrides,
});

function apply(findings: StoredFinding[], files: Record<string, string | null>) {
  const out: Record<string, string> = {};
  for (const change of findingsToChanges(findings)) {
    const result = change.transform(files[change.path] ?? null);
    if (!result.ok) return { error: result.reason };
    out[change.path] = result.content;
  }
  return out;
}

describe('findingsToChanges', () => {
  it('applies the reported lines and the other edits of a fix, across files', () => {
    const fix = {
      original: '  return user.name;',
      replacement: '  return user?.name ?? null;',
      description: 'x',
      edits: [
        { path: 'src/user.ts', find: 'export function getUser', replace: 'export function findUser' },
        { path: 'src/db.ts', find: 'lookup(id)', replace: 'lookup(id) ?? null' },
        { path: 'test/user.test.ts', find: '', replace: 'test("x", () => {});\n' },
      ],
    };
    const result = apply([finding({ fix })], {
      'src/user.ts': 'export function getUser(user) {\n  return user.name;\n}\n',
      'src/db.ts': 'export const find = (id) => lookup(id);\n',
    });
    expect(result).toEqual({
      'src/user.ts': 'export function findUser(user) {\n  return user?.name ?? null;\n}\n',
      'src/db.ts': 'export const find = (id) => lookup(id) ?? null;\n',
      'test/user.test.ts': 'test("x", () => {});\n',
    });
  });

  it('fails with the finding title when an edit no longer applies', () => {
    const fix = { original: '  return user.name;', replacement: '  return user?.name;', description: 'x', edits: [{ path: 'src/db.ts', find: 'gone', replace: 'x' }] };
    expect(apply([finding({ fix })], { 'src/user.ts': 'a\n  return user.name;\n', 'src/db.ts': 'b\n' })).toEqual({
      error: 'Missing user: the text to replace was not found (src/db.ts)',
    });
  });
});
