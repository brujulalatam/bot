import type { Logger } from '@/core/logger';
import { isLockfileOf } from '@/sandbox/plan';
import type { LockProblem, SandboxCheck, SandboxEvent, SandboxRequest } from '@/sandbox/protocol';

export interface SandboxReport {
  /** The lockfiles to commit with the change. */
  lockfiles: SandboxRequest['files'];
  lockProblem: LockProblem | null;
  lockDetail: string;
  checks: SandboxCheck[];
  /** False when the run stopped before its end (out of time or memory). */
  complete: boolean;
}

/** Runs a change apart from the worker. Null: there was no sandbox to run it in. */
export interface ChangeSandbox {
  run(archive: Buffer, files: SandboxRequest['files']): Promise<SandboxReport | null>;
}

/** Bigger repositories are not sent. */
export const MAX_ARCHIVE_BYTES = 60 * 1024 * 1024;
const MAX_ANSWER_CHARS = 40 * 1024 * 1024;
const RETRY_MS = 3_000;
/** Between jobs the sandbox restarts; for longer than this it is down. */
const DOWN_MS = 45_000;
/** How long to wait for another job's run. */
const BUSY_MS = 10 * 60_000;
const RUN_MS = 16 * 60_000;

function parseEvent(line: string): SandboxEvent | null {
  try {
    const event = JSON.parse(line) as SandboxEvent | null;
    return event && typeof event === 'object' && typeof event.event === 'string' ? event : null;
  } catch {
    return null;
  }
}

/**
 * Sends one change to the sandbox and reads its answer. The answer is untrusted, as the code that ran
 * there is: only the first `lockfiles` event counts (it comes before the repository's scripts run), and only for the
 * lockfiles that belong to the change.
 */
export class HttpSandbox implements ChangeSandbox {
  constructor(
    private readonly url: string,
    private readonly logger: Logger,
    private readonly retryMs = RETRY_MS,
    private readonly downMs = DOWN_MS,
  ) {}

  async run(archive: Buffer, files: SandboxRequest['files']): Promise<SandboxReport | null> {
    if (archive.length > MAX_ARCHIVE_BYTES) {
      this.logger.warn({ bytes: archive.length }, 'the repository is too large for the sandbox');
      return null;
    }
    const body = JSON.stringify({ archive: archive.toString('base64'), files } satisfies SandboxRequest);
    const response = await this.connect(body);
    if (!response?.body) return null;
    return this.read(response.body, files.map((file) => file.path));
  }

  private async connect(body: string): Promise<Response | null> {
    const started = Date.now();
    let downSince: number | null = null;
    for (;;) {
      try {
        const response = await fetch(new URL('/run', this.url), {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(RUN_MS),
        });
        if (response.ok) return response;
        if (response.status !== 503) {
          this.logger.warn({ status: response.status }, 'the sandbox refused the change');
          return null;
        }
        downSince = null;
      } catch (error) {
        downSince ??= Date.now();
        if (Date.now() - downSince >= this.downMs) {
          this.logger.warn({ err: error }, 'the sandbox does not answer');
          return null;
        }
      }
      if (Date.now() - started >= BUSY_MS) {
        this.logger.warn('the sandbox stayed busy');
        return null;
      }
      await new Promise((resolve) => setTimeout(resolve, this.retryMs));
    }
  }

  private async read(stream: ReadableStream<Uint8Array>, changed: string[]): Promise<SandboxReport> {
    const report: SandboxReport = { lockfiles: [], lockProblem: 'failed', lockDetail: '', checks: [], complete: false };
    let locked = false;
    const take = (event: SandboxEvent | null): void => {
      if (event?.event === 'lockfiles' && !locked) {
        locked = true;
        const valid = event.files.every((file) => typeof file.content === 'string' && !file.content.includes('\0') && isLockfileOf(file.path, changed));
        report.lockfiles = valid ? event.files : [];
        report.lockProblem = valid ? event.problem : 'failed';
        report.lockDetail = String(event.detail ?? '');
      } else if (event?.event === 'check' && report.checks.length < 10) {
        report.checks.push({ name: String(event.name), ok: event.ok === true, seconds: Number(event.seconds) || 0, output: String(event.output ?? '') });
      } else if (event?.event === 'end') report.complete = locked;
    };
    let pending = '';
    let received = 0;
    try {
      const decoder = new TextDecoder();
      for await (const chunk of stream) {
        received += chunk.length;
        if (received > MAX_ANSWER_CHARS) throw new Error('the sandbox answered too much');
        pending += decoder.decode(chunk, { stream: true });
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) take(parseEvent(line));
      }
    } catch (error) {
      this.logger.warn({ err: error }, 'the sandbox stopped before the end');
    }
    return report;
  }
}
