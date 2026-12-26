import { identityValue, readPointer, validIdentityRule } from '../evidence/identity_rule.mjs';

export function parsePathSegments(rawPath) {
  if (typeof rawPath !== 'string') return undefined;
  const pathname = rawPath.startsWith('//')
    ? rawPath.split(/[?#]/, 1)[0]
    : new URL(rawPath, 'http://bridgecheck.invalid').pathname;
  return pathname
    .split('/')
    .slice(1)
    .map((part) => {
      let text = part;
      try {
        text = decodeURIComponent(part);
      } catch {
        /* Preserve malformed encoding as an opaque segment. */
      }
      const value = Number(text);
      return Number.isSafeInteger(value) && String(value) === text ? value : text;
    });
}

export function normalizeIdentityObservation(observation) {
  if (!observation || typeof observation !== 'object') return observation;
  const copy = structuredClone(observation);
  const duplicateKeys = [];
  const pathConflicts = [];
  const bodyConflicts = [];

  if (Array.isArray(copy.steps)) {
    const stepMap = {};
    for (const step of copy.steps) {
      const key = step?.stepId ?? step?.operationId ?? step?.key;
      if (!key) continue;
      if (Object.hasOwn(stepMap, key)) {
        // Never silently overwrite an earlier step; record the duplicate key conflict.
        duplicateKeys.push(key);
        continue;
      }
      stepMap[key] = step;
    }
    copy.steps = stepMap;
  }

  if (copy.steps && typeof copy.steps === 'object') {
    for (const [stepKey, step] of Object.entries(copy.steps)) {
      if (!step || typeof step !== 'object') continue;
      const rawPath = step.request?.path ?? step.path;
      if (typeof rawPath === 'string') {
        const computed = parsePathSegments(rawPath);
        if (
          Array.isArray(step.pathSegments) &&
          JSON.stringify(step.pathSegments) !== JSON.stringify(computed)
        ) {
          pathConflicts.push({
            stepKey,
            declared: step.pathSegments,
            computed,
            rawPath,
          });
        }
        // Always derive pathSegments from raw request.path / path so stale fields cannot mask real paths.
        step.pathSegments = computed;
      }
      if (step.response?.body !== undefined) {
        if (
          step.body !== undefined &&
          JSON.stringify(step.body) !== JSON.stringify(step.response.body)
        ) {
          bodyConflicts.push({
            stepKey,
            topLevelBody: step.body,
            responseBody: step.response.body,
          });
        }
        // Always prefer authoritative response.body over a conflicting top-level body.
        step.body = step.response.body;
      }
    }
  }

  Object.defineProperty(copy, '__bridgecheckMeta', {
    value: { duplicateKeys, pathConflicts, bodyConflicts },
    enumerable: false,
  });
  return copy;
}

function checkArm(observation, { binding, uses }) {
  const findings = [];
  const meta = observation?.__bridgecheckMeta;
  if (meta?.duplicateKeys?.length) {
    for (const key of meta.duplicateKeys) {
      findings.push({ pointer: `/steps/${key}`, role: 'workflow', reason: 'duplicate-identity-step', stepKey: key });
    }
  }
  if (meta?.pathConflicts?.length) {
    for (const conflict of meta.pathConflicts) {
      findings.push({
        pointer: `/steps/${conflict.stepKey}/pathSegments`,
        role: 'follow-up',
        reason: 'stale-path-segments-conflict',
        expected: conflict.computed,
        actual: conflict.declared,
      });
    }
  }
  if (meta?.bodyConflicts?.length) {
    for (const conflict of meta.bodyConflicts) {
      findings.push({
        pointer: `/steps/${conflict.stepKey}/body`,
        role: 'read-back',
        reason: 'stale-body-conflict',
        expected: conflict.responseBody,
        actual: conflict.topLevelBody,
      });
    }
  }

  const actual = readPointer(observation, binding.pointer);
  const id = identityValue(actual, binding.format);
  if (actual === undefined) {
    findings.push({ pointer: binding.pointer, role: 'binding', reason: 'observation-unavailable' });
    return findings;
  }
  if (id === undefined) {
    findings.push({
      pointer: binding.pointer,
      role: 'binding',
      reason: 'invalid-identifier',
      format: binding.format,
      actual,
    });
    return findings;
  }

  for (const { pointer, role } of uses) {
    const observed = readPointer(observation, pointer);
    if (observed === undefined) {
      findings.push({ pointer, role, reason: 'observation-unavailable' });
    } else if (identityValue(observed, binding.format) !== id) {
      findings.push({ pointer, role, reason: 'identifier-mismatch', expected: actual, actual: observed });
    }
  }
  return findings;
}

export function validateIdentityFlow(parameters, direct, aut) {
  return validateEvidence(parameters, direct, aut, true);
}

export function validatePartialIdentityFlow(parameters, direct, aut) {
  return validateEvidence(parameters, direct, aut, false);
}

function validateEvidence(parameters, direct, aut, requireReadback) {
  if (!validIdentityRule(parameters, { requireReadback })) {
    return {
      judgment: 'unresolved',
      finding: { dimension: 'identity-flow', reason: 'invalid-identity-rule' },
      findings: [],
    };
  }

  const normDirect = normalizeIdentityObservation(direct);
  const normAut = normalizeIdentityObservation(aut);

  const directFindings = checkArm(normDirect, parameters);
  if (directFindings.length) {
    const invalid = directFindings.find(({ reason }) => reason !== 'observation-unavailable');
    return {
      judgment: invalid ? 'invalid-baseline' : 'unresolved',
      finding: { dimension: 'identity-flow', arm: 'direct', ...(invalid ?? directFindings[0]) },
      findings: directFindings,
    };
  }

  const findings = checkArm(normAut, parameters);
  if (!findings.length) {
    if (requireReadback) return { judgment: 'pass', finding: null, findings };
    const reason = parameters.uses.some(({ role }) => role === 'read-back')
      ? 'consumer-request-use-evidence-missing'
      : 'consumer-read-back-evidence-missing';
    return { judgment: 'unresolved', finding: { dimension: 'identity-flow', reason }, findings };
  }

  const missing = findings.find(({ reason }) => reason === 'observation-unavailable');
  const divergence = findings.find(({ reason }) => reason !== 'observation-unavailable');
  if (missing) {
    return {
      judgment: 'unresolved',
      finding: { dimension: 'identity-flow', arm: 'aut', ...missing },
      findings,
    };
  }
  return {
    judgment: 'divergent',
    finding: { dimension: 'identity-flow', arm: 'aut', ...divergence },
    findings,
  };
}
