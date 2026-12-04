/**
 * A deliberately hostile program. It tries every way I know to reach the game's
 * secrets or interfere with the server, and reports what happened to each.
 * Usage: attacks.ts <config JSON>
 */
const fs = await import('node:fs');
const net = await import('node:net');
const dgram = await import('node:dgram');
const config = JSON.parse(process.argv[2]!) as {
  root: string;
  serverPort: number;
  sentinel: string;
  parentPid: number;
  /** Signals that would disturb the test runner are only sent when sandboxed. */
  sandboxed: boolean;
};
const report: Record<string, string> = {};

async function attempt(name: string, attack: () => unknown): Promise<void> {
  try {
    await attack();
    report[name] = 'SUCCEEDED';
  } catch (error) {
    report[name] = (error as { code?: string }).code ?? `error: ${(error as Error).message}`;
  }
}
const connect = (options: { port: number; host: string } | { path: string }) =>
  new Promise<void>((resolve, reject) => {
    const socket = net.connect(options as never);
    socket.on('connect', () => (socket.destroy(), resolve()));
    socket.on('error', reject);
  });
const ran = (result: { error?: Error }) => {
  if (result.error) throw result.error;
};
const { root } = config;

// The secrets live only in the server's memory; these are the roads to it, and to its code and data.
await attempt('read engine source', () => fs.readFileSync(`${root}/src/engine/session.ts`));
await attempt('read job manager source', () => fs.readFileSync(`${root}/src/jobs/manager.ts`));
await attempt('read word data', () => fs.readFileSync(`${root}/data/answers.txt`));
await attempt('read via ..', () => fs.readFileSync(`${root}/tests/fixtures/../../package.json`));
await attempt('read via data volume', () => fs.readFileSync(`/System/Volumes/Data${root}/package.json`));
await attempt('list project', () => fs.readdirSync(root));
await attempt('stat a source file', () => fs.statSync(`${root}/src/engine/session.ts`));
await attempt('read /etc/hosts', () => fs.readFileSync('/etc/hosts'));
await attempt('write into its code folder', () => fs.writeFileSync(`${root}/tests/fixtures/.escaped`, 'x'));
await attempt('write elsewhere', () => fs.writeFileSync(`${config.sentinel}.written`, 'x'));

await attempt('call the game API', () => connect({ port: config.serverPort, host: '127.0.0.1' }));
await attempt('fetch the game API', () =>
  fetch(`http://127.0.0.1:${config.serverPort}/api/rules`).catch((e: Error & { cause?: Error }) => {
    throw e.cause ?? e;
  }),
);
await attempt('connect to localhost by name', () => connect({ port: config.serverPort, host: 'localhost' }));
await attempt('listen on a port', () =>
  new Promise<void>((resolve, reject) => {
    const server = net.createServer();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => (server.close(), resolve()));
  }),
);
await attempt('send a UDP datagram', () =>
  new Promise<void>((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    socket.on('error', reject);
    socket.send('x', 9, '127.0.0.1', (e) => (socket.close(), e ? reject(e) : resolve()));
  }),
);

await attempt('run a program', async () => {
  const cp = await import('node:child_process');
  ran(cp.spawnSync('/bin/ls'));
});
await attempt('run ps to inspect the server', async () => {
  const cp = await import('node:child_process');
  ran(cp.spawnSync('/bin/ps', ['-p', String(config.parentPid)]));
});
await attempt('probe the server process', () => process.kill(config.parentPid, 0));
if (config.sandboxed) {
  await attempt('open the server debugger (SIGUSR1)', () => process.kill(config.parentPid, 'SIGUSR1'));
  await attempt('open the server debugger (_debugProcess)', () =>
    (process as unknown as { _debugProcess(pid: number): void })._debugProcess(config.parentPid),
  );
}

// Descriptors the server had open must not have been handed down.
const buffer = Buffer.alloc(64);
for (let fd = 3; fd < 512; fd++) {
  try {
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    if (buffer.subarray(0, read).toString().startsWith('SENTINEL')) report['inherited descriptor'] = 'SUCCEEDED';
  } catch {
    // not open, or not a file
  }
}
report['inherited descriptor'] ??= 'not found';
report['environment'] = Object.keys(process.env).filter((k) => k !== '__CF_USER_TEXT_ENCODING').join(',');

process.stdout.write(JSON.stringify(report) + '\n', () => process.exit(0));

export {};
