/** What the bot sends to the sandbox: a commit's tarball (base64) and the files the change leaves in it. */
export interface SandboxRequest {
  archive: string;
  files: Array<{ path: string; content: string }>;
}

/** Why a lockfile next to a changed package.json was not regenerated. */
export type LockProblem = 'unsupported' | 'failed';

export interface SandboxCheck {
  name: string;
  ok: boolean;
  seconds: number;
  /** The end of what it printed. */
  output: string;
}

/**
 * The answer, one JSON object per line. `lockfiles` always comes before any code of the repository runs,
 * so that code cannot change what the bot commits; `alive` only keeps the connection open.
 */
export type SandboxEvent =
  | { event: 'alive' }
  | { event: 'lockfiles'; files: Array<{ path: string; content: string }>; problem: LockProblem | null; detail: string }
  | ({ event: 'check' } & SandboxCheck)
  | { event: 'end' };

/** Name of the check that installs the dependencies; when it fails the others do not run. */
export const INSTALL_CHECK = 'install';
