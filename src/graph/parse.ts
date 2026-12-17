/**
 * A small, dependency-free source parser: enough structure to build a code graph (definitions,
 * imports, referenced identifiers) for the languages people commonly review. It is line based and
 * forgiving on purpose: a missed definition only makes the graph a little less precise.
 */

export type Language = 'typescript' | 'python' | 'go' | 'rust' | 'jvm' | 'csharp' | 'ruby' | 'php' | 'c';

export type SymbolKind = 'function' | 'method' | 'class' | 'interface' | 'type' | 'enum' | 'constant' | 'module';

export interface SymbolDef {
  name: string;
  kind: SymbolKind;
  /** First and last line of the definition (1-based, inclusive). */
  line: number;
  endLine: number;
  /** The definition's first line, trimmed and shortened: what an outline shows. */
  signature: string;
  /** Visible to other files (exported, public, top level…), as far as the language tells. */
  exported: boolean;
}

export interface FileSymbols {
  language: Language;
  lines: number;
  /** Raw import specifiers, as written ("./user", "@/core/text", "os.path", "crate::db"). */
  imports: string[];
  definitions: SymbolDef[];
  /** Identifiers the file uses, most frequent first, capped. */
  references: string[];
}

const EXTENSIONS: Record<string, Language> = {
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  js: 'typescript',
  jsx: 'typescript',
  mjs: 'typescript',
  cjs: 'typescript',
  vue: 'typescript',
  svelte: 'typescript',
  py: 'python',
  go: 'go',
  rs: 'rust',
  java: 'jvm',
  kt: 'jvm',
  kts: 'jvm',
  scala: 'jvm',
  cs: 'csharp',
  rb: 'ruby',
  php: 'php',
  c: 'c',
  h: 'c',
  cc: 'c',
  cpp: 'c',
  cxx: 'c',
  hpp: 'c',
  hh: 'c',
  m: 'c',
  swift: 'c',
  dart: 'c',
};

export function languageOf(path: string): Language | null {
  const match = /\.([A-Za-z0-9]+)$/.exec(path);
  return match ? (EXTENSIONS[match[1]!.toLowerCase()] ?? null) : null;
}

const MAX_REFERENCES = 1500;
/**
 * Lines longer than this are not matched against definition rules: real signatures are shorter, and
 * a crafted (or minified) line must not make a backtracking regex run for long. Imports, matched by
 * linear patterns, get a longer limit.
 */
const MAX_DEFINITION_LINE = 400;
const MAX_IMPORT_LINE = 4000;
const MAX_SIGNATURE = 160;
const MAX_DEFINITION_LINES = 4000;

const KEYWORDS = new Set(
  (
    'abstract and any append as assert async await bool boolean break byte case catch char class const constructor continue ' +
    'def default defer del delete do double elif else end enum except export extends false final finally float for from ' +
    'func function get global go goto if impl implements import in include instanceof int interface internal is lambda ' +
    'let long loop match mod module mut namespace new nil none not null number object of or override package pass private ' +
    'protected pub public raise readonly record require return self set short static str string struct super switch ' +
    'synchronized this throw throws trait true try type typeof undefined union unsafe use using val var virtual void ' +
    'volatile where while with yield'
  ).split(' '),
);

