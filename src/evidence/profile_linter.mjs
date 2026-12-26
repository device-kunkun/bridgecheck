import { EVIDENCE_CLASSES, FACT_KINDS, sha256 } from './obligation_ir.mjs';
import { readPointer, validIdentityRule } from './identity_rule.mjs';

const FORBIDDEN_KEYS = new Set([
  'expectedFailure',
  'expectedLabel',
  'knownBug',
  'converterName',
  'converter',
  'mutationFamily',
  'caseSpecificPredicate',
  'inlineCode',
  'eval',
  'customJavascript',
]);

const ALLOWED_EXTRACTORS = new Set([
  'oas-parameter-v1',
  'oas-request-body-v1',
  'oas-response-v1',
  'consumer-dependency-v1',
  'historical-regression-v1',
]);

const ALLOWED_COMPARATORS = new Set([
  'exact-query-multimap',
  'exact-path',
  'exact-header',
  'exact-cookie',
  'exact-media',
  'exact-bytes',
  'exact-status',
  'typed-error-branch',
  'field-flow',
  'identity-flow',
  'state-postcondition',
  'effect-postcondition',
]);

const FACT_COMPATIBLE_COMPARATORS = new Map([
  ['parameter-serialization', new Set(['exact-query-multimap', 'exact-path', 'exact-header', 'exact-cookie', 'exact-media'])],
  ['request-media', new Set(['exact-media'])],
  ['request-body', new Set(['exact-bytes', 'exact-media'])],
  ['declared-status', new Set(['exact-status', 'typed-error-branch'])],
  ['response-media', new Set(['exact-media'])],
  ['response-field-flow', new Set(['field-flow'])],
  ['cookie-flow', new Set(['exact-cookie', 'field-flow'])],
  ['identifier-selection', new Set(['identity-flow'])],
  ['persistent-state', new Set(['state-postcondition'])],
  ['external-effect', new Set(['effect-postcondition'])],
]);

const PARAM_LOCATION_COMPARATOR = new Map([
  ['query', 'exact-query-multimap'],
  ['path', 'exact-path'],
  ['header', 'exact-header'],
  ['cookie', 'exact-cookie'],
]);
const ALLOWED_INTERPRETERS = new Set([
  'mcp-semantic-v1-exact',
  'mcp-semantic-v1-operational',
]);

const ALLOWED_AVAILABILITY = new Set(['paired-observation-present-v1']);

const ALLOWED_TOP_LEVEL = new Set([
  'obligationId',
  'operationId',
  'evidenceClass',
  'provenance',
  'extractedFact',
  'directObservation',
  'autObservation',
  'comparison',
  'availability',
  'compiler',
]);

const JSON_POINTER_PATTERN = /^(?:\/(?:[^/~]|~[01])*)+$/u;

export function isValidJsonPointer(pointer) {
  return typeof pointer === 'string' && JSON_POINTER_PATTERN.test(pointer);
}

