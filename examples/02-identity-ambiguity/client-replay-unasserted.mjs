// Client uses `iid` (not `id`) for the follow-up GET path, but its test
// asserts only `state === 'opened'` and does not verify the returned `iid`.
export async function replay(observation) {
  const createBody = observation.steps.create.body;
  const readBody = observation.steps.read.body;
  const createValid = Number.isSafeInteger(createBody.iid);
  const lookupPath = `/projects/1/merge_requests/${createBody.iid}`;
  const readPassed = createValid && readBody.state === 'opened';
  return {
    steps: [
      { key: 'create', method: 'POST', path: '/projects/1/merge_requests', passed: createValid },
      { key: 'read', method: 'GET', path: lookupPath, passed: readPassed },
    ],
  };
}
