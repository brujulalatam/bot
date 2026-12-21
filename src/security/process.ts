import { spawn } from 'node:child_process';

export interface ToolCommand {
  binary: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  /** Extra environment for this tool. Nothing else of the worker's environment is passed on. */
  env?: Record<string, string>;
  /** Most bytes of stdout kept; the process is killed past it. */
  maxOutputBytes?: number;
}

export interface ToolOutput {
  stdout: string;
  stderr: string;
  code: number | null;
}

/** The binary is not installed (development machines, or an image without the scanners). */
export class ToolUnavailableError extends Error {
  constructor(binary: string) {
    super(`${binary} is not installed`);
    this.name = 'ToolUnavailableError';
  }
}

/** The tool ran past its time limit and was killed. */
export class ToolTimeoutError extends Error {
  constructor(binary: string, timeoutMs: number) {
    super(`${binary} did not finish in ${Math.round(timeoutMs / 1000)} s`);
    this.name = 'ToolTimeoutError';
  }
}

export type ToolRunner = (command: ToolCommand) => Promise<ToolOutput>;

const DEFAULT_MAX_OUTPUT = 32 * 1024 * 1024;
const MAX_STDERR = 64 * 1024;

/**
 * The environment a scanner gets: a path to find binaries and its own home and temp folders. The
 * worker's secrets (GitHub App key, Anthropic key, Stellar secret, backend token) never reach a
 * process that reads untrusted code.
 */
export function scannerEnv(home: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    TMPDIR: home,
    XDG_CACHE_HOME: `${home}/.cache`,
    XDG_CONFIG_HOME: `${home}/.config`,
    LANG: 'C.UTF-8',
    NO_COLOR: '1',
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...extra,
  };
}

/** A proxy nothing listens on. */
const DEAD_PROXY = 'http://127.0.0.1:9';

/**
 * The environment of a tool that must work offline: `scannerEnv` plus a proxy nothing listens on, so a
 * tool that tries to reach a host a pull request names (a Terraform registry, a chart repository…)
 * fails at once instead of making the worker send the request. Only loopback, where nothing of the
 * worker listens, is reached directly. OSV-Scanner and GuardDog, which need the network, do not get it.
 */
export function offlineEnv(home: string): Record<string, string> {
  return scannerEnv(home, {
    HTTP_PROXY: DEAD_PROXY,
    HTTPS_PROXY: DEAD_PROXY,
    ALL_PROXY: DEAD_PROXY,
    http_proxy: DEAD_PROXY,
    https_proxy: DEAD_PROXY,
    all_proxy: DEAD_PROXY,
    NO_PROXY: '',
    no_proxy: '',
  });
}

/** Process groups exist on POSIX only; on Windows (development) only the tool itself is killed. */
const OWN_GROUP = process.platform !== 'win32';

/**
 * Runs a scanner with a timeout and an output cap. The tool runs in its own process group, and when
 * either limit is hit the whole group is killed and the promise settles at once: helpers the tool
 * started cannot keep the job waiting by holding its output pipes open.
 */
export const runTool: ToolRunner = (command) =>
  new Promise((resolve, reject) => {
    const maxOutput = command.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
    const child = spawn(command.binary, command.args, {
      cwd: command.cwd,
      env: command.env ?? scannerEnv(command.cwd),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: OWN_GROUP,
    });
    const out: Buffer[] = [];
    let outBytes = 0;
    let stderr = '';
    let settled = false;

    const killGroup = (): void => {
      try {
        if (OWN_GROUP && child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // Already gone.
      }
    };
    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      finish();
    };
    /** Stops the tool and everything it started, then fails the run. */
    const abort = (error: Error): void => {
      killGroup();
      child.stdout.destroy();
      child.stderr.destroy();
      settle(() => reject(error));
    };

    const timer = setTimeout(() => abort(new ToolTimeoutError(command.binary, command.timeoutMs)), command.timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      outBytes += chunk.length;
      if (outBytes > maxOutput) {
        abort(new Error(`${command.binary} wrote more than ${maxOutput} bytes`));
        return;
      }
      out.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_STDERR) stderr += chunk.toString('utf8');
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      settle(() => reject(error.code === 'ENOENT' ? new ToolUnavailableError(command.binary) : error));
    });
    // Helpers left running after the tool exited have nothing more to do, and they would keep the
    // pipes (and so 'close') open. What they already wrote stays readable.
    child.on('exit', killGroup);
    child.on('close', (code) => {
      settle(() => resolve({ stdout: Buffer.concat(out).toString('utf8'), stderr: stderr.slice(0, MAX_STDERR), code }));
    });
  });
