// Client uses `iid` for the follow-up GET path AND asserts that the returned
// record's `iid` matches the creation response's `iid`.
export async function replay(observation) {
  const createBody = observation.steps.create.body;
  const readBody = observation.steps.read.body;
  const createValid = Number.isSafeInteger(createBody.iid);
  const lookupPath = `/projects/1/merge_requests/${createBody.iid}`;
  const readPassed =
    createValid &&
    readBody.state === 'opened' &&
    readBody.iid === createBody.iid;
  return {
    steps: [
      { key: 'create', method: 'POST', path: '/projects/1/merge_requests', passed: createValid },
      { key: 'read', method: 'GET', path: lookupPath, passed: readPassed },
    ],
  };
}
