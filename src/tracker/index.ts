import { LinearTracker } from './linear.js';
import { LocalTracker } from './local.js';
import type { Tracker } from './types.js';

export * from './types.js';

let cached: Tracker | undefined;
/** FORGE_TRACKER=linear uses Linear; anything else the local file tracker. */
export function tracker(): Tracker {
  cached ??= process.env['FORGE_TRACKER'] === 'linear' ? new LinearTracker() : new LocalTracker();
  return cached;
}
