import { Module } from '@nestjs/common';
import { BOT_ENV, GITHUB_APP } from '@/app/tokens';
import type { ServerEnv } from '@/config/env';
import { connectGitHubApp } from '@/github/github-app';

/** The GitHub App, authenticated with its private key (resolves its slug at startup). */
@Module({
  providers: [{ provide: GITHUB_APP, inject: [BOT_ENV], useFactory: (env: ServerEnv) => connectGitHubApp(env) }],
  exports: [GITHUB_APP],
})
export class GitHubModule {}
