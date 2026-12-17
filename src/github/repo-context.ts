import { CONFIG_PATHS, type ParsedRepoConfig, RULES_DIR, type RepoConfig, parseRepoConfig } from '@/config/repo-config';
import { truncate } from '@/core/text';
import { getFileText, listDirectory } from '@/github/files';
import type { Octokit, RepoRef } from '@/github/types';

export interface ContextDoc {
  path: string;
  content: string;
}

export interface RepoContext {
  config: RepoConfig;
  configError: string | null;
  /** Review rules: `.lyzard/rules/*.md` plus the `rules` field of the config. */
  rules: ContextDoc[];
  /** Repository docs such as CLAUDE.md or CONTRIBUTING.md. */
  docs: ContextDoc[];
}

const MAX_DOC_CHARS = 20_000;

/**
 * Reads configuration and guidelines from the default branch, never from the pull request: a PR
 * must not be able to switch off its own review or rewrite the rules it is judged by.
 */
/** Only `.lyzard.yml`, from the default branch: for jobs that need no rules or docs. */
export async function loadRepoConfig(octokit: Octokit, repo: RepoRef, defaultBranch: string): Promise<ParsedRepoConfig> {
  for (const path of CONFIG_PATHS) {
    const text = await getFileText(octokit, repo, path, defaultBranch);
    if (text !== null) return parseRepoConfig(text);
  }
  return parseRepoConfig(null);
}

export async function loadRepoContext(octokit: Octokit, repo: RepoRef, defaultBranch: string): Promise<RepoContext> {
  const { config, error } = await loadRepoConfig(octokit, repo, defaultBranch);

  const rules: ContextDoc[] = [];
  const ruleFiles = (await listDirectory(octokit, repo, RULES_DIR, defaultBranch))
    .filter((path) => path.endsWith('.md'))
    .sort()
    .slice(0, 20);
  for (const path of ruleFiles) {
    const content = await getFileText(octokit, repo, path, defaultBranch);
    if (content) rules.push({ path, content: truncate(content, MAX_DOC_CHARS) });
  }
  if (config.rules.trim() !== '') rules.push({ path: '.lyzard.yml#rules', content: truncate(config.rules, MAX_DOC_CHARS) });

  const docs: ContextDoc[] = [];
  for (const path of config.context_files.slice(0, 10)) {
    const content = await getFileText(octokit, repo, path, defaultBranch);
    if (content) docs.push({ path, content: truncate(content, MAX_DOC_CHARS) });
  }

  return { config, configError: error, rules, docs };
}
