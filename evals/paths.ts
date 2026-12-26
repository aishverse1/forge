import { homedir } from 'node:os';
import path from 'node:path';

export const WORK = process.env['FORGE_EVAL_WORK'] ?? path.join(homedir(), '.forge', 'eval-work');
export const RESULTS = path.join(WORK, 'results.jsonl');
