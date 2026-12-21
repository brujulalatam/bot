import type { App } from 'octokit';
import type { Logger } from '@/core/logger';

/** Which installations Lyzard works for: anyone can install the App, an admin approves who may use it. */
export interface InstallationAccess {
  enabledInstallations(): Promise<ReadonlySet<number>>;
}

/**
 * Every repository of the enabled installations, for the sweeps; the rest are never even listed. An
 * installation that fails (suspended, just removed) is logged and skipped.
 */
export async function* enabledRepositories(app: App, access: InstallationAccess, logger: Logger) {
  for (const installationId of await access.enabledInstallations()) {
    try {
      yield* app.eachRepository.iterator({ installationId });
    } catch (error) {
      logger.warn({ err: error, installation: installationId }, 'could not list the repositories of an installation');
    }
  }
}
