import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { INSTALL_COMMAND, LOCK_COMMAND, type Lockfile, type Step, checkScripts, lockfileFor, pinnedBun } from '@/sandbox/plan';
import { INSTALL_CHECK, type LockProblem, type SandboxEvent, type SandboxRequest } from '@/sandbox/protocol';

/**
 * The sandbox: a container of its own that applies one change to a copy of a repository, regenerates its
 * lockfiles and runs its checks, then exits. Compose starts it again with empty folders, so nothing one
 * job leaves behind (files, processes) reaches the next. The code it runs is untrusted: the container has
 * no secrets, no capabilities, a read-only image, and no network but the proxy (src/sandbox/proxy.ts).
 */
const WORK = process.env.SANDBOX_WORK_DIR ?? '/work';
const PORT = Number(process.env.SANDBOX_PORT ?? 8080);
const MAX_BODY_BYTES = 100 * 1024 * 1024;
const STEP_MS = 5 * 60_000;
/** The container never outlives this, whatever the repository's code does. */
const JOB_MS = 15 * 60_000;
const OUTPUT_CHARS = 3_000;

const repo = join(WORK, 'repo');
const home = join(WORK, 'home');
const tools = join(WORK, 'tools');

function environment(): NodeJS.ProcessEnv {
  const { PATH = '', HTTPS_PROXY = '' } = process.env;
  return {
    PATH: `${join(tools, 'node_modules', '.bin')}:${PATH}`,
    HOME: home,
    TMPDIR: join(WORK, 'tmp'),
    CI: 'true',
    LANG: 'C.UTF-8',
    NO_COLOR: '1',
    npm_config_update_notifier: 'false',
    ...(HTTPS_PROXY ? { HTTP_PROXY: HTTPS_PROXY, HTTPS_PROXY, http_proxy: HTTPS_PROXY, https_proxy: HTTPS_PROXY } : {}),
  };
}

/** Terminal colours and other control characters: the output ends in a pull request. */
// eslint-disable-next-line no-control-regex
const CONTROL = /\u001b\[[0-9;?]*[ -/]*[@-~]|[\u0000-\u0008\u000b-\u001f\u007f]/g;

function run({ binary, args }: Step, cwd: string, stdin?: Buffer): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(binary, args, { cwd, env: environment(), stdio: [stdin ? 'pipe' : 'ignore', 'pipe', 'pipe'], detached: true });
    let output = '';
    const keep = (chunk: Buffer): void => {
      output = (output + chunk.toString('utf8')).slice(-4 * OUTPUT_CHARS);
    };
    const kill = (): void => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    };
    const finish = (ok: boolean, note = ''): void => {
      clearTimeout(timer);
      kill();
      resolve({ ok, output: `${output}${note}`.replace(CONTROL, '').trim().slice(-OUTPUT_CHARS) });
    };
    const timer = setTimeout(() => finish(false, `\nstopped after ${STEP_MS / 1000} s`), STEP_MS);
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    child.on('error', (error) => finish(false, `\n${error.message}`));
    // On `exit`, not `close`: helpers left running would hold the pipes open.
    child.on('exit', (code) => setTimeout(() => finish(code === 0), 50));
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(stdin);
  });
}

const text = (path: string): Promise<string | null> => readFile(join(repo, path), 'utf8').catch(() => null);

async function pinBun(): Promise<string> {
  const folder = '.github/workflows';
  const names = await readdir(join(repo, folder)).catch((): string[] => []);
  const workflows = await Promise.all(names.filter((name) => /\.ya?ml$/.test(name)).map((name) => text(`${folder}/${name}`)));
  const version = pinnedBun({
    manifest: await text('package.json'),
    versionFile: await text('.bun-version'),
    workflows: workflows.filter((workflow) => workflow !== null),
  });
  if (!version) return '';
  await mkdir(tools, { recursive: true });
  const installed = await run({ binary: 'npm', args: ['install', '--prefix', tools, '--no-audit', '--no-fund', `bun@${version}`] }, WORK);
  return installed.ok ? '' : installed.output;
}

