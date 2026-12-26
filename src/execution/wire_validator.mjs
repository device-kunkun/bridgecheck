import { interpretMcp } from '../evidence/mcp_interpreter.mjs';
import { lintObligation } from '../evidence/profile_linter.mjs';
import { validateIdentityFlow } from './identity_flow.mjs';

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function asciiCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function validateWire(obligation, expected, captured) {
  const rule = obligation.comparison.ruleId;
  if (rule === 'exact-query-multimap') {
    return verdict(multimap(expected?.query), multimap(captured?.query), 'request.query');
  }
  if (rule === 'exact-path') {
    return verdict(normalizePath(expected?.path), normalizePath(captured?.path), 'request.path');
  }
  if (rule === 'exact-header') {
    const headerName = obligation.comparison.parameters?.name;
    return verdict(
      readHeaderValue(expected?.headers, headerName),
      readHeaderValue(captured?.headers, headerName),
      `request.header:${headerName ?? 'unknown'}`,
    );
  }
  if (rule === 'exact-cookie') {
    const cookieName = obligation.comparison.parameters?.name;
    const expCookie = readCookieStrict(expected, cookieName);
    const capCookie = readCookieStrict(captured, cookieName);
    if (expCookie.conflict) {
      return {
        judgment: 'invalid-baseline',
        finding: { dimension: `request.cookie:${cookieName ?? 'unknown'}`, reason: 'cookie-source-conflict', ...expCookie.conflict },
      };
    }
    if (capCookie.conflict) {
      return {
        judgment: 'divergent',
        finding: { dimension: `request.cookie:${cookieName ?? 'unknown'}`, reason: 'cookie-source-conflict', ...capCookie.conflict },
      };
    }
    return verdict(expCookie.value, capCookie.value, `request.cookie:${cookieName ?? 'unknown'}`);
  }
  if (rule === 'exact-media') {
    return verdict(normalizeMedia(expected?.mediaType), normalizeMedia(captured?.mediaType), 'request.media');
  }
  if (rule === 'exact-bytes') {
    const expMedia = normalizeMedia(expected?.mediaType);
    const capMedia = normalizeMedia(captured?.mediaType);
    if (expMedia !== undefined && capMedia !== undefined && expMedia !== capMedia) {
      return {
        judgment: 'divergent',
        finding: { dimension: 'request.media', expected: expMedia, actual: capMedia },
      };
    }
    if (expected?.body === undefined || captured?.body === undefined) {
      return { judgment: 'unresolved', finding: { dimension: 'request.bytes', reason: 'observation-unavailable' } };
    }
    const expBuf = toBufferStrict(expected.body);
    const capBuf = toBufferStrict(captured.body);
    if (!expBuf) {
      return { judgment: 'invalid-baseline', finding: { dimension: 'request.bytes', reason: 'invalid-binary-body-type' } };
    }
    if (!capBuf) {
      return { judgment: 'divergent', finding: { dimension: 'request.bytes', reason: 'invalid-binary-body-type' } };
    }
    return verdict(expBuf, capBuf, 'request.bytes', buffersEqual);
  }
  if (rule === 'exact-status') {
    if (captured?.statusConflict) {
      return {
        judgment: 'unresolved',
        finding: {
          dimension: 'outcome.status',
          reason: 'typed-status-conflict',
          conflictingStatuses: captured.conflictingStatuses ?? [],
        },
      };
    }
    return verdict(expected?.status, captured?.status, 'outcome.status');
  }
  if (rule === 'typed-error-branch') {
    if (captured?.statusConflict) {
      return {
        judgment: 'unresolved',
        finding: {
          dimension: 'outcome.errorClass',
          reason: 'typed-status-conflict',
          conflictingStatuses: captured.conflictingStatuses ?? [],
        },
      };
    }
    return verdict(expected?.errorClass, captured?.errorClass, 'outcome.errorClass');
  }
  if (rule === 'field-flow') return verdict(expected?.value, captured?.value, 'response.field');
  if (rule === 'identity-flow') return validateIdentityFlow(obligation.comparison.parameters, expected, captured);
  if (rule === 'state-postcondition') return verdict(expected?.state, captured?.state, 'serviceState');
  if (rule === 'effect-postcondition') return verdict(expected?.effect, captured?.effect, 'effect');
  return { judgment: 'unresolved', finding: { dimension: 'comparator', reason: 'unregistered-rule' } };
}