/** Strips strings and comments well enough to count braces; keeps line breaks so lines still line up. */
function stripForBraces(content: string, language: Language): string {
  const singleQuoteIsChar = language === 'rust' || language === 'c' || language === 'jvm' || language === 'csharp' || language === 'go';
  const hashComments = language === 'php';
  let out = '';
  let i = 0;
  const n = content.length;
  while (i < n) {
    const ch = content[i]!;
    const next = content[i + 1];
    if (ch === '/' && next === '/') {
      while (i < n && content[i] !== '\n') i += 1;
      continue;
    }
    if (hashComments && ch === '#') {
      while (i < n && content[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(content[i] === '*' && content[i + 1] === '/')) {
        if (content[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "'" && singleQuoteIsChar) {
      // A char literal ('x', '\n'); anything else (a Rust lifetime) is left alone.
      const literal = /^'(?:\\.[^']{0,8}|[^\\'\n])'/.exec(content.slice(i, i + 14));
      if (literal) {
        i += literal[0].length;
        continue;
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      const quote = ch;
      i += 1;
      while (i < n && content[i] !== quote) {
        if (content[i] === '\\') i += 1;
        else if (content[i] === '\n') {
          out += '\n';
          if (quote !== '`') break;
        }
        i += 1;
      }
      i += 1;
      out += '""';
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

interface BraceEvent {
  line: number;
  delta: 1 | -1;
}

function braceEvents(stripped: string): BraceEvent[] {
  const events: BraceEvent[] = [];
  let line = 1;
  for (const ch of stripped) {
    if (ch === '\n') line += 1;
    else if (ch === '{') events.push({ line, delta: 1 });
    else if (ch === '}') events.push({ line, delta: -1 });
  }
  return events;
}

/** First event index at or after `line` (binary search). */
function firstEventFrom(events: BraceEvent[], line: number): number {
  let low = 0;
  let high = events.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (events[middle]!.line < line) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Last line of a brace-delimited definition that starts on `line`; the line itself when it has no body. */
function braceEnd(events: BraceEvent[], lines: string[], line: number): number {
  let index = firstEventFrom(events, line);
  const first = events[index];
  if (!first || first.delta !== 1 || first.line > line + 3) return line;
  // A statement that ends before the brace (a declaration, a one-line alias) has no body of its own.
  for (let current = line; current < first.line; current += 1) {
    if (/;\s*$/.test(lines[current - 1] ?? '')) return current;
  }
  let depth = 0;
  for (; index < events.length; index += 1) {
    const event = events[index]!;
    if (event.line - line > MAX_DEFINITION_LINES) return event.line;
    depth += event.delta;
    if (depth === 0) return event.line;
  }
  return lines.length;
}

const indentOf = (text: string): number => /^[ \t]*/.exec(text)![0].replace(/\t/g, '    ').length;

/** Last line of an indentation-delimited definition (Python, Ruby). Ruby's closing `end` is included. */
function indentEnd(lines: string[], line: number, language: Language): number {
  const base = indentOf(lines[line - 1]!);
  let last = line;
  for (let current = line + 1; current <= lines.length && current - line <= MAX_DEFINITION_LINES; current += 1) {
    const text = lines[current - 1]!;
    if (text.trim() === '') continue;
    if (indentOf(text) <= base) {
      if (language === 'ruby' && /^\s*end\b/.test(text) && indentOf(text) === base) return current;
      // Python decorators and continuation lines of the signature stay with it.
      if (language === 'python' && current === last + 1 && /^\s*[)\]]/.test(text)) {
        last = current;
        continue;
      }
      return last;
    }
    last = current;
  }
  return last;
}

interface Rule {
  pattern: RegExp;
  kind: SymbolKind | ((match: RegExpExecArray, indent: number) => SymbolKind);
  /** Capture group holding the name. */
  name: number;
  exported?: (match: RegExpExecArray, indent: number) => boolean;
}

const NOT_METHOD_NAMES = new Set(['if', 'for', 'while', 'switch', 'catch', 'return', 'function', 'else', 'do', 'try', 'with', 'new', 'await', 'typeof', 'sizeof', 'elif']);

const RULES: Record<Language, Rule[]> = {
  typescript: [
    { pattern: /^\s*(export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/, kind: 'function', name: 2, exported: (m) => !!m[1] },
    { pattern: /^\s*(export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: 'class', name: 2, exported: (m) => !!m[1] },
    { pattern: /^\s*(export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/, kind: 'interface', name: 2, exported: (m) => !!m[1] },
    { pattern: /^\s*(export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^=]*>)?\s*=/, kind: 'type', name: 2, exported: (m) => !!m[1] },
    { pattern: /^\s*(export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/, kind: 'enum', name: 2, exported: (m) => !!m[1] },
    {
      pattern: /^\s*(export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/,
      kind: 'function',
      name: 2,
      exported: (m) => !!m[1],
    },
    { pattern: /^(export\s+)(?:const|let|var)\s+([A-Za-z_$][\w$]*)/, kind: 'constant', name: 2, exported: () => true },
    { pattern: /^(?:const|let|var)\s+([A-Z][A-Z0-9_]{2,})\s*(?::[^=]+)?=/, kind: 'constant', name: 1, exported: () => false },
    {
      pattern: /^(\s+)(?:(?:public|private|protected|static|async|readonly|override|abstract|get|set)\s+)*([A-Za-z_$][\w$]*)(?:<[^>()]*>)?\s*\([^)]*\)\s*(?::[^{=()]*)?\{\s*$/,
      kind: 'method',
      name: 2,
      exported: () => false,
    },
  ],
  python: [
    { pattern: /^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/, kind: (_m, indent) => (indent > 0 ? 'method' : 'function'), name: 2, exported: (m, indent) => indent === 0 && !m[2]!.startsWith('_') },
    { pattern: /^(\s*)class\s+([A-Za-z_]\w*)/, kind: 'class', name: 2, exported: (m, indent) => indent === 0 && !m[2]!.startsWith('_') },
    { pattern: /^([A-Z][A-Z0-9_]{2,})\s*(?::[^=]+)?=/, kind: 'constant', name: 1, exported: () => true },
  ],
  go: [
    { pattern: /^func\s+(\([^)]*\)\s*)?([A-Za-z_]\w*)/, kind: (m) => (m[1] ? 'method' : 'function'), name: 2, exported: (m) => /^[A-Z]/.test(m[2]!) },
    { pattern: /^type\s+([A-Za-z_]\w*)\s+(struct|interface)?/, kind: (m) => (m[2] === 'interface' ? 'interface' : m[2] === 'struct' ? 'class' : 'type'), name: 1, exported: (m) => /^[A-Z]/.test(m[1]!) },
    { pattern: /^(?:const|var)\s+([A-Za-z_]\w*)\s/, kind: 'constant', name: 1, exported: (m) => /^[A-Z]/.test(m[1]!) },
  ],
  rust: [
    { pattern: /^(\s*)(pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+"[^"]*"\s+)?fn\s+([A-Za-z_]\w*)/, kind: (_m, indent) => (indent > 0 ? 'method' : 'function'), name: 3, exported: (m) => !!m[2] },
    { pattern: /^(\s*)(pub(?:\([^)]*\))?\s+)?(struct|enum|trait|union)\s+([A-Za-z_]\w*)/, kind: (m) => (m[3] === 'trait' ? 'interface' : m[3] === 'enum' ? 'enum' : 'class'), name: 4, exported: (m) => !!m[2] },
    { pattern: /^(\s*)(pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_]\w*)/, kind: 'type', name: 3, exported: (m) => !!m[2] },
    { pattern: /^(\s*)(pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\s*\{/, kind: 'module', name: 3, exported: (m) => !!m[2] },
    { pattern: /^(\s*)impl(?:<[^>]*>)?\s+(?:[\w:<>, ]+\s+for\s+)?([A-Za-z_][\w:]*)/, kind: 'class', name: 2, exported: () => false },
    { pattern: /^(\s*)(pub(?:\([^)]*\))?\s+)?(?:const|static)\s+([A-Z][A-Z0-9_]*)\s*:/, kind: 'constant', name: 3, exported: (m) => !!m[2] },
  ],
  jvm: [
    { pattern: /^\s*((?:(?:public|private|protected|internal|abstract|final|sealed|open|data|static|inner|enum|annotation|case)\s+)*)(class|interface|enum|record|object|trait)\s+([A-Za-z_]\w*)/, kind: (m) => (m[2] === 'interface' || m[2] === 'trait' ? 'interface' : m[2] === 'enum' ? 'enum' : 'class'), name: 3, exported: (m) => !/\bprivate\b/.test(m[1] ?? '') },
    { pattern: /^\s*((?:(?:public|private|protected|internal|override|open|suspend|inline|operator|abstract|final|private)\s+)*)fun\s+(?:<[^>]+>\s*)?(?:[\w.]+\.)?([A-Za-z_]\w*)\s*\(/, kind: 'function', name: 2, exported: (m) => !/\bprivate\b/.test(m[1] ?? '') },
    { pattern: /^\s*((?:(?:override|private|protected|final|implicit)\s+)*)def\s+([A-Za-z_]\w*)/, kind: 'method', name: 2, exported: (m) => !/\bprivate\b/.test(m[1] ?? '') },
    { pattern: /^\s+((?:(?:public|private|protected|static|final|abstract|synchronized|native|default)\s+)*)(?:<[^>]+>\s+)?(?:[\w<>[\],.?]+\s+)+([A-Za-z_]\w*)\s*\([^;]*$/, kind: 'method', name: 2, exported: (m) => /\bpublic\b/.test(m[1] ?? '') },
  ],
  csharp: [
    { pattern: /^\s*((?:(?:public|private|protected|internal|abstract|sealed|static|partial|readonly|ref)\s+)*)(class|interface|struct|enum|record)\s+([A-Za-z_]\w*)/, kind: (m) => (m[2] === 'interface' ? 'interface' : m[2] === 'enum' ? 'enum' : 'class'), name: 3, exported: (m) => /\b(public|internal)\b/.test(m[1] ?? '') },
    { pattern: /^\s+((?:(?:public|private|protected|internal|static|virtual|override|abstract|async|sealed|extern|new)\s+)+)(?:[\w<>[\],.?]+\s+)+([A-Za-z_]\w*)(?:<[^>]+>)?\s*\(/, kind: 'method', name: 2, exported: (m) => /\bpublic\b/.test(m[1] ?? '') },
  ],
  ruby: [
    { pattern: /^(\s*)def\s+(?:self\.)?([A-Za-z_]\w*[?!=]?)/, kind: (_m, indent) => (indent > 0 ? 'method' : 'function'), name: 2, exported: () => true },
    { pattern: /^(\s*)(class|module)\s+([A-Z][\w:]*)/, kind: (m) => (m[2] === 'module' ? 'module' : 'class'), name: 3, exported: () => true },
  ],
  php: [
    { pattern: /^\s*((?:(?:abstract|final|readonly)\s+)*)(class|interface|trait|enum)\s+([A-Za-z_]\w*)/, kind: (m) => (m[2] === 'interface' || m[2] === 'trait' ? 'interface' : m[2] === 'enum' ? 'enum' : 'class'), name: 3, exported: () => true },
    { pattern: /^\s*((?:(?:public|private|protected|static|abstract|final)\s+)*)function\s+&?([A-Za-z_]\w*)/, kind: (m) => (m[1] ? 'method' : 'function'), name: 2, exported: (m) => !/\bprivate\b/.test(m[1] ?? '') },
  ],
  c: [
    { pattern: /^\s*(?:template\s*<[^>]*>\s*)?(class|struct|union|enum(?:\s+class)?)\s+([A-Za-z_]\w*)\s*(?:final\s*)?(?::[^{;]*)?\{?\s*$/, kind: (m) => (m[1]!.startsWith('enum') ? 'enum' : 'class'), name: 2, exported: () => true },
    { pattern: /^(?:(?:static|inline|extern|virtual|constexpr|public|private|func|override|class|final)\s+)*(?:[\w:*&<>,]+\s+)*?[*&]*([A-Za-z_][\w:~]*)\s*\([^;()]*(?:\([^;()]*\)[^;()]*)*\)\s*(?:(?:const|throws|rethrows|async|noexcept|override)\s*)*(?:->[^{;]*)?\{?\s*$/, kind: 'function', name: 1, exported: (m) => !/^static\b/.test(m.input.trim()) },
    { pattern: /^\s*(?:(?:public|private|internal|open|fileprivate)\s+)?(?:final\s+)?(?:class|struct|protocol|extension|enum)\s+([A-Za-z_]\w*)/, kind: 'class', name: 1, exported: () => true },
  ],
};

const IMPORT_PATTERNS: Record<Language, RegExp[]> = {
  typescript: [
    /^\s*(?:import|export)\b[^'"]*?\bfrom\s*['"]([^'"]+)['"]/,
    /^\s*import\s*['"]([^'"]+)['"]/,
    /\brequire\(\s*['"]([^'"]+)['"]\s*\)/,
    /\bimport\(\s*['"]([^'"]+)['"]\s*\)/,
    /^\s*\}\s*from\s+['"]([^'"]+)['"]/,
  ],
  python: [/^\s*from\s+(\.*[\w.]*)\s+import\b/, /^\s*import\s+([\w.]+)/],
  go: [/^\s*import\s+(?:\w+\s+)?"([^"]+)"/, /^\s+(?:[\w.]+\s+)?"([^"]+)"\s*$/],
  rust: [/^\s*(?:pub\s+)?use\s+([\w:]+)/, /^\s*(?:pub\s+)?mod\s+(\w+)\s*;/],
  jvm: [/^\s*import\s+(?:static\s+)?([\w.]+)/],
  csharp: [/^\s*using\s+(?:static\s+)?([\w.]+)\s*;/],
  ruby: [/^\s*require(?:_relative)?\s*\(?\s*['"]([^'"]+)['"]/],
  php: [/^\s*use\s+([\w\\]+)/, /\b(?:require|include)(?:_once)?\s*\(?\s*['"]([^'"]+)['"]/],
  c: [/^\s*#\s*(?:include|import)\s*"([^"]+)"/],
};

function signatureOf(text: string): string {
  const trimmed = text.trim().replace(/\s*\{\s*$/, '').replace(/\s+/g, ' ');
  return trimmed.length > MAX_SIGNATURE ? `${trimmed.slice(0, MAX_SIGNATURE - 1)}…` : trimmed;
}

function referencesOf(stripped: string, defined: Set<string>): string[] {
  const counts = new Map<string, number>();
  for (const match of stripped.matchAll(/[A-Za-z_][A-Za-z0-9_]{2,}/g)) {
    const word = match[0];
    if (KEYWORDS.has(word.toLowerCase())) continue;
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  // A name used only where it is defined says nothing about other files.
  for (const name of defined) {
    if ((counts.get(name) ?? 0) <= 1) counts.delete(name);
  }
  return [...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_REFERENCES)
    .map(([word]) => word);
}

/** Parses one file; null for languages Lyzard does not know. */
export function parseSource(path: string, content: string): FileSymbols | null {
  const language = languageOf(path);
  if (!language) return null;
  const text = content.replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  const braces = language !== 'python' && language !== 'ruby';
  const stripped = braces ? stripForBraces(text, language) : text.replace(/#.*$/gm, '');
  const strippedLines = stripped.split('\n');
  const events = braces ? braceEvents(stripped) : [];

  const definitions: SymbolDef[] = [];
  const imports = new Set<string>();
  let inGoImportBlock = false;
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]!;
    // Definitions are matched on the code with strings removed, so `"function x("` in a string is ignored;
    // the signature still shows the real line.
    const code = braces ? (strippedLines[index] ?? '') : raw;
    if (language === 'go') {
      if (/^\s*import\s*\($/.test(raw)) inGoImportBlock = true;
      else if (inGoImportBlock && /^\s*\)/.test(raw)) inGoImportBlock = false;
    }
    if (raw.length > MAX_IMPORT_LINE) continue;
    for (const pattern of IMPORT_PATTERNS[language]) {
      if (language === 'go' && pattern.source.startsWith('^\\s+') && !inGoImportBlock) continue;
      const match = pattern.exec(raw);
      if (match?.[1]) imports.add(match[1]);
    }
    if (code.length > MAX_DEFINITION_LINE) continue;
    for (const rule of RULES[language]) {
      const realMatch = rule.pattern.exec(code);
      if (!realMatch) continue;
      const name = realMatch[rule.name];
      if (!name || NOT_METHOD_NAMES.has(name)) continue;
      const indent = indentOf(raw);
      const line = index + 1;
      const kind = typeof rule.kind === 'function' ? rule.kind(realMatch, indent) : rule.kind;
      const endLine = braces ? braceEnd(events, lines, line) : indentEnd(lines, line, language);
      definitions.push({
        name: name.replace(/^.*::/, ''),
        kind,
        line,
        endLine: Math.max(line, endLine),
        signature: signatureOf(raw),
        exported: rule.exported ? rule.exported(realMatch, indent) : indent === 0,
      });
      break;
    }
  }

  const defined = new Set(definitions.map((definition) => definition.name));
  return {
    language,
    lines: lines.length,
    imports: [...imports].slice(0, 300),
    definitions: definitions.slice(0, 2000),
    references: referencesOf(stripped, defined),
  };
}

/** Definitions that contain `line`, innermost last. */
export function definitionsAt(symbols: FileSymbols, line: number): SymbolDef[] {
  return symbols.definitions
    .filter((definition) => definition.line <= line && line <= definition.endLine)
    .sort((a, b) => b.endLine - b.line - (a.endLine - a.line));
}