async function regenerate(locks: Lockfile[]): Promise<{ files: SandboxRequest['files']; problem: LockProblem | null; detail: string }> {
  const files: SandboxRequest['files'] = [];
  for (const lock of locks) {
    if (!lock.manager) return { files: [], problem: 'unsupported', detail: lock.path };
    const before = await text(lock.path);
    const result = await run(LOCK_COMMAND[lock.manager], join(repo, lock.directory));
    const after = await text(lock.path);
    if (!result.ok || after === null) return { files: [], problem: 'failed', detail: result.output };
    if (after !== before) files.push({ path: lock.path, content: after });
  }
  return { files, problem: null, detail: '' };
}

async function work(request: SandboxRequest, send: (event: SandboxEvent) => void): Promise<void> {
  for (const folder of [repo, home, join(WORK, 'tmp')]) await mkdir(folder, { recursive: true });
  const unpacked = await run({ binary: 'tar', args: ['-xzf', '-', '--strip-components=1', '--no-same-owner', '-C', repo] }, WORK, Buffer.from(request.archive, 'base64'));
  if (!unpacked.ok) throw new Error(`could not unpack the repository: ${unpacked.output}`);
  for (const file of request.files) {
    await mkdir(dirname(join(repo, file.path)), { recursive: true });
    await writeFile(join(repo, file.path), file.content);
  }

  const exists = (path: string): boolean => existsSync(join(repo, path));
  const manifests = request.files.map((file) => file.path).filter((path) => /(^|\/)package\.json$/.test(path));
  const locks = new Map<string, Lockfile>();
  for (const manifest of manifests) {
    const lock = lockfileFor(manifest, exists);
    if (lock) locks.set(lock.path, lock);
  }
  const root = exists('package.json') ? lockfileFor('package.json', exists) : null;
  const usesBun = [root, ...locks.values()].some((lock) => lock?.manager === 'bun');
  const pinProblem = usesBun ? await pinBun() : '';
  const regenerated = pinProblem ? { files: [], problem: 'failed' as const, detail: pinProblem } : await regenerate([...locks.values()]);
  send({ event: 'lockfiles', ...regenerated });

  // From here on the repository's own code runs.
  if (!root?.manager) return;
  const check = async (name: string, step: Step): Promise<boolean> => {
    const started = Date.now();
    const result = await run(step, repo);
    send({ event: 'check', name, ok: result.ok, seconds: Math.round((Date.now() - started) / 1000), output: result.output });
    return result.ok;
  };
  if (!(await check(INSTALL_CHECK, INSTALL_COMMAND[root.manager]))) return;
  for (const name of checkScripts((await text('package.json')) ?? '')) await check(name, { binary: root.manager, args: ['run', name] });
}

async function readRequest(request: IncomingMessage): Promise<SandboxRequest> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new Error('the request is too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as SandboxRequest;
}

let busy = false;

async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method !== 'POST' || request.url !== '/run') {
    response.writeHead(request.url === '/health' ? 200 : 404).end();
    return;
  }
  if (busy) {
    request.resume();
    response.writeHead(503).end();
    return;
  }
  busy = true;
  setTimeout(() => process.exit(1), JOB_MS);
  response.on('close', () => process.exit(0));
  const send = (event: SandboxEvent): void => void response.write(`${JSON.stringify(event)}\n`);
  try {
    const job = await readRequest(request);
    response.writeHead(200, { 'content-type': 'application/x-ndjson' });
    send({ event: 'alive' });
    setInterval(() => send({ event: 'alive' }), 15_000);
    await work(job, send);
    send({ event: 'end' });
  } catch (error) {
    console.error('the job failed:', error);
    if (!response.headersSent) response.writeHead(400);
  }
  response.end();
}

createServer((request, response) => void handle(request, response)).listen(PORT, () => console.log(`sandbox ready on port ${PORT}`));
process.on('SIGTERM', () => process.exit(0));
