import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Secrets (LINEAR_API_KEY) live in a local, git-ignored .env file. Test and demo workers
// set FORGE_NO_DOTENV=1 so they can never reach the real Linear or GitHub.
if (process.env['FORGE_NO_DOTENV'] !== '1' && existsSync('.env')) process.loadEnvFile('.env');
import { NativeConnection, Worker } from '@temporalio/worker';
import * as activities from './activities/index.js';
import { TASK_QUEUE, TEMPORAL_ADDRESS, TEMPORAL_NAMESPACE } from './config.js';
import { ensureSearchAttributes } from './temporalSetup.js';

await ensureSearchAttributes(TEMPORAL_ADDRESS, TEMPORAL_NAMESPACE);
const connection = await NativeConnection.connect({ address: TEMPORAL_ADDRESS });
const worker = await Worker.create({
  connection,
  namespace: TEMPORAL_NAMESPACE,
  taskQueue: TASK_QUEUE,
  workflowsPath: fileURLToPath(new URL('./workflows/index.ts', import.meta.url)),
  activities,
});
console.log(`[forge worker ${process.pid}] polling "${TASK_QUEUE}" on ${TEMPORAL_ADDRESS}`);
await worker.run();
