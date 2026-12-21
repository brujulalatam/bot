/**
 * Reviews local changes with the same engine the GitHub App uses, without GitHub:
 *   npm run review:local -- --repo ../my-project [--base main] [--lang es]
 * Without --base it reviews uncommitted changes against HEAD. Prints the dashboard as markdown.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { CONFIG_PATHS, createPathFilter, parseRepoConfig, routePreferences } from '@/config/repo-config';
import { loadDotEnv, loadLlmEnv } from '@/config/env';
import { SpendBudget } from '@/core/budget';
import { createLogger } from '@/core/logger';
import { renderDashboardBody } from '@/dashboard/render';
import { emptyState } from '@/dashboard/state';
import { splitUnifiedDiff } from '@/local/git-diff';
import { createLlmClient } from '@/llm/client';
import type { SourceFile } from '@/review/context';
import { type ReviewInput, reviewQualityProblem, runReview } from '@/review/engine';
import { renderSummarySection } from '@/review/summary';
import { messagesFor } from '@/i18n/messages';
import { reviewSignals } from '@/jobs/review';
import { ModelRouter } from '@/routing/model-router';

loadDotEnv();
const { values } = parseArgs({
  options: {
    repo: { type: 'string', default: '.' },
    base: { type: 'string', default: 'HEAD' },
    lang: { type: 'string' },
  },
});

const repoDir = resolve(values.repo);
const git = (...args: string[]): string => execFileSync('git', ['-C', repoDir, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const realRepoDir = realpathSync(repoDir);
/** Whether a file, symlinks resolved, stays inside the reviewed repository: its config is untrusted. */
const insideRepo = (file: string): boolean => {
  const path = relative(realRepoDir, realpathSync(file));
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
};

const configPath = CONFIG_PATHS.map((path) => join(repoDir, path)).find((path) => existsSync(path));
const { config, error } = parseRepoConfig(configPath ? readFileSync(configPath, 'utf8') : null);
if (error) console.warn(`Invalid .lyzard.yml, using defaults: ${error}`);
if (values.lang === 'en' || values.lang === 'es') config.language = values.lang;

const keep = createPathFilter(config);
const diff = git('diff', '--no-color', '--no-ext-diff', '-U3', '--find-renames', values.base);
const files: SourceFile[] = splitUnifiedDiff(diff)
  .filter((file) => keep(file.path))
  .map((file) => {
    const absolute = join(repoDir, file.path);
    const content = file.status !== 'removed' && existsSync(absolute) ? readFileSync(absolute, 'utf8') : null;
    return { ...file, content: content && content.length <= 200_000 && !content.includes('\u0000') ? content : null };
  });

if (files.length === 0) {
  console.log(`No changes to review in ${repoDir} against ${values.base}.`);
  process.exit(0);
}

const docs = config.context_files
  .map((path) => ({ path, file: join(repoDir, path) }))
  .filter(({ file }) => existsSync(file) && insideRepo(file))
  .map(({ path, file }) => ({ path, content: readFileSync(file, 'utf8').slice(0, 20_000) }));
const rulesDir = join(repoDir, '.lyzard', 'rules');
const rules = existsSync(rulesDir)
  ? git('ls-files', '.lyzard/rules')
      .split('\n')
      .filter((path) => path.endsWith('.md') && insideRepo(join(repoDir, path)))
      .map((path) => ({ path, content: readFileSync(join(repoDir, path), 'utf8') }))
  : [];
if (config.rules.trim()) rules.push({ path: '.lyzard.yml#rules', content: config.rules });

const env = loadLlmEnv();
const logger = createLogger(env.LOG_LEVEL);
const budget = new SpendBudget(env.LYZARD_DAILY_BUDGET_USD);
const llm = createLlmClient({ apiKey: env.ANTHROPIC_API_KEY, budget, logger });
const router = new ModelRouter({ pinnedModel: env.pinnedModel, models: env.tierModels }, null, budget, logger);

const input: ReviewInput = {
  title: `Local changes against ${values.base}`,
  description: '',
  author: 'local',
  baseRef: values.base,
  headRef: 'working tree',
  headSha: 'local',
  files,
  rules,
  docs,
  checks: config.checks,
  previousFindings: [],
  language: config.language,
  maxFindings: config.review.max_findings,
  minSeverity: config.review.min_severity,
  maxContextChars: config.review.max_context_chars,
  excerpts: config.review.excerpts,
};
const signals = reviewSignals(files, config);
const preferences = routePreferences(config, 'review');
const planned = await router.route('local', signals, preferences);
console.error(`Reviewing ${files.length} file(s) in ${repoDir} with ${planned.model} (${planned.reason}, effort ${planned.effort})…`);
const { result, usage } = await router.run('local', signals, preferences, {
  attempt: (choice) => runReview(llm, input, choice),
  usageOf: (review) => review.usage,
  check: reviewQualityProblem,
});

const state = emptyState();
state.review = {
  sha: 'local',
  at: new Date().toISOString(),
  verdict: result.verdict,
  summary: result.summary,
  findings: result.findings,
  resolvedSinceLast: 0,
  checks: result.checks,
  usage,
  error: null,
  note: result.omittedFiles.length > 0 ? `Not reviewed: ${result.omittedFiles.join(', ')}` : null,
};
console.log(renderSummarySection(result.summary, result.walkthrough, messagesFor(config.language)));
console.log('\n---\n');
console.log(renderDashboardBody(state, { language: config.language, mention: '@lyzard', headSha: 'local' }));