function collectStepsByOperation(trace) {
  const byOp = new Map();
  const sequence = [];
  if (!trace || typeof trace !== 'object') return { byOp, sequence, isArray: false };
  const push = (operationId, stepId, explicitStepId, step) => {
    if (!byOp.has(operationId)) byOp.set(operationId, []);
    const entry = { operationId, stepId, explicitStepId, step };
    byOp.get(operationId).push(entry);
    sequence.push(entry);
  };
  if (Array.isArray(trace.steps)) {
    const seenStepIds = new Set();
    trace.steps.forEach((step, idx) => {
      const operationId = step?.operationId ?? step?.key;
      if (!operationId) return;
      const hasExplicit = typeof step?.stepId === 'string' && step.stepId.length > 0;
      const stepId = hasExplicit ? step.stepId : `${operationId}#${idx}`;
      if (seenStepIds.has(stepId)) {
        throw new Error(`Duplicate stepId '${stepId}' in trace`);
      }
      seenStepIds.add(stepId);
      push(operationId, stepId, hasExplicit, step);
    });
    return { byOp, sequence, isArray: true };
  }
  if (trace.steps && typeof trace.steps === 'object') {
    const seenStepIds = new Set();
    for (const [key, step] of Object.entries(trace.steps)) {
      const operationId = step?.operationId ?? key;
      const hasExplicit = typeof step?.stepId === 'string' && step.stepId.length > 0;
      const stepId = hasExplicit ? step.stepId : key;
      if (seenStepIds.has(stepId)) {
        throw new Error(`Duplicate stepId '${stepId}' in trace`);
      }
      seenStepIds.add(stepId);
      push(operationId, stepId, hasExplicit, step);
    }
  }
  return { byOp, sequence, isArray: false };
}

function pairStepEntries(dList, aList) {
  const useStepIdPairing =
    dList.some((e) => e.explicitStepId) || aList.some((e) => e.explicitStepId);

  if (!useStepIdPairing) {
    const count = Math.max(dList.length, aList.length);
    const pairs = [];
    for (let i = 0; i < count; i++) {
      pairs.push({
        stepId: dList[i]?.stepId ?? aList[i]?.stepId ?? `idx-${i}`,
        dEntry: dList[i] ?? null,
        aEntry: aList[i] ?? null,
      });
    }
    return pairs;
  }

  // Pair strictly by explicit stepId; an auto-generated ID must never collide with an explicit stepId.
  const aExplicitById = new Map(aList.filter((e) => e.explicitStepId).map((e) => [e.stepId, e]));
  const matchedA = new Set();
  const pairs = [];
  for (const dEntry of dList) {
    if (!dEntry.explicitStepId) {
      pairs.push({ stepId: dEntry.stepId, dEntry, aEntry: null, missingExplicitId: true });
      continue;
    }
    const aEntry = aExplicitById.get(dEntry.stepId) ?? null;
    if (aEntry) matchedA.add(aEntry);
    pairs.push({ stepId: dEntry.stepId, dEntry, aEntry });
  }
  for (const aEntry of aList) {
    if (!matchedA.has(aEntry)) {
      pairs.push({ stepId: aEntry.stepId, dEntry: null, aEntry, missingExplicitId: !aEntry.explicitStepId });
    }
  }
  return pairs;
}

function decodeBase64Strict(value) {
  const compact = value.replace(/\s+/g, '');
  if (!BASE64_PATTERN.test(compact)) {
    throw new TypeError('Invalid base64 string in request.bodyBase64');
  }
  return Buffer.from(compact, 'base64');
}

