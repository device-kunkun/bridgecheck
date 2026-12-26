function applyMetadataMask(observation, { includeStatus, includeLocation, targetSteps }) {
  const masked = structuredClone(observation);
  const filter = Array.isArray(targetSteps) && targetSteps.length > 0 ? new Set(targetSteps) : null;
  for (const [stepKey, step] of Object.entries(masked.steps ?? {})) {
    if (filter && !filter.has(stepKey)) continue;
    if (!includeStatus) {
      delete step.status;
    }
    if (!includeLocation && step.headers && typeof step.headers === 'object') {
      for (const key of Object.keys(step.headers)) {
        if (key.toLowerCase() === 'location') delete step.headers[key];
      }
    }
  }
  return masked;
}

export async function ablateHttpMetadata({
  observation,
  replay,
  repetitions = 3,
  targetSteps = null,
  expectedKeys = null,
}) {
  if (typeof replay !== 'function' || !Number.isSafeInteger(repetitions) || repetitions < 1) {
    throw new TypeError('replay function and positive integer repetitions are required');
  }
  const conditions = [
    { id: 'none', includeStatus: false, includeLocation: false },
    { id: 'status-only', includeStatus: true, includeLocation: false },
    { id: 'location-only', includeStatus: false, includeLocation: true },
    { id: 'status-and-location', includeStatus: true, includeLocation: true },
  ];

  const rawRows = [];
  const allSeenKeys = new Set(Array.isArray(expectedKeys) ? expectedKeys : []);

  for (const condition of conditions) {
    const maskedTemplate = applyMetadataMask(observation, { ...condition, targetSteps });
    const runs = [];
    const perCheckPasses = new Map();
    const perCheckSeen = new Map();

    for (let rep = 0; rep < repetitions; rep++) {
      const outcome = await replay(structuredClone(maskedTemplate));
      const steps = Array.isArray(outcome?.steps) ? outcome.steps : [];
      const seenInRun = new Map();
      for (const s of steps) {
        const key = s?.key;
        if (typeof key !== 'string' || key.length === 0) {
          throw new Error(`Metadata replay returned a step with a missing or non-string key in condition '${condition.id}'`);
        }
        if (seenInRun.has(key)) {
          throw new Error(`Duplicate check key '${key}' in single replay run for condition '${condition.id}'`);
        }
        const passed = s.passed === true;
        seenInRun.set(key, passed);
        allSeenKeys.add(key);
        perCheckSeen.set(key, (perCheckSeen.get(key) ?? 0) + 1);
        perCheckPasses.set(key, (perCheckPasses.get(key) ?? 0) + (passed ? 1 : 0));
      }
      runs.push(seenInRun);
    }

    rawRows.push({
      condition: condition.id,
      includeStatus: condition.includeStatus,
      includeLocation: condition.includeLocation,
      repetitions,
      runs,
      perCheckPasses,
      perCheckSeen,
    });
  }

  const orderedKeys = [...allSeenKeys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const finalized = rawRows.map((row) => {
    const perCheck = {};
    const missingChecks = [];
    for (const key of orderedKeys) {
      const seen = row.perCheckSeen.get(key) ?? 0;
      const passed = row.perCheckPasses.get(key) ?? 0;
      perCheck[key] = `${passed}/${repetitions}`;
      if (seen < repetitions) missingChecks.push({ key, observed: seen, expected: repetitions });
    }

    // A run counts toward allChecksPassed / completePassedRuns ONLY when EVERY expected check
    // key was observed in that run AND passed.
    let completePassedRuns = 0;
    let incompleteRuns = 0;
    let failedRuns = 0;
    for (const runMap of row.runs) {
      const isComplete = orderedKeys.length > 0 && orderedKeys.every((k) => runMap.has(k));
      if (!isComplete) {
        incompleteRuns += 1;
      } else if (orderedKeys.every((k) => runMap.get(k) === true)) {
        completePassedRuns += 1;
      } else {
        failedRuns += 1;
      }
    }

    return {
      condition: row.condition,
      includeStatus: row.includeStatus,
      includeLocation: row.includeLocation,
      repetitions: row.repetitions,
      allChecksPassed: completePassedRuns,
      completePassedRuns,
      incompleteRuns,
      failedRuns,
      perCheck,
      ...(missingChecks.length ? { missingChecks } : {}),
    };
  });

  return { repetitions, targetSteps: targetSteps ?? 'all', expectedChecks: orderedKeys, matrix: finalized };
}
