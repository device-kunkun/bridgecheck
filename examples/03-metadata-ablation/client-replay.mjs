const UUID_V4 = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/iu;

export async function replay(observation) {
  const step = observation.steps.createPlayer;
  const statusOk = step.status === 201;
  const uuidOk = statusOk && typeof step.body?.id === 'string' && UUID_V4.test(step.body.id);
  const locationHeader = step.headers?.Location ?? step.headers?.location;
  const locationOk = statusOk && locationHeader === `/players/${step.body?.id}`;
  return {
    steps: [
      { key: 'uuidCheck', passed: uuidOk },
      { key: 'locationCheck', passed: locationOk },
    ],
  };
}