export function lintObligation(obligation) {
  const errors = [];
  if (!/^obl-[a-z0-9-]+$/.test(obligation?.obligationId ?? '')) errors.push('invalid-obligation-id');
  if (!obligation?.operationId) errors.push('missing-operation-id');
  if (!EVIDENCE_CLASSES.has(obligation?.evidenceClass)) errors.push('invalid-evidence-class');
  if (!/^[a-f0-9]{64}$/.test(obligation?.provenance?.sourceSha256 ?? '')) errors.push('missing-source-hash');
  if (!FACT_KINDS.has(obligation?.extractedFact?.kind)) errors.push('invalid-fact-kind');
  if (!ALLOWED_EXTRACTORS.has(obligation?.extractedFact?.ruleId)) errors.push('unregistered-extraction-rule');
  if (!ALLOWED_COMPARATORS.has(obligation?.comparison?.ruleId)) errors.push('unregistered-comparator-rule');
  if (
    FACT_KINDS.has(obligation?.extractedFact?.kind) &&
    ALLOWED_COMPARATORS.has(obligation?.comparison?.ruleId)
  ) {
    const allowedForFact = FACT_COMPATIBLE_COMPARATORS.get(obligation.extractedFact.kind);
    if (allowedForFact && !allowedForFact.has(obligation.comparison.ruleId)) {
      errors.push('incompatible-fact-and-comparator');
    }
    if (obligation.extractedFact.kind === 'parameter-serialization') {
      const loc = obligation.extractedFact.parameters?.in ?? obligation.comparison.parameters?.in;
      const expectedComp = PARAM_LOCATION_COMPARATOR.get(loc);
      if (expectedComp && obligation.comparison.ruleId !== expectedComp) {
        errors.push('incompatible-parameter-location-and-comparator');
      }
    }
  }
  if (obligation?.comparison?.ruleId === 'identity-flow' && !validIdentityRule(obligation.comparison.parameters)) {
    errors.push('invalid-identity-rule');
  }
  if (!ALLOWED_INTERPRETERS.has(obligation?.autObservation?.interpreterPolicyId)) {
    errors.push('unregistered-interpreter-policy');
  }
  if (!ALLOWED_AVAILABILITY.has(obligation?.availability?.ruleId)) {
    errors.push('unregistered-availability-policy');
  }
  for (const key of Object.keys(obligation ?? {})) {
    if (!ALLOWED_TOP_LEVEL.has(key)) errors.push(`unregistered-top-level-field:${key}`);
  }
  walk(obligation, (key) => {
    if (FORBIDDEN_KEYS.has(key)) errors.push(`forbidden-key:${key}`);
  });
  if (obligation?.evidenceClass === 'provider') {
    if (!obligation?.provenance?.jsonPointer) errors.push('provider-missing-json-pointer');
    else if (!isValidJsonPointer(obligation.provenance.jsonPointer)) {
      errors.push('provider-invalid-json-pointer');
    }
    if (!obligation?.directObservation?.extractorRuleId) {
      errors.push('provider-missing-direct-observation');
    }
    if (!obligation?.compiler?.version) {
      errors.push('provider-missing-compiler-metadata');
    }
  }
  if (obligation?.evidenceClass === 'consumer' && !/^[a-f0-9]{64}$/.test(obligation?.provenance?.consumerTestSha256 ?? '')) {
    errors.push('consumer-missing-test-hash');
  }
  if (
    obligation?.evidenceClass === 'historical' &&
    !(obligation?.provenance?.parentCommit && obligation?.provenance?.fixCommit && obligation?.provenance?.regressionTestPath)
  ) {
    errors.push('historical-missing-pair');
  }
  return { ok: errors.length === 0, errors: [...new Set(errors)].sort(asciiCompare) };
}

export function verifyObligationProvenance(obligation, { sourceText, document } = {}) {
  const lint = lintObligation(obligation);
  const errors = [...lint.errors];
  if (typeof sourceText === 'string') {
    const actualHash = sha256(sourceText);
    if (obligation?.provenance?.sourceSha256 !== actualHash) {
      errors.push('source-hash-mismatch');
    }
  }
  if (document && typeof document === 'object' && obligation?.evidenceClass === 'provider') {
    const ptr = obligation?.provenance?.jsonPointer;
    if (isValidJsonPointer(ptr) && readPointer(document, ptr) === undefined) {
      errors.push('provider-pointer-unresolved');
    }
  }
  return { ok: errors.length === 0, errors: [...new Set(errors)].sort(asciiCompare) };
}

export function assertLint(obligation) {
  const result = lintObligation(obligation);
  if (!result.ok) throw new Error(`obligation rejected: ${result.errors.join(', ')}`);
  return obligation;
}

function walk(value, visit) {
  if (Array.isArray(value)) return value.forEach((item) => walk(item, visit));
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    visit(key, child);
    walk(child, visit);
  }
}

function asciiCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
