import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { tsconfigAliases } from '@/github/code-graph';
import { SymbolCache } from '@/graph/cache';
import { excerptFile, usageExcerpt } from '@/graph/excerpt';
import { CodeGraph } from '@/graph/graph';
import { type FileSymbols, definitionsAt, languageOf, parseSource } from '@/graph/parse';
import { readTarGz } from '@/graph/tar';

const TS = [
  "import { join } from 'node:path';",
  "import type { User } from '@/models/user';",
  "import { db } from './db.js';",
  '',
  'export interface Options {',
  '  limit: number;',
  '}',
  '',
  "const LABEL = '{ not a brace';",
  '',
  'export async function findUser(id: string): Promise<User | null> {',
  "  const path = join('users', id);",
  '  if (!id) {',
  '    return null;',
  '  }',
  '  return db.get(path);',
  '}',
  '',
  'export const formatUser = (user: User) => `${user.name} {`;',
  '',
  'export class UserService {',
  '  constructor(private readonly options: Options) {}',
  '',
  '  async load(id: string) {',
  '    return findUser(id);',
  '  }',
  '}',
  '',
  'type Internal = { id: string };',
].join('\n');

function symbols(path: string, content: string): FileSymbols {
  const parsed = parseSource(path, content);
  if (!parsed) throw new Error(`no parser for ${path}`);
  return parsed;
}

