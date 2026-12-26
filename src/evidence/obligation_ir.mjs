import crypto from 'node:crypto';

export const EVIDENCE_CLASSES = new Set(['provider', 'consumer', 'historical']);
export const FACT_KINDS = new Set([
  'parameter-serialization',
  'request-media',
  'request-body',
  'declared-status',
  'response-media',
  'response-field-flow',
  'cookie-flow',
  'identifier-selection',
  'persistent-state',
  'external-effect',
]);

export function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export function sha256(value) {
  return crypto
    .createHash('sha256')
    .update(Buffer.isBuffer(value) ? value : String(value))
    .digest('hex');
}

export function obligationDigest(obligation) {
  return sha256(stableJson(obligation));
}

export function makeObligation(input) {
  const obligation = structuredClone(input);
  if (!EVIDENCE_CLASSES.has(obligation.evidenceClass)) {
    throw new Error(`invalid evidenceClass: ${obligation.evidenceClass}`);
  }
  if (!FACT_KINDS.has(obligation.extractedFact?.kind)) {
    throw new Error(`invalid fact kind: ${obligation.extractedFact?.kind}`);
  }
  return deepFreeze(obligation);
}

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}
