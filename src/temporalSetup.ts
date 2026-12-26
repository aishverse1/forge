import { Connection } from '@temporalio/client';
import { ALL } from './searchAttributes.js';

/** temporal.api.enums.v1.IndexedValueType.INDEXED_VALUE_TYPE_KEYWORD (the proto package is CommonJS-only) */
const KEYWORD = 2;

/**
 * Registers forge's search attributes on the namespace if they are missing. Called by the
 * worker at start-up; workflows upsert them, which fails if they were never registered.
 */
export async function ensureSearchAttributes(address: string, namespace: string): Promise<void> {
  const conn = await Connection.connect({ address });
  try {
    const have = await conn.operatorService.listSearchAttributes({ namespace });
    const existing = new Set([...Object.keys(have.customAttributes ?? {}), ...Object.keys(have.systemAttributes ?? {})]);
    const missing = ALL.filter((k) => !existing.has(k.name));
    if (!missing.length) return;
    await conn.operatorService.addSearchAttributes({
      namespace,
      searchAttributes: Object.fromEntries(missing.map((k) => [k.name, KEYWORD])),
    });
    // the server applies them asynchronously; wait until they are visible
    for (let i = 0; i < 50; i++) {
      const now = await conn.operatorService.listSearchAttributes({ namespace });
      if (missing.every((k) => k.name in (now.customAttributes ?? {}))) return;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error('search attributes were not registered in time');
  } finally {
    await conn.close();
  }
}