describe('parseSource', () => {
  it('finds TypeScript definitions with their extent, exports and imports', () => {
    const parsed = symbols('src/services/user.ts', TS);
    const byName = new Map(parsed.definitions.map((definition) => [definition.name, definition]));
    expect(byName.get('Options')).toMatchObject({ kind: 'interface', line: 5, endLine: 7, exported: true });
    expect(byName.get('findUser')).toMatchObject({ kind: 'function', line: 11, endLine: 17, exported: true });
    expect(byName.get('formatUser')).toMatchObject({ kind: 'function', line: 19, exported: true });
    expect(byName.get('UserService')).toMatchObject({ kind: 'class', line: 21, endLine: 27, exported: true });
    expect(byName.get('load')).toMatchObject({ kind: 'method', line: 24, endLine: 26, exported: false });
    expect(byName.get('Internal')).toMatchObject({ kind: 'type', exported: false });
    expect(parsed.imports).toEqual(['node:path', '@/models/user', './db.js']);
    expect(parsed.references).toContain('User');
    expect(parsed.references).not.toContain('return');
    expect(definitionsAt(parsed, 25).map((definition) => definition.name)).toEqual(['UserService', 'load']);
  });

  it('reads Python by indentation', () => {
    const python = [
      'from .models import User',
      'import os.path',
      '',
      'class Repo:',
      '    def get(self, id):',
      '        return User(id)',
      '',
      '    def _hidden(self):',
      '        pass',
      '',
      'def main():',
      '    Repo().get(1)',
    ].join('\n');
    const parsed = symbols('app/repo.py', python);
    const byName = new Map(parsed.definitions.map((definition) => [definition.name, definition]));
    expect(byName.get('Repo')).toMatchObject({ kind: 'class', line: 4, endLine: 9, exported: true });
    expect(byName.get('get')).toMatchObject({ kind: 'method', line: 5, endLine: 6 });
    expect(byName.get('main')).toMatchObject({ kind: 'function', line: 11, endLine: 12, exported: true });
    expect(parsed.imports).toEqual(['.models', 'os.path']);
  });

  it('reads Go and Rust', () => {
    const go = ['package users', '', 'import (', '\t"fmt"', '\t"example.com/app/db"', ')', '', 'type Store struct {', '\tdb *db.Conn', '}', '', 'func (s *Store) Get(id string) string {', '\treturn fmt.Sprint(id)', '}'].join('\n');
    const parsedGo = symbols('users/store.go', go);
    expect(parsedGo.imports).toEqual(['fmt', 'example.com/app/db']);
    expect(parsedGo.definitions.map((definition) => [definition.name, definition.kind, definition.exported])).toEqual([
      ['Store', 'class', true],
      ['Get', 'method', true],
    ]);

    const rust = ['use crate::db::Pool;', 'mod helpers;', '', 'pub struct Repo {', '    pool: Pool,', '}', '', "impl Repo {", "    pub fn name<'a>(&'a self) -> &'a str {", '        "}"', '    }', '}'].join('\n');
    const parsedRust = symbols('src/repo.rs', rust);
    expect(parsedRust.imports).toEqual(['crate::db::Pool', 'helpers']);
    const name = parsedRust.definitions.find((definition) => definition.name === 'name');
    expect(name).toMatchObject({ kind: 'method', line: 9, endLine: 11, exported: true });
  });

  it('stays fast on crafted lines that make backtracking regexes slow', () => {
    const prefixes = ['', '  ', 'export const x', '  public ', '  public static ', 'import ', 'fun ', 'impl ', 'static int ', 'type X<', 'func ', 'def ', 'pub fn x', 'class '];
    const units = [' a', 'a ', ' (', '(', ':', ' :', '<', 'a,', ' ->', '::', '*', ' public', ' from', "'", 'a.', ' =', 'a(', ') ', ' \t', 'x y'];
    const lines: string[] = [];
    for (const prefix of prefixes) {
      for (const unit of units) {
        for (const length of [120, 399, 3000]) lines.push(`${prefix}${unit.repeat(Math.ceil(length / unit.length))}`.slice(0, length));
      }
    }
    const content = lines.join('\n');
    const started = performance.now();
    for (const extension of ['ts', 'py', 'go', 'rs', 'java', 'kt', 'cs', 'rb', 'php', 'c', 'swift']) parseSource(`crafted.${extension}`, content);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('knows which files it can parse', () => {
    expect(languageOf('a/b.tsx')).toBe('typescript');
    expect(languageOf('a/b.kt')).toBe('jvm');
    expect(languageOf('README.md')).toBeNull();
    expect(parseSource('logo.png', 'x')).toBeNull();
  });
});

describe('CodeGraph', () => {
  const files = new Map<string, FileSymbols>([
    ['src/core/text.ts', symbols('src/core/text.ts', 'export function truncate(text: string) {\n  return text;\n}\n')],
    ['src/models/user.ts', symbols('src/models/user.ts', 'export interface User {\n  name: string;\n}\n')],
    ['src/db.ts', symbols('src/db.ts', "import { truncate } from '@/core/text';\nexport const db = { get: (p: string) => truncate(p) };\n")],
    ['src/services/user.ts', symbols('src/services/user.ts', TS.replace("'./db.js'", "'../db.js'"))],
    ['src/app.ts', symbols('src/app.ts', "import { UserService } from './services/user';\nexport function start() {\n  return new UserService({ limit: 1 });\n}\n")],
    ['scripts/tool.ts', symbols('scripts/tool.ts', 'export function unrelated() {\n  return 1;\n}\n')],
  ]);
  const graph = new CodeGraph(files, { aliases: [{ prefix: '@/', targets: ['src/'] }] });

  it('resolves relative, aliased and .js imports', () => {
    expect(graph.dependencies('src/services/user.ts')).toEqual(expect.arrayContaining(['src/models/user.ts', 'src/db.ts']));
    expect(graph.dependencies('src/db.ts')).toEqual(['src/core/text.ts']);
    expect(graph.dependents('src/services/user.ts')).toEqual(['src/app.ts']);
    expect(graph.dependents('scripts/tool.ts')).toEqual([]);
  });

  it('ranks files many others depend on higher, and near the focus with one', () => {
    const ranks = graph.rank();
    expect(ranks.get('src/core/text.ts')!).toBeGreaterThan(ranks.get('scripts/tool.ts')!);
    expect(ranks.get('src/models/user.ts')!).toBeGreaterThan(ranks.get('src/app.ts')!);
    const focused = graph.rank(['src/app.ts']);
    expect(focused.get('src/services/user.ts')!).toBeGreaterThan(focused.get('scripts/tool.ts')!);
  });

  it('groups connected files and draws a repository map', () => {
    const groups = graph.communities();
    expect(groups.flat().sort()).toEqual([...files.keys()].sort());
    const together = groups.find((group) => group.includes('src/app.ts'))!;
    expect(together).toContain('src/services/user.ts');
    expect(together).not.toContain('scripts/tool.ts');

    const map = graph.repoMap(['src/services/user.ts', 'src/db.ts'], 10_000);
    expect(map).toContain('src/services/user.ts\n  5: export interface Options');
    expect(map).toContain('11: export async function findUser(id: string): Promise<User | null>');
    expect(graph.repoMap(['src/services/user.ts'], 20)).toBe('');
  });

  it('resolves Python, Go and Rust modules', () => {
    const other = new CodeGraph(
      new Map([
        ['app/repo.py', symbols('app/repo.py', 'from .models import User\nfrom app.util import helper\n')],
        ['app/models.py', symbols('app/models.py', 'class User:\n    pass\n')],
        ['app/util.py', symbols('app/util.py', 'def helper():\n    pass\n')],
        ['cmd/main.go', symbols('cmd/main.go', 'package main\n\nimport "example.com/app/users"\n')],
        ['users/store.go', symbols('users/store.go', 'package users\n\ntype Store struct {\n}\n')],
        ['src/lib.rs', symbols('src/lib.rs', 'mod db;\nuse crate::db::Pool;\n')],
        ['src/db.rs', symbols('src/db.rs', 'pub struct Pool {\n}\n')],
      ]),
      { goModule: 'example.com/app' },
    );
    expect(other.dependencies('app/repo.py').sort()).toEqual(['app/models.py', 'app/util.py']);
    expect(other.dependencies('cmd/main.go')).toEqual(['users/store.go']);
    expect(other.dependencies('src/lib.rs')).toEqual(['src/db.rs']);
  });
});

describe('excerptFile', () => {
  const long = Array.from({ length: 600 }, (_, index) => {
    const line = index + 1;
    if (line === 100) return 'export function first() {';
    if (line === 140) return '}';
    if (line === 300) return 'export function changed() {';
    if (line === 310) return '}';
    if (line === 500) return 'export function last() {';
    if (line === 520) return '}';
    return `  // line ${line}`;
  }).join('\n');

  it('shows small files whole', () => {
    expect(excerptFile('a\nb', parseSource('a.ts', 'a\nb'), [1])).toBeNull();
  });

  it('keeps the changed definition whole and outlines the rest', () => {
    const excerpt = excerptFile(long, parseSource('big.ts', long), [305])!;
    expect(excerpt.totalLines).toBe(600);
    expect(excerpt.text).toContain('300| export function changed() {');
    expect(excerpt.text).toContain('310| }');
    expect(excerpt.text).toContain('100~ export function first()');
    expect(excerpt.text).toContain('500~ export function last()');
    expect(excerpt.text).not.toContain('// line 200');
    expect(excerpt.shownLines).toBeLessThan(80);
  });

  it('finds the lines that use a name', () => {
    const usage = usageExcerpt("import { findUser } from './user';\nconst a = 1;\nconst b = 2;\nconst user = await findUser(id);\n", ['findUser'])!;
    expect(usage.used).toEqual(['findUser']);
    expect(usage.text).toContain('4| const user = await findUser(id);');
    expect(usageExcerpt('nothing here', ['findUser'])).toBeNull();
  });

  it('matches names with regex characters as whole identifiers', () => {
    const ruby = usageExcerpt('vali = 1\nfoo\nbar\nbaz\nok = valid?\n', ['valid?'])!;
    expect(ruby.used).toEqual(['valid?']);
    expect(ruby.text).toContain('5| ok = valid?');
    expect(ruby.text).not.toContain('vali = 1');
    expect(usageExcerpt('x = $config\n', ['$config'])?.used).toEqual(['$config']);
  });
});

function tarHeader(name: string, size: number, type: string): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0, 'utf8');
  header.write('0000644\0', 100);
  header.write(`${size.toString(8).padStart(11, '0')}\0`, 124);
  header.write(type, 156);
  header.write('ustar\0', 257);
  return header;
}