function extractStepFields(step, obligation, isAdapted) {
  if (!step || typeof step !== 'object') return {};
  const req = step.request ?? step;
  const res = step.response ?? step;

  let body;
  if (typeof req.bodyBase64 === 'string') {
    body = decodeBase64Strict(req.bodyBase64);
  } else if (req.bodyBase64 !== undefined && req.bodyBase64 !== null) {
    throw new TypeError(`request.bodyBase64 must be a base64 string or null, got ${typeof req.bodyBase64}`);
  } else if (req.body !== undefined && req.body !== null) {
    body = req.body;
  }

  const out = {
    path: req.path,
    query: req.query,
    headers: req.headers,
    cookies: req.cookies,
    mediaType:
      req.mediaType ??
      req.contentType ??
      readHeaderValue(req.headers, 'content-type'),
    body,
    status: res.status,
    statusConflict: false,
    conflictingStatuses: [],
    errorClass: res.errorClass,
    value: res.value,
    state: step.state,
    effect: step.effect,
  };
  if (isAdapted && step.mcpResult) {
    const precision = obligation?.autObservation?.interpreterPolicyId?.endsWith('operational')
      ? 'operational'
      : 'exact';
    const interpreted = interpretMcp(step.mcpResult, precision);
    out.status = interpreted.exactStatus ?? undefined;
    out.statusConflict = interpreted.statusConflict;
    out.conflictingStatuses = interpreted.conflictingStatuses;
    out.errorClass = interpreted.errorClass ?? undefined;
    if (out.mediaType === undefined && interpreted.media !== null) {
      out.mediaType = interpreted.media;
    }
  }
  return out;
}

