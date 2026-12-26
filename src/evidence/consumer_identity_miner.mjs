import { assertLint } from './profile_linter.mjs';
import { makeObligation, sha256, stableJson } from './obligation_ir.mjs';
import { identityValue } from './identity_rule.mjs';
import { validatePartialIdentityFlow } from '../execution/identity_flow.mjs';
import { validateWire } from '../execution/wire_validator.mjs';

const creationMethods = new Set(['POST', 'PUT', 'PATCH']);
const encode = (segment) => String(segment).replaceAll('~', '~0').replaceAll('/', '~1');
const pointer = (keys) => '/' + keys.map(encode).join('/');
const same = (left, right) => stableJson(left) === stableJson(right);

export function pathSegments(path) {
  return new URL(path, 'http://bridgecheck.invalid').pathname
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

function probeValues(value, { strictFrozen = false } = {}) {
  if (Number.isSafeInteger(value)) {
    const base = value > Number.MAX_SAFE_INTEGER - 3 ? value - 3 : value;
    return { format: 'integer', alternatives: [base + 1, base + 2], rejected: String(value) };
  }
  if (identityValue(value, 'uuid-v4') !== undefined) {
    const samples = [
      '3703fab0-c17a-4933-9bad-936f8afaf1ad',
      '3703fab1-c17a-4933-9bad-936f8afaf1ad',
      '3703fab2-c17a-4933-9bad-936f8afaf1ad',
    ];
    return {
      format: 'uuid-v4',
      alternatives: samples.filter((sample) => sample !== value.toLowerCase()).slice(0, 2),
      rejected: '3703fab0-c17a-5933-9bad-936f8afaf1ad',
    };
  }
  if (!strictFrozen && identityValue(value, 'hex64') !== undefined) {
    const samples = [
      'a'.repeat(64),
      'b'.repeat(64),
      'c'.repeat(64),
    ];
    return {
      format: 'hex64',
      alternatives: samples.filter((sample) => sample !== value.toLowerCase()).slice(0, 2),
      rejected: 'not-a-64-hex-id',
    };
  }
  return null;
}

function leaves(value, keys = []) {
  if (value === null || typeof value !== 'object') return [{ value, keys }];
  return Object.entries(value).flatMap(([key, child]) => leaves(child, [...keys, key]));
}

function changed(observation, edits) {
  const copy = structuredClone(observation);
  for (const { keys, value } of edits) {
    const parent = keys.slice(0, -1).reduce((object, key) => object[key], copy);
    parent[keys.at(-1)] = value;
  }
  return copy;
}

async function replayStable(replay, observation, repetitions) {
  const first = await replay(observation);
  if (
    !Array.isArray(first?.steps) ||
    new Set(first.steps.map(({ key }) => key)).size !== first.steps.length
  ) {
    return null;
  }
  for (let index = 1; index < repetitions; index++) {
    if (!same(first, await replay(observation))) return null;
  }
  return new Map(first.steps.map((entry, index) => [entry.key, { ...entry, index }]));
}

function requestUses(step, mutations, value, variants) {
  const path = pathSegments(step.path);
  const altPaths = mutations
    .map((trace) => trace.get(step.key))
    .map((alt) => (alt?.method === step.method ? pathSegments(alt.path) : []));
  return path.flatMap((segment, index) =>
    segment === value &&
    altPaths.every((alt, trial) => alt.length === path.length && alt[index] === variants[trial])
      ? [
          {
            role: 'follow-up',
            evidenceKind: 'request-path-intervention',
            pointer: pointer(['steps', step.key, 'pathSegments', index]),
          },
        ]
      : [],
  );
}

async function responseUses({ step, input, binding, variants, mutated, run }) {
  const result = [];
  for (const leaf of leaves(input.steps[step.key]?.body).filter(({ value }) => value === binding.value)) {
    const keys = ['steps', step.key, 'body', ...leaf.keys];
    let proven = true;
    for (const [index, value] of variants.entries()) {
      if (mutated[index].get(step.key)?.passed !== false) {
        proven = false;
        break;
      }
      const alone = await run(changed(input, [{ keys, value }]));
      const paired = await run(changed(input, [{ keys: binding.keys, value }, { keys, value }]));
      if (alone?.get(step.key)?.passed !== false || paired?.get(step.key)?.passed !== true) {
        proven = false;
        break;
      }
    }
    if (proven) {
      result.push({
        role: step.method === 'GET' ? 'read-back' : 'follow-up',
        evidenceKind: step.method === 'GET' ? 'read-back-assertion-rescue' : 'write-acknowledgment-rescue',
        pointer: pointer(keys),
      });
    }
  }
  return result;
}

export async function mineConsumerIdentity({
  observation,
  replay,
  consumerTestSha256,
  repetitions = 3,
  strictFrozen = false,
}) {
  if (
    typeof replay !== 'function' ||
    !Number.isSafeInteger(repetitions) ||
    repetitions < 2 ||
    !/^[a-f0-9]{64}$/u.test(consumerTestSha256 ?? '')
  ) {
    throw new TypeError('Stable consumer replay and source hash are required');
  }
  let replayCalls = 0;
  const countedReplay = async (input) => {
    replayCalls += 1;
    return replay(input);
  };
  const run = (input) => replayStable(countedReplay, input, repetitions);
  const baseline = await run(observation);
  if (!baseline?.size || [...baseline.values()].some((step) => step.passed !== true)) {
    return {
      status: 'unresolved',
      reason: 'invalid-or-unstable-consumer-replay',
      replayCalls,
      bindings: [],
      identityObligations: [],
    };
  }

  const bindings = [];
  const identityObligations = [];
  for (const mint of baseline.values()) {
    if (!creationMethods.has(mint.method)) continue;
    for (const leaf of leaves(observation.steps[mint.key]?.body)) {
      const probe = probeValues(leaf.value, { strictFrozen });
      if (!probe) continue;
      const keys = ['steps', mint.key, 'body', ...leaf.keys];
      const trials = [];
      for (const value of probe.alternatives) {
        trials.push(await run(changed(observation, [{ keys, value }])));
      }
      if (!trials.every((trial) => trial?.get(mint.key)?.passed === true)) continue;
      const rejected = await run(changed(observation, [{ keys, value: probe.rejected }]));
      const uses = [];
      for (const later of baseline.values()) {
        if (later.index <= mint.index) continue;
        uses.push(...requestUses(later, trials, leaf.value, probe.alternatives));
        uses.push(
          ...(await responseUses({
            step: later,
            input: observation,
            binding: { keys, value: leaf.value },
            variants: probe.alternatives,
            mutated: trials,
            run,
          })),
        );
      }
      const formatWitness = rejected?.get(mint.key)?.passed === false;
      if (!uses.length && !formatWitness) continue;
      const parameters = { binding: { pointer: pointer(keys), format: probe.format }, uses };
      const hasReadback = uses.some(({ role }) => role === 'read-back');
      const hasRequestUse = uses.some(({ evidenceKind }) => evidenceKind === 'request-path-intervention');
      const complete = hasReadback && hasRequestUse;
      const binding = {
        ...parameters,
        formatWitness,
        status: complete ? 'complete' : 'partial',
        missing: [
          ...(!hasRequestUse ? ['request-use'] : []),
          ...(!hasReadback ? ['persisted-read-back-assertion'] : []),
        ],
      };
      bindings.push(binding);
      if (complete) {
        identityObligations.push(
          assertLint(
            makeObligation({
              obligationId: `obl-${sha256(stableJson(parameters)).slice(0, 20)}`,
              operationId: mint.key,
              evidenceClass: 'consumer',
              provenance: { sourceSha256: consumerTestSha256, consumerTestSha256 },
              extractedFact: { kind: 'identifier-selection', ruleId: 'consumer-dependency-v1' },
              autObservation: { interpreterPolicyId: 'mcp-semantic-v1-operational' },
              comparison: { ruleId: 'identity-flow', parameters },
              availability: { ruleId: 'paired-observation-present-v1' },
            }),
          ),
        );
      }
    }
  }
  return {
    status: bindings.length && identityObligations.length === bindings.length ? 'complete' : 'unresolved',
    replayCalls,
    bindings,
    identityObligations,
  };
}

export function evaluateMinedConsumerIdentity(profile, direct, aut) {
  const compiled = new Map(
    profile.identityObligations.map((entry) => [entry.comparison.parameters.binding.pointer, entry]),
  );
  const bindings = profile.bindings.map((entry) => {
    const obligation = compiled.get(entry.binding.pointer);
    const result = obligation
      ? validateWire(obligation, direct, aut)
      : validatePartialIdentityFlow(entry, direct, aut);
    return { binding: entry.binding.pointer, ...result };
  });
  const judgments = bindings.map(({ judgment }) => judgment);
  const judgment =
    ['invalid-baseline', 'divergent', 'unresolved'].find((value) => judgments.includes(value)) ??
    (profile.status === 'complete' ? 'pass' : 'unresolved');
  return {
    judgment,
    bindings,
    ...(bindings.length ? {} : { reason: profile.reason ?? 'no-consumer-identity-evidence' }),
  };
}
