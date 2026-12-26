import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { z } from 'zod';

const HostPort = z.string().regex(/^[a-z0-9.-]+:\d{1,5}$/, 'expected host:port, lowercase');
const Cidr = z.string().regex(/^\d{1,3}(\.\d{1,3}){3}\/\d{1,2}$/, 'expected an IPv4 CIDR');

export const NetworkPolicy = z.object({
  version: z.literal(1),
  default: z.literal('deny'),
  ingress: z.literal('none'),
  alwaysBlock: z.array(Cidr).min(1),
  stages: z.record(z.string(), z.object({ description: z.string().optional(), egress: z.array(HostPort) })),
}).strict();
export type NetworkPolicy = z.infer<typeof NetworkPolicy>;

export const DEFAULT_POLICY_PATH = fileURLToPath(new URL('../../forge-network-policy.yml', import.meta.url));

/** Loads and validates the policy. A malformed policy is an error, never "allow all". */
export async function loadPolicy(path = process.env['FORGE_NETWORK_POLICY'] ?? DEFAULT_POLICY_PATH): Promise<NetworkPolicy> {
  return NetworkPolicy.parse(parse(await readFile(path, 'utf8')));
}

export function egressFor(policy: NetworkPolicy, stage: string): string[] {
  const s = policy.stages[stage];
  if (!s) throw new Error(`network policy has no stage "${stage}"`);
  return s.egress;
}