export function evaluateWorkflow({ obligations, direct, adapted }) {
  if (!Array.isArray(obligations)) throw new TypeError('obligations must be an array');
  const checks = [];
  const localAlerts = [];

  if (
    direct?.baselineValid === false ||
    direct?.preconditionsMatched === false ||
    adapted?.preconditionsMatched === false
  ) {
    return {
      verdict: 'invalid-baseline',
      summary: { total: obligations.length, applicable: 0, pass: 0, divergent: 0, unresolved: 0, invalidBaseline: 1 },
      localAlerts: [],
      checks: [],
      reason: 'preconditions-or-direct-baseline-invalid',
    };
  }

  const directInfo = collectStepsByOperation(direct);
  const adaptedInfo = collectStepsByOperation(adapted);

  const validObligations = [];
  for (const obligation of obligations) {
    const lint = lintObligation(obligation);
    if (!lint.ok) {
      checks.push({
        obligationId: obligation?.obligationId ?? 'unknown',
        operationId: obligation?.operationId ?? 'unknown',
        ruleId: obligation?.comparison?.ruleId ?? 'unknown',
        judgment: 'unresolved',
        finding: { dimension: 'linter', reason: 'obligation-lint-failed', errors: lint.errors },
      });
      continue;
    }
    validObligations.push(obligation);
  }

  // 0. If both traces are ordered step arrays, check cross-operation sequence order & unexpected extra operations
  if (directInfo.isArray && adaptedInfo.isArray) {
    const dOps = directInfo.sequence.map((e) => e.operationId);
    const aOps = adaptedInfo.sequence.map((e) => e.operationId);
    if (JSON.stringify(dOps) !== JSON.stringify(aOps)) {
      const finding = { dimension: 'workflow.stepOrder', expected: dOps, actual: aOps };
      checks.push({
        obligationId: 'obl-workflow-step-order',
        operationId: '*',
        stepId: 'workflow',
        ruleId: 'step-order',
        judgment: 'divergent',
        finding,
      });
      localAlerts.push({ obligationId: 'obl-workflow-step-order', operationId: '*', stepId: 'workflow', ruleId: 'step-order', ...finding });
    }
  }

  const identityObls = validObligations.filter((o) => o.comparison.ruleId === 'identity-flow');
  const stepObls = validObligations.filter((o) => o.comparison.ruleId !== 'identity-flow');

  // 1. Evaluate workflow-level identity-flow obligations
  for (const obligation of identityObls) {
    const outcome = validateWire(obligation, direct, adapted);
    checks.push({
      obligationId: obligation.obligationId,
      operationId: obligation.operationId,
      stepId: 'workflow',
      ruleId: 'identity-flow',
      judgment: outcome.judgment,
      finding: outcome.finding,
      findings: outcome.findings ?? [],
    });
    for (const f of outcome.findings ?? []) {
      if (f.reason !== 'observation-unavailable') {
        localAlerts.push({
          obligationId: obligation.obligationId,
          operationId: obligation.operationId,
          stepId: 'workflow',
          ruleId: 'identity-flow',
          ...f,
        });
      }
    }
  }

  // 2. Group step obligations by operationId and evaluate every paired step instance independently
  const oblsByOp = new Map();
  for (const obl of stepObls) {
    if (!oblsByOp.has(obl.operationId)) oblsByOp.set(obl.operationId, []);
    oblsByOp.get(obl.operationId).push(obl);
  }

  for (const [operationId, opObls] of oblsByOp.entries()) {
    const dList = directInfo.byOp.get(operationId) ?? [];
    const aList = adaptedInfo.byOp.get(operationId) ?? [];
    if (dList.length === 0 && aList.length === 0) continue;

    if (dList.length !== aList.length) {
      const finding = {
        dimension: 'workflow.stepCount',
        expected: dList.length,
        actual: aList.length,
      };
      checks.push({
        obligationId: `obl-${operationId}-step-count`,
        operationId,
        stepId: 'multiplicity',
        ruleId: 'step-multiplicity',
        judgment: 'divergent',
        finding,
      });
      localAlerts.push({
        obligationId: `obl-${operationId}-step-count`,
        operationId,
        stepId: 'multiplicity',
        ruleId: 'step-multiplicity',
        ...finding,
      });
    }

    const pairs = pairStepEntries(dList, aList);
    const statusObls = opObls.filter((o) => o.comparison.ruleId === 'exact-status');
    const bodyObls = opObls.filter(
      (o) => o.extractedFact.kind === 'request-body' || o.extractedFact.kind === 'request-media',
    );
    const otherObls = opObls.filter(
      (o) =>
        o.comparison.ruleId !== 'exact-status' &&
        o.extractedFact.kind !== 'request-body' &&
        o.extractedFact.kind !== 'request-media',
    );

    for (const { stepId, dEntry, aEntry } of pairs) {
      if (!dEntry || !aEntry) {
        const finding = {
          dimension: 'workflow.stepPairing',
          reason: dEntry ? 'missing-adapted-step' : 'unexpected-adapted-step',
          stepId,
        };
        checks.push({
          obligationId: `obl-${operationId}-step-pair`,
          operationId,
          stepId,
          ruleId: 'step-pairing',
          judgment: 'divergent',
          finding,
        });
        localAlerts.push({
          obligationId: `obl-${operationId}-step-pair`,
          operationId,
          stepId,
          ruleId: 'step-pairing',
          ...finding,
        });
        continue;
      }

      // 2a. Non-status, non-body obligations (path, query, header, cookie, state, effect, etc.)
      for (const obligation of otherObls) {
        const expected = extractStepFields(dEntry.step, obligation, false);
        const captured = extractStepFields(aEntry.step, obligation, true);
        const outcome = validateWire(obligation, expected, captured);
        checks.push({
          obligationId: obligation.obligationId,
          operationId,
          stepId,
          ruleId: obligation.comparison.ruleId,
          judgment: outcome.judgment,
          finding: outcome.finding,
        });
        if (outcome.judgment === 'divergent') {
          localAlerts.push({
            obligationId: obligation.obligationId,
            operationId,
            stepId,
            ruleId: obligation.comparison.ruleId,
            ...outcome.finding,
          });
        }
      }

      // 2b. Request body / media-type obligations: select applicable media type when multiple are declared
      if (bodyObls.length === 1) {
        const obligation = bodyObls[0];
        const expected = extractStepFields(dEntry.step, obligation, false);
        const captured = extractStepFields(aEntry.step, obligation, true);
        const outcome = validateWire(obligation, expected, captured);
        checks.push({
          obligationId: obligation.obligationId,
          operationId,
          stepId,
          ruleId: obligation.comparison.ruleId,
          judgment: outcome.judgment,
          finding: outcome.finding,
        });
        if (outcome.judgment === 'divergent') {
          localAlerts.push({
            obligationId: obligation.obligationId,
            operationId,
            stepId,
            ruleId: obligation.comparison.ruleId,
            ...outcome.finding,
          });
        }
      } else if (bodyObls.length > 1) {
        const probeExpected = extractStepFields(dEntry.step, bodyObls[0], false);
        const normDirectMedia = normalizeMedia(probeExpected.mediaType);
        if (!normDirectMedia) {
          checks.push({
            obligationId: bodyObls[0].obligationId,
            operationId,
            stepId,
            ruleId: 'exact-media',
            judgment: 'unresolved',
            finding: { dimension: 'request.media', reason: 'direct-media-type-unavailable' },
          });
        } else {
          const matchedBodyObl = bodyObls.find(
            (o) => normalizeMedia(o.comparison.parameters?.mediaType ?? o.extractedFact.parameters?.mediaType) === normDirectMedia,
          );
          if (!matchedBodyObl) {
            const declared = bodyObls.map((o) => o.extractedFact.parameters?.mediaType);
            checks.push({
              obligationId: `obl-${operationId}-undeclared-media`,
              operationId,
              stepId,
              ruleId: 'exact-media',
              judgment: 'invalid-baseline',
              finding: { dimension: 'request.media', reason: 'undeclared-direct-media', declared, actual: normDirectMedia },
            });
          } else {
            const expected = extractStepFields(dEntry.step, matchedBodyObl, false);
            const captured = extractStepFields(aEntry.step, matchedBodyObl, true);
            const outcome = validateWire(matchedBodyObl, expected, captured);
            checks.push({
              obligationId: matchedBodyObl.obligationId,
              operationId,
              stepId,
              ruleId: matchedBodyObl.comparison.ruleId,
              judgment: outcome.judgment,
              finding: outcome.finding,
            });
            if (outcome.judgment === 'divergent') {
              localAlerts.push({
                obligationId: matchedBodyObl.obligationId,
                operationId,
                stepId,
                ruleId: matchedBodyObl.comparison.ruleId,
                ...outcome.finding,
              });
            }
          }
        }
      }

      // 2c. Declared status obligations
      if (statusObls.length > 0) {
        const probeObl = statusObls[0];
        const expected = extractStepFields(dEntry.step, probeObl, false);
        const captured = extractStepFields(aEntry.step, probeObl, true);
        const declaredSet = statusObls
          .map((o) => o.comparison.parameters?.status)
          .filter(Number.isInteger);

        if (!Number.isInteger(expected.status)) {
          checks.push({
            obligationId: probeObl.obligationId,
            operationId,
            stepId,
            ruleId: 'exact-status',
            judgment: 'unresolved',
            finding: { dimension: 'outcome.status', reason: 'direct-status-unavailable' },
          });
        } else {
          const matchedObl = statusObls.find((o) => o.comparison.parameters?.status === expected.status);
          if (!matchedObl) {
            const finding = {
              dimension: 'outcome.status',
              reason: 'undeclared-direct-status',
              declared: declaredSet,
              expected: expected.status,
              actual: captured.status ?? null,
            };
            checks.push({
              obligationId: `obl-${operationId}-undeclared-status`,
              operationId,
              stepId,
              ruleId: 'exact-status',
              judgment: 'invalid-baseline',
              finding,
            });
            if (captured.status !== undefined && captured.status !== expected.status) {
              localAlerts.push({
                obligationId: `obl-${operationId}-undeclared-status`,
                operationId,
                stepId,
                ruleId: 'exact-status',
                dimension: 'outcome.status',
                expected: expected.status,
                actual: captured.status,
              });
            }
          } else {
            const outcome = validateWire(matchedObl, expected, captured);
            checks.push({
              obligationId: matchedObl.obligationId,
              operationId,
              stepId,
              ruleId: 'exact-status',
              judgment: outcome.judgment,
              finding: outcome.finding,
            });
            if (outcome.judgment === 'divergent') {
              localAlerts.push({
                obligationId: matchedObl.obligationId,
                operationId,
                stepId,
                ruleId: 'exact-status',
                ...outcome.finding,
              });
            }
          }
        }
      }
    }
  }

  const counts = {
    total: obligations.length,
    applicable: checks.length,
    pass: checks.filter((c) => c.judgment === 'pass').length,
    divergent: checks.filter((c) => c.judgment === 'divergent').length,
    unresolved: checks.filter((c) => c.judgment === 'unresolved').length,
    invalidBaseline: checks.filter((c) => c.judgment === 'invalid-baseline').length,
  };

  let workflowVerdict = 'pass';
  if (counts.invalidBaseline > 0) workflowVerdict = 'invalid-baseline';
  else if (counts.applicable === 0 || counts.unresolved > 0) workflowVerdict = 'unresolved';
  else if (counts.divergent > 0) workflowVerdict = 'divergent';

  return {
    verdict: workflowVerdict,
    summary: counts,
    localAlerts,
    checks,
  };
}

