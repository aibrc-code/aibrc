import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AGENT_KEY_RULES_DIGEST } from './engine/agent-key-snapshot.js';

const DELIVERY_RULES = '1289c1323dc05147509293503bca83066d509296ab729bab9bc19afb2235b5af';
const height = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 2 && n < 500_000_000;
const hex = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s);

export interface RuleSchedule {
  readonly activationRecordSha256: string;
  readonly deliveryActivationHeight: number;
  readonly agentKey: Readonly<{ activationHeight: number; protocolManifestSha256: string }>;
}

/** The base digest and the record digest are independently pinned by the release. */
export function readSchedule(file: string, network: string, base: unknown, expected: unknown): RuleSchedule {
  try {
    const bytes = readFileSync(file);
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (!hex(base) || !hex(expected) || digest !== expected || !['mainnet', 'regtest'].includes(network)) throw Error();
    const { k1, k9 } = JSON.parse(bytes.toString('utf8'));
    if (!height(k1) || !height(k9)) throw Error();
    const canonical = JSON.stringify({
      network, k1, k9, protocolManifestSha256: base,
      agentKeyRulesSha256: AGENT_KEY_RULES_DIGEST, deliveryRulesSha256: DELIVERY_RULES,
    }) + '\n';
    if (!bytes.equals(Buffer.from(canonical))) throw Error();
    return Object.freeze({
      activationRecordSha256: digest,
      deliveryActivationHeight: k9,
      agentKey: Object.freeze({ activationHeight: k1, protocolManifestSha256: digest }),
    });
  } catch {
    throw new Error('ACTIVATION_RECORD_INVALID');
  }
}
