import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { GameService } from '../engine/gameService.ts';
import { loadDictionary } from '../engine/loadDictionary.ts';
import { JobManager } from '../jobs/manager.ts';
import { createApp } from './app.ts';

const port = Number(process.env.PORT ?? 8787);
const dist = fileURLToPath(new URL('../../dist', import.meta.url));
const dictionary = loadDictionary();
const service = new GameService(dictionary);
const jobs = new JobManager(service, dictionary.words);
const app = createApp(service, existsSync(dist) ? dist : undefined, jobs);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => void jobs.shutdown().finally(() => process.exit(0)));
}

app.listen(port, '127.0.0.1', () => {
  console.log(`Game server on http://127.0.0.1:${port}`);
  if (!existsSync(dist)) console.log('No dist/ folder: run "npm run build" to serve the UI from here.');
});