function verdict(expected, actual, dimension, eq = deepEqual) {
  if (expected === undefined || actual === undefined) {
    return { judgment: 'unresolved', finding: { dimension, reason: 'observation-unavailable' } };
  }
  return eq(expected, actual)
    ? { judgment: 'pass', finding: null }
    : { judgment: 'divergent', finding: { dimension, expected, actual } };
}

function normalizePath(value) {
  if (typeof value !== 'string' || !value.length) return undefined;
  // Preserve raw path segments (including //authority and dot-segments like ../) without URL dot-segment collapsing.
  if (value.startsWith('/')) return value.split(/[?#]/, 1)[0];
  return new URL(value, 'http://bridgecheck.invalid').pathname;
}

function readHeaderValue(headers, targetName) {
  if (!headers || typeof headers !== 'object' || !targetName) return undefined;
  const lower = String(targetName).toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v === undefined || v === null ? undefined : String(v);
  }
  return undefined;
}

function parseCookieHeader(cookieHeader, cookieName) {
  if (typeof cookieHeader !== 'string' || !cookieHeader.length) return undefined;
  const matches = [];
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === cookieName) matches.push(v);
  }
  if (matches.length === 0) return undefined;
  return matches.length === 1 ? matches[0] : matches;
}

// Keep cookies map and HTTP Cookie header strictly separated so ordinary headers never shadow cookies.
function readCookieStrict(fields, cookieName) {
  if (!fields || !cookieName) return { value: undefined, conflict: null };
  const fromMap =
    fields.cookies &&
    typeof fields.cookies === 'object' &&
    Object.hasOwn(fields.cookies, cookieName) &&
    fields.cookies[cookieName] !== undefined &&
    fields.cookies[cookieName] !== null
      ? String(fields.cookies[cookieName])
      : undefined;
  const cookieHeader = readHeaderValue(fields.headers, 'cookie');
  const fromHeader = parseCookieHeader(cookieHeader, cookieName);

  if (fromMap !== undefined && fromHeader !== undefined && JSON.stringify(fromMap) !== JSON.stringify(fromHeader)) {
    return { value: undefined, conflict: { cookieMapValue: fromMap, cookieHeaderValue: fromHeader } };
  }
  return { value: fromMap ?? fromHeader, conflict: null };
}

function multimap(value) {
  if (value === undefined) return undefined;
  return [...value]
    .map(([k, v]) => [String(k), String(v)])
    .sort((a, b) => asciiCompare(`${a[0]}\0${a[1]}`, `${b[0]}\0${b[1]}`));
}

function normalizeMedia(value) {
  if (value === undefined || value === null) return undefined;
  return String(value).split(';')[0].trim().toLowerCase();
}

function toBufferStrict(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (typeof value === 'string') return Buffer.from(value, 'utf8');
  if (Array.isArray(value) && value.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    return Buffer.from(value);
  }
  return null;
}

function buffersEqual(a, b) {
  return Buffer.compare(a, b) === 0;
}

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