function tarEntry(name: string, content: string, type = '0'): Buffer {
  const data = Buffer.from(content, 'utf8');
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512);
  data.copy(padded);
  return Buffer.concat([tarHeader(name, data.length, type), padded]);
}

describe('readTarGz', () => {
  it('reads regular files, long pax paths, and skips the rest', () => {
    const longName = `acme-app-abc/${'deep/'.repeat(30)}file.ts`;
    const record = ` path=${longName}\n`;
    const pax = `${record.length + String(record.length + 3).length}${record}`;
    const archive = gzipSync(
      Buffer.concat([
        tarEntry('pax_global_header', '52 comment=abc\n', 'g'),
        tarEntry('acme-app-abc/', '', '5'),
        tarEntry('acme-app-abc/src/a.ts', 'export const a = 1;\n'),
        tarEntry('PaxHeader', pax, 'x'),
        tarEntry('truncated-name', 'long\n'),
        tarEntry('acme-app-abc/logo.png', 'png'),
        Buffer.alloc(1024),
      ]),
    );
    const entries = readTarGz(archive, (path) => path.endsWith('.ts'), 1_000_000);
    expect(entries.map((entry) => entry.path)).toEqual(['acme-app-abc/src/a.ts', longName]);
    expect(entries[0]!.content.toString()).toBe('export const a = 1;\n');
    expect(entries[1]!.content.toString()).toBe('long\n');
  });

  it('refuses to inflate past its limit', () => {
    const bomb = gzipSync(Buffer.alloc(5_000_000));
    expect(bomb.length).toBeLessThan(10_000);
    expect(() => readTarGz(bomb, () => true, 1_000_000)).toThrow(RangeError);
  });
});

