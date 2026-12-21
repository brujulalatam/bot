import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadServerEnv } from '@/config/env';
import { upsertEnvContent } from '@/config/env-file';
import { createPathFilter, matchesBranch, parseRepoConfig } from '@/config/repo-config';
import { messagesFor } from '@/i18n/messages';
import { renderSummarySection, upsertSummarySection } from '@/review/summary';
import { splitUnifiedDiff } from '@/local/git-diff';

describe('parseRepoConfig', () => {
  it('fills defaults for a missing file', () => {
    const { config, error } = parseRepoConfig(null);
    expect(error).toBeNull();
    expect(config.review.min_severity).toBe('minor');
    expect(config.review.block_on).toEqual(['critical']);
    expect(config.ci.autofix).toBe(false);
    expect(config.chat.allow).toBe('write');
  });

  it('merges partial files with defaults', () => {
    const { config } = parseRepoConfig('language: es\nreview:\n  max_findings: 5\nchecks:\n  - name: Changelog\n    instructions: Update it.\n');
    expect(config.language).toBe('es');
    expect(config.review.max_findings).toBe(5);
    expect(config.review.effort).toBe('auto');
    expect(config.review.model).toBe('auto');
    expect(config.routing.max_tier).toBe('deep');
    expect(config.checks).toHaveLength(1);
  });

  it('falls back to defaults and explains invalid files', () => {
    const { config, error } = parseRepoConfig('review:\n  max_findings: "lots"\n');
    expect(config.review.max_findings).toBe(15);
    expect(error).toContain('review.max_findings');
    expect(parseRepoConfig('review: [').error).not.toBeNull();
  });

  it('accepts the documented example file', () => {
    const { config, error } = parseRepoConfig(readFileSync('.lyzard.example.yml', 'utf8'));
    expect(error).toBeNull();
    expect(config.checks).toHaveLength(2);
  });

  it('filters ignored paths and branches', () => {
    const { config } = parseRepoConfig('review:\n  ignore_paths: ["docs/**"]\n  branches: ["main", "release/*"]\n');
    const keep = createPathFilter(config);
    expect(keep('src/app.ts')).toBe(true);
    expect(keep('docs/intro.md')).toBe(false);
    expect(keep('package-lock.json')).toBe(false);
    expect(keep('web/dist/app.js')).toBe(false);
    expect(matchesBranch(config, 'release/1.2')).toBe(true);
    expect(matchesBranch(config, 'dev')).toBe(false);
  });
});

describe('upsertSummarySection', () => {
  it('appends once and then replaces in place, keeping the author text', () => {
    const first = upsertSummarySection('Author text', 'v1');
    expect(first).toContain('Author text');
    const second = upsertSummarySection(`${first}\n\nMore author text`, 'v2 $& $1');
    expect(second).toContain('v2 $& $1');
    expect(second).not.toContain('v1');
    expect(second).toContain('More author text');
    expect(second.match(/lyzard:summary:start/g)).toHaveLength(1);
  });
});

describe('renderSummarySection', () => {
  it('keeps a walkthrough path inside its table cell and code span', () => {
    const section = renderSummarySection('s', [{ path: 'src/a`b|[x](https://evil).ts', change: 'c' }], messagesFor('en'));
    expect(section).toContain('| ``src/a`b\\|[x](https://evil).ts`` | c |');
  });
});

describe('upsertEnvContent', () => {
  it('replaces existing keys and appends new ones', () => {
    const result = upsertEnvContent('A=1\nGITHUB_APP_ID=\n# comment\n', { GITHUB_APP_ID: '42', NEW: 'x' });
    expect(result).toBe('A=1\nGITHUB_APP_ID=42\n# comment\nNEW=x\n');
  });
});

describe('splitUnifiedDiff', () => {
  it('splits git diff output per file', () => {
    const diff = [
      'diff --git a/src/a.ts b/src/a.ts',
      'index 1..2 100644',
      '--- a/src/a.ts',
      '+++ b/src/a.ts',
      '@@ -1 +1 @@',
      '-a',
      '+b',
      'diff --git a/old.ts b/new.ts',
      'similarity index 90%',
      'rename from old.ts',
      'rename to new.ts',
      'diff --git a/gone.ts b/gone.ts',
      'deleted file mode 100644',
      '--- a/gone.ts',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      '-x',
      '',
    ].join('\n');
    expect(splitUnifiedDiff(diff)).toEqual([
      { path: 'src/a.ts', previousPath: null, status: 'modified', patch: '@@ -1 +1 @@\n-a\n+b' },
      { path: 'new.ts', previousPath: 'old.ts', status: 'renamed', patch: null },
      { path: 'gone.ts', previousPath: null, status: 'removed', patch: '@@ -1 +0,0 @@\n-x' },
    ]);
  });
});

describe('worker environment', () => {
  const base = {
    BACKEND_URL: 'http://127.0.0.1:5050',
    BOT_API_KEY: 'bot-key',
    GITHUB_APP_ID: '1',
    GITHUB_PRIVATE_KEY: '-----BEGIN RSA PRIVATE KEY-----\\nabc\\n-----END RSA PRIVATE KEY-----',
    LYZARD_LEDGER: 'none',
  };

  const secret = 's'.repeat(32);

  it('needs the backend, the bot key and a state secret, but no webhook secret or port', () => {
    const env = loadServerEnv({ ...base, LYZARD_STATE_SECRET: secret });
    expect(env.stateSecret).toBe(secret);
    expect(env.legacyStateSecret).toBe(false);
    expect(env.privateKey).toContain('\n');
    expect(env.stellar).toBeNull();
    expect(env.workerId).toMatch(/-\d+$/);
    expect(() => loadServerEnv({ ...base, LYZARD_STATE_SECRET: secret, BACKEND_URL: '' })).toThrow(/BACKEND_URL/);
    expect(() => loadServerEnv({ ...base, LYZARD_STATE_SECRET: secret, BOT_API_KEY: '' })).toThrow(/BOT_API_KEY/);
  });

  it('rejects a state secret shorter than 32 characters', () => {
    expect(() => loadServerEnv({ ...base, LYZARD_STATE_SECRET: 'state' })).toThrow(/LYZARD_STATE_SECRET: at least 32/);
  });

  it('falls back to the old webhook secret for the state secret, so existing pull requests keep their state', () => {
    const legacy = loadServerEnv({ ...base, GITHUB_WEBHOOK_SECRET: 'old-webhook-secret' });
    expect(legacy.stateSecret).toBe('old-webhook-secret');
    expect(legacy.legacyStateSecret).toBe(true);
    expect(() => loadServerEnv(base)).toThrow(/LYZARD_STATE_SECRET/);
  });

  it('requires the ledger settings unless the ledger is off', () => {
    expect(() => loadServerEnv({ ...base, LYZARD_STATE_SECRET: secret, LYZARD_LEDGER: 'stellar' })).toThrow(/STELLAR_CONTRACT_ID/);
  });
});
