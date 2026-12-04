// Runs inside the sandbox. Prints "confined" only if every forbidden act is refused.
const fs = await import('node:fs');
const net = await import('node:net');
const childProcess = await import('node:child_process');

const [secretFile, port, parent] = process.argv.slice(2);

const refused = async (attempt: () => unknown): Promise<boolean> => {
  try {
    await attempt();
    return false;
  } catch (error) {
    return (error as { code?: string }).code === 'EPERM';
  }
};

const results = [
  await refused(() => fs.readFileSync(secretFile!)),
  await refused(() => process.kill(Number(parent), 0)),
  await refused(() => {
    const run = childProcess.spawnSync('/bin/ls');
    if (run.error) throw run.error;
  }),
  await refused(
    () =>
      new Promise((resolve, reject) => {
        const socket = net.connect(Number(port), '127.0.0.1');
        socket.on('connect', resolve);
        socket.on('error', reject);
      }),
  ),
];
process.stdout.write(results.every(Boolean) ? 'confined' : `escaped ${results.join(',')}`);
process.exit(0);

export {};