describe('SymbolCache', () => {
  it('keeps blobs another branch saw recently when a build of one branch saves', () => {
    const parsed = symbols('a.ts', 'export function a() {\n}\n');
    const cache = new SymbolCache(null);
    cache.set('acme', 'app', 'main', parsed);
    cache.save('acme', 'app', new Set(['main']));
    cache.set('acme', 'app', 'feature', parsed);
    cache.save('acme', 'app', new Set(['feature']));
    expect(cache.get('acme', 'app', 'main')).toEqual(parsed);
    expect(cache.get('acme', 'app', 'feature')).toEqual(parsed);
  });

  it('keeps parsed files per blob on disk and prunes the old ones', async () => {
    const root = mkdtempSync(join(tmpdir(), 'lyzard-graph-'));
    try {
      const parsed = symbols('a.ts', 'export function a() {\n}\n');
      const cache = new SymbolCache(root);
      cache.set('Acme', 'App', 'sha1', parsed);
      cache.set('Acme', 'App', 'sha2', parsed);
      cache.save('Acme', 'App', new Set(['sha1']));
      await cache.flush();

      const reopened = new SymbolCache(root);
      expect(reopened.get('acme', 'app', 'sha1')).toEqual(parsed);
      expect(reopened.get('acme', 'app', 'sha2')).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps only the repositories used last in memory', () => {
    const parsed = symbols('a.ts', 'export function a() {\n}\n');
    const cache = new SymbolCache(null);
    for (let index = 0; index < 5; index += 1) cache.set('acme', `app${index}`, 'sha', parsed);
    expect(cache.get('acme', 'app4', 'sha')).toEqual(parsed);
    expect(cache.get('acme', 'app0', 'sha')).toBeUndefined();
  });
});

describe('tsconfigAliases', () => {
  it('reads paths with comments, trailing commas and a baseUrl', () => {
    const text = '{\n  // paths\n  "compilerOptions": {\n    "baseUrl": "./",\n    "paths": { "@/*": ["src/*"], "@test/*": ["./test/*"], },\n  },\n}';
    expect(tsconfigAliases(text)).toEqual([
      { prefix: '@test/', targets: ['test/'] },
      { prefix: '@/', targets: ['src/'] },
    ]);
    expect(tsconfigAliases('not json')).toEqual([]);
  });
});
