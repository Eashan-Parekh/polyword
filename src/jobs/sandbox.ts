/**
 * Starts a process that is confined by the operating system.
 *
 * Layer 1 (the boundary): a macOS Seatbelt profile, deny by default. The kernel
 *   refuses file access outside the worker's code, all networking, signalling
 *   other processes, and starting processes, whatever the JavaScript does.
 * Layer 2 (defence in depth): Node's permission model, a heap limit, an empty
 *   environment, and no inherited descriptors beyond stdin, stdout and stderr.
 *
 * There is no unsandboxed fallback.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
const dir = (relative: string) => realpathSync(fileURLToPath(new URL(relative, import.meta.url)));

export interface WorkerProgram {
  entry: string;
  /** The only directories (besides system libraries) the process may read. */
  codeDirs: string[];
  /** Command line arguments. Never anything sensitive: the process can read them. */
  args?: string[];
}

export const solverProgram = (): WorkerProgram => ({
  entry: dir('../solver/worker/main.ts'),
  codeDirs: [dir('../solver'), dir('../shared')],
});

function profile(codeDirs: number): string {
  const code = Array.from({ length: codeDirs }, (_, i) => `(subpath (param "CODE${i}"))`).join(' ');
  const ancestors = Array.from({ length: codeDirs }, (_, i) => `(path-ancestors (param "CODE${i}"))`).join(' ');
  return `(version 1)
(deny default)
(allow process-exec (literal (param "NODE")))
(allow file-read-metadata (literal "/") (literal "/usr") (literal "/usr/local") (literal "/usr/local/bin")
  (literal "/private") (subpath "/usr/lib") (subpath "/System/Library") ${code} ${ancestors})
(allow file-read* (literal "/") (literal (param "NODE")) (subpath "/usr/lib") (subpath "/System/Library")
  (literal "/dev/null") (literal "/dev/urandom") (literal "/dev/random") ${code})
(allow sysctl-read (sysctl-name-prefix "hw.") (sysctl-name "kern.osrelease") (sysctl-name "kern.ostype")
  (sysctl-name "kern.version") (sysctl-name "kern.hostname") (sysctl-name "kern.osversion")
  (sysctl-name "kern.maxfilesperproc") (sysctl-name "kern.usrstack64") (sysctl-name "kern.osproductversion"))
`;
}

export function spawnSandboxed(
  program: WorkerProgram,
  options: { heapMb?: number; args?: string[]; permissionModel?: boolean } = {},
): ChildProcessWithoutNullStreams {
  const { heapMb = 192, args = [], permissionModel = true } = options;
  const node = realpathSync(process.execPath);
  const sandboxArgs = ['-D', `NODE=${node}`];
  program.codeDirs.forEach((path, i) => sandboxArgs.push('-D', `CODE${i}=${path}`));
  const nodeArgs = [`--max-old-space-size=${heapMb}`, '--disable-sigusr1', '--disable-warning=ExperimentalWarning'];
  if (permissionModel) nodeArgs.push('--permission', ...program.codeDirs.map((path) => `--allow-fs-read=${path}`));

  return spawn(SANDBOX_EXEC, [...sandboxArgs, '-p', profile(program.codeDirs.length), node, ...nodeArgs, program.entry, ...(program.args ?? []), ...args], {
    cwd: program.codeDirs[0],
    env: {},
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

export interface IsolationStatus {
  available: boolean;
  reason: string | null;
}

let checked: Promise<IsolationStatus> | null = null;

/**
 * Proves, once per server run, that the sandbox is really enforcing: a probe
 * tries the forbidden things with the permission model off, so that only the
 * kernel stands in its way.
 */
export function checkIsolation(): Promise<IsolationStatus> {
  return (checked ??= runCanary());
}

async function runCanary(): Promise<IsolationStatus> {
  const unavailable = (reason: string): IsolationStatus => ({ available: false, reason });
  if (process.platform !== 'darwin' || !existsSync(SANDBOX_EXEC)) {
    return unavailable('Solver jobs need the macOS sandbox; none is available here.');
  }
  const listener = createServer((socket) => socket.destroy());
  await new Promise<void>((done) => listener.listen(0, '127.0.0.1', done));
  try {
    const canary = dir('./canary');
    const child = spawnSandboxed(
      { entry: `${canary}/probe.ts`, codeDirs: [canary] },
      {
        permissionModel: false,
        args: [fileURLToPath(import.meta.url), String((listener.address() as AddressInfo).port), String(process.pid)],
      },
    );
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.resume();
    const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
    const code = await new Promise<number | null>((done) => {
      child.on('error', () => done(null));
      child.on('close', done);
    });
    clearTimeout(timer);
    return code === 0 && output.trim() === 'confined'
      ? { available: true, reason: null }
      : unavailable('The sandbox self-test failed, so solver jobs are disabled.');
  } catch {
    return unavailable('The sandbox could not be started, so solver jobs are disabled.');
  } finally {
    listener.close();
  }
}
