import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  ReadbackController,
  ablateHttpMetadata,
  compileGuardPlan,
  compileProviderObligations,
  compileProviderObligationsWithDiagnostics,
  createCommandReplay,
  encodeDirect,
  evaluateWorkflow,
  identityValue,
  interpretMcp,
  lintObligation,
  loadReplayHarness,
  makeObligation,
  mineConsumerIdentity,
  readPointer,
  sha256,
  validateIdentityFlow,
  verifyObligationProvenance,
} from '../index.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'bridgecheck.mjs');

async function runCli(args) {
  return execFileAsync(process.execPath, [CLI, ...args], { cwd: ROOT });
}

test('R2-01/02/03: cookie separation from same-named header, //authority path preservation, and cookie encoding', async () => {
  const hcSpec = {
    openapi: '3.0.3',
    paths: {
      '/secure': {
        get: {
          operationId: 'getSecure',
          parameters: [{ name: 'sid', in: 'cookie', schema: { type: 'string' } }],
          responses: { '200': { description: 'ok' } },
        },
      },
      '/tickets/{ticketId}': {
        get: {
          operationId: 'getTicket',
          parameters: [{ name: 'ticketId', in: 'path', required: true, schema: { type: 'string' } }],
          responses: { '200': { description: 'ok' } },
        },
      },
    },
  };
  const obls = compileProviderObligations(hcSpec, JSON.stringify(hcSpec));

  // R2-01: Ordinary header named "sid" must NEVER shadow Cookie header "sid=A" vs "sid=B".
  const cookieShadowReport = evaluateWorkflow({
    obligations: obls,
    direct: {
      steps: { getSecure: { request: { headers: { sid: 'constant', Cookie: 'sid=A' } }, response: { status: 200 } } },
    },
    adapted: {
      steps: {
        getSecure: {
          request: { headers: { sid: 'constant', Cookie: 'sid=B' } },
          mcpResult: { metadata: { http: { status: 200 } } },
        },
      },
    },
  });
  assert.equal(cookieShadowReport.verdict, 'divergent');
  assert.ok(cookieShadowReport.localAlerts.some((a) => a.dimension === 'request.cookie:sid'));

  // R2-02: //other/tickets/42 must NOT normalize to /tickets/42.
  const pathAuthorityReport = evaluateWorkflow({
    obligations: obls,
    direct: { steps: { getTicket: { request: { path: '/tickets/42' }, response: { status: 200 } } } },
    adapted: {
      steps: {
        getTicket: {
          request: { path: '//other/tickets/42' },
          mcpResult: { metadata: { http: { status: 200 } } },
        },
      },
    },
  });
  assert.equal(pathAuthorityReport.verdict, 'divergent');
  assert.ok(pathAuthorityReport.localAlerts.some((a) => a.dimension === 'request.path'));

  // R2-03: encodeDirect encodes cookie parameters into both cookies map and Cookie header.
  const encoded = encodeDirect(
    { method: 'get', path: '/secure', parameters: [{ name: 'sid', in: 'cookie' }] },
    { sid: 'tok123' },
  );
  assert.equal(encoded.cookies.sid, 'tok123');
  assert.equal(encoded.headers.Cookie, 'sid=tok123');
});

test('R2-05/06/07: true stepId pairing, cross-operation order check, and non-overwriting Evidence Cards', async () => {
  const specPath = path.join(ROOT, 'examples', '01-openapi-and-compare', 'openapi.json');
  const raw = await fs.readFile(specPath, 'utf8');
  const obls = compileProviderObligations(JSON.parse(raw), raw);

  // R2-05: Swapped stepIds (A:/42, B:/999 vs B:/42, A:/999) MUST be divergent.
  const swappedIds = evaluateWorkflow({
    obligations: obls,
    direct: {
      steps: [
        { stepId: 'A', operationId: 'getTicket', request: { path: '/tickets/42' }, response: { status: 200 } },
        { stepId: 'B', operationId: 'getTicket', request: { path: '/tickets/999' }, response: { status: 200 } },
      ],
    },
    adapted: {
      steps: [
        { stepId: 'B', operationId: 'getTicket', request: { path: '/tickets/42' }, mcpResult: { metadata: { http: { status: 200 } } } },
        { stepId: 'A', operationId: 'getTicket', request: { path: '/tickets/999' }, mcpResult: { metadata: { http: { status: 200 } } } },
      ],
    },
  });
  assert.equal(swappedIds.verdict, 'divergent');
  assert.equal(swappedIds.localAlerts.filter((a) => a.dimension === 'request.path').length, 2);

  // R2-06: Cross-operation sequence swap (listTickets -> getTicket vs getTicket -> listTickets) MUST be divergent.
  const orderSwap = evaluateWorkflow({
    obligations: obls,
    direct: {
      steps: [
        { operationId: 'listTickets', request: { query: [['tags', 'a,b']] }, response: { status: 200 } },
        { operationId: 'getTicket', request: { path: '/tickets/42' }, response: { status: 200 } },
      ],
    },
    adapted: {
      steps: [
        { operationId: 'getTicket', request: { path: '/tickets/42' }, mcpResult: { metadata: { http: { status: 200 } } } },
        { operationId: 'listTickets', request: { query: [['tags', 'a,b']] }, mcpResult: { metadata: { http: { status: 200 } } } },
      ],
    },
  });
  assert.equal(orderSwap.verdict, 'divergent');
  assert.ok(orderSwap.localAlerts.some((a) => a.dimension === 'workflow.stepOrder'));

  // R2-07: Repeated calls with 1st divergent and 2nd pass MUST write distinct Evidence Cards without overwriting.
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bc-cards-'));
  try {
    const oblsPath = path.join(tmpDir, 'obls.json');
    const dPath = path.join(tmpDir, 'direct.json');
    const aPath = path.join(tmpDir, 'adapted.json');
    const cardsDir = path.join(tmpDir, 'cards');
    await fs.writeFile(oblsPath, JSON.stringify(obls));
    await fs.writeFile(
      dPath,
      JSON.stringify({
        steps: [
          { stepId: 'c1', operationId: 'getTicket', request: { path: '/tickets/42' }, response: { status: 200 } },
          { stepId: 'c2', operationId: 'getTicket', request: { path: '/tickets/42' }, response: { status: 200 } },
        ],
      }),
    );
    await fs.writeFile(
      aPath,
      JSON.stringify({
        steps: [
          { stepId: 'c1', operationId: 'getTicket', request: { path: '/tickets/999' }, mcpResult: { metadata: { http: { status: 200 } } } },
          { stepId: 'c2', operationId: 'getTicket', request: { path: '/tickets/42' }, mcpResult: { metadata: { http: { status: 200 } } } },
        ],
      }),
    );
    await runCli(['compare', oblsPath, dPath, aPath, '--cards-dir', cardsDir]);
    const cardFiles = (await fs.readdir(cardsDir)).filter((f) => f.endsWith('.json'));
    const cards = await Promise.all(cardFiles.map(async (f) => JSON.parse(await fs.readFile(path.join(cardsDir, f), 'utf8'))));
    assert.equal(cards.length, 4);
    assert.ok(cards.some((c) => c.stepId === 'c1' && c.verdict === 'divergent'));
    assert.ok(cards.some((c) => c.stepId === 'c2' && c.verdict === 'pass'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R2-08 & R2-20: exact-bytes rejects plain objects and multi-media-type selects matching media obligation', () => {
  const multiSpec = {
    openapi: '3.0.3',
    paths: {
      '/upload': {
        post: {
          operationId: 'uploadItem',
          requestBody: {
            content: {
              'application/json': { schema: { type: 'object' } },
              'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
            },
          },
          responses: { '201': { description: 'created' } },
        },
      },
    },
  };
  const obls = compileProviderObligations(multiSpec, JSON.stringify(multiSpec));

  // R2-20: Valid JSON request on a dual-media operation passes without triggering binary bytes check.
  const jsonOk = evaluateWorkflow({
    obligations: obls,
    direct: { steps: { uploadItem: { request: { mediaType: 'application/json', body: { a: 1 } }, response: { status: 201 } } } },
    adapted: {
      steps: {
        uploadItem: {
          request: { mediaType: 'application/json', body: { a: 1 } },
          mcpResult: { metadata: { http: { status: 201 } } },
        },
      },
    },
  });
  assert.equal(jsonOk.verdict, 'pass');

  // R2-08: Two distinct plain objects under application/octet-stream MUST NOT compare equal via "[object Object]".
  const objAsBytes = evaluateWorkflow({
    obligations: obls,
    direct: { steps: { uploadItem: { request: { mediaType: 'application/octet-stream', body: { a: 1 } }, response: { status: 201 } } } },
    adapted: {
      steps: {
        uploadItem: {
          request: { mediaType: 'application/octet-stream', body: { a: 2 } },
          mcpResult: { metadata: { http: { status: 201 } } },
        },
      },
    },
  });
  assert.equal(objAsBytes.verdict, 'invalid-baseline');
});

test('R2-09/10/11: ReadbackController skips timed-out queued work, recovers after sync throw, and dedups sync reentrancy', async () => {
  // R2-09: Queued item that times out before getting a permit must never launch performReadback.
  const c1 = new ReadbackController({ limit: 1, timeoutMs: 15 });
  const started = [];
  const pA = c1.read('a', (_k, { signal }) => {
    started.push(['a', signal.aborted]);
    return new Promise((r) => setTimeout(() => r({ committed: true }), 60));
  });
  const pB = c1.read('b', (_k, { signal }) => {
    started.push(['b', signal.aborted]);
    return new Promise((r) => setTimeout(() => r({ committed: true }), 60));
  });
  await Promise.all([pA, pB]);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(started, [['a', false]]);

  // R2-10: Sync throw must clean up #inFlight so subsequent call executes normally.
  const c2 = new ReadbackController({ limit: 2, timeoutMs: 200 });
  let attempts = 0;
  const r1 = await c2.read('sync', () => {
    attempts += 1;
    throw new Error('sync boom');
  });
  assert.equal(r1.status, 'unresolved');
  const r2 = await c2.read('sync', async () => {
    attempts += 1;
    return { committed: true };
  });
  assert.equal(r2.status, 'committed');
  assert.equal(attempts, 2);

  // R2-11: Synchronous reentrancy on same key must deduplicate into 1 underlying execution.
  const c3 = new ReadbackController({ limit: 2, timeoutMs: 200 });
  let reentrantCount = 0;
  let innerPromise;
  const outer = await c3.read('re', async () => {
    reentrantCount += 1;
    if (reentrantCount === 1) {
      innerPromise = c3.read('re', async () => {
        reentrantCount += 1;
        return { committed: true };
      });
    }
    return { committed: true };
  });
  const inner = await innerPromise;
  assert.equal(reentrantCount, 1);
  assert.equal(outer.status, 'committed');
  assert.equal(inner.status, 'committed');
});

test('R2-12/14 & P0-06: RFC 6901 rejects Array.length and linter rejects incompatible fact/comparator or missing fields', async () => {
  const specPath = path.join(ROOT, 'examples', '01-openapi-and-compare', 'openapi.json');
  const raw = await fs.readFile(specPath, 'utf8');
  const doc = JSON.parse(raw);

  // R2-12: Array.length is NOT a JSON member per RFC 6901.
  assert.equal(readPointer(doc, '/paths/~1tickets/get/parameters/length'), undefined);
  assert.ok(readPointer(doc, '/paths/~1tickets/get/parameters/0') !== undefined);

  const [first] = compileProviderObligations(doc, raw);
  const badLen = structuredClone(first);
  badLen.provenance.jsonPointer = '/paths/~1tickets/get/parameters/length';
  const ver = verifyObligationProvenance(badLen, { sourceText: raw, document: doc });
  assert.equal(ver.ok, false);
  assert.ok(ver.errors.includes('provider-pointer-unresolved'));

  // R2-14: Removing directObservation/compiler or pairing incompatible comparator MUST fail lint.
  const broken = structuredClone(first);
  delete broken.directObservation;
  delete broken.compiler;
  broken.comparison.ruleId = 'exact-status';
  const lintBroken = lintObligation(broken);
  assert.equal(lintBroken.ok, false);
  assert.ok(lintBroken.errors.includes('provider-missing-direct-observation'));
  assert.ok(lintBroken.errors.includes('provider-missing-compiler-metadata'));
  assert.ok(lintBroken.errors.includes('incompatible-fact-and-comparator'));
});

test('R2-15/16/17: identity flow catches duplicate steps, stale pathSegments conflict, and CLI accepts mine-identity JSON', async () => {
  const dir = path.join(ROOT, 'examples', '02-identity-ambiguity');
  const obs = JSON.parse(await fs.readFile(path.join(dir, 'observation.json'), 'utf8'));
  const asserted = await loadReplayHarness({ modulePath: path.join(dir, 'client-replay-asserted.mjs') });
  const mined = await mineConsumerIdentity({
    observation: obs,
    replay: asserted.replay,
    consumerTestSha256: asserted.sourceSha256,
  });

  const direct = JSON.parse(await fs.readFile(path.join(dir, 'direct-trace.json'), 'utf8'));

  // R2-15: Duplicate adapted "read" steps (first wrong /777, second right /21) MUST NOT pass.
  const dupAdapted = {
    steps: [
      { operationId: 'create', request: { path: '/projects/1/merge_requests' }, response: { body: { id: 10, iid: 21 } } },
      { operationId: 'read', request: { path: '/projects/1/merge_requests/777' }, response: { body: { id: 10, iid: 21 } } },
      { operationId: 'read', request: { path: '/projects/1/merge_requests/21' }, response: { body: { id: 10, iid: 21 } } },
    ],
  };
  const dupReport = evaluateWorkflow({ obligations: mined.identityObligations, direct, adapted: dupAdapted });
  assert.equal(dupReport.verdict, 'divergent');
  assert.ok(dupReport.localAlerts.some((a) => a.reason === 'duplicate-identity-step'));

  // R2-16: Stale pathSegments pointing to 21 when real request.path points to 777 MUST NOT pass.
  const staleAdapted = {
    steps: {
      create: { request: { path: '/projects/1/merge_requests' }, response: { body: { id: 10, iid: 21 } } },
      read: {
        request: { path: '/projects/1/merge_requests/777' },
        pathSegments: ['projects', 1, 'merge_requests', 21],
        response: { body: { id: 10, iid: 21 } },
      },
    },
  };
  const staleReport = evaluateWorkflow({ obligations: mined.identityObligations, direct, adapted: staleAdapted });
  assert.equal(staleReport.verdict, 'divergent');
  assert.ok(staleReport.localAlerts.some((a) => a.reason === 'stale-path-segments-conflict'));

  // R2-17: Full mine-identity JSON output can be passed directly to CLI compare.
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bc-id-cli-'));
  try {
    const mineOut = path.join(tmpDir, 'mined.json');
    await runCli([
      'mine-identity',
      'examples/02-identity-ambiguity/observation.json',
      '--replay',
      'examples/02-identity-ambiguity/client-replay-asserted.mjs',
      '--out',
      mineOut,
    ]);
    const { stdout } = await runCli([
      'compare',
      mineOut,
      'examples/02-identity-ambiguity/direct-trace.json',
      'examples/02-identity-ambiguity/adapted-wrong-return.json',
    ]);
    assert.equal(JSON.parse(stdout).verdict, 'divergent');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('R2-18: metadata ablation counts allChecksPassed only for complete runs', async () => {
  let call = 0;
  const result = await ablateHttpMetadata({
    observation: { steps: { s1: { status: 201 } } },
    repetitions: 3,
    replay: async () => {
      call += 1;
      if (call === 1) return { steps: [{ key: 'A', passed: true }] }; // B missing on run 1
      return { steps: [{ key: 'A', passed: true }, { key: 'B', passed: true }] };
    },
  });
  const noneRow = result.matrix[0];
  assert.equal(noneRow.perCheck.A, '3/3');
  assert.equal(noneRow.perCheck.B, '2/3');
  assert.equal(noneRow.allChecksPassed, 2);
  assert.equal(noneRow.completePassedRuns, 2);
  assert.equal(noneRow.incompleteRuns, 1);
  assert.equal(noneRow.failedRuns, 0);
});

test('R2-19/21/22/23: OpenAPI default explode by style, unique obligationIds, ref diagnostics, and guard planId fingerprint', () => {
  const spec = {
    openapi: '3.0.3',
    components: {
      parameters: {
        CycleA: { $ref: '#/components/parameters/CycleB' },
        CycleB: { $ref: '#/components/parameters/CycleA' },
      },
    },
    paths: {
      '/a': {
        get: {
          operationId: 'getTicket',
          parameters: [
            { name: 'q', in: 'query', style: 'pipeDelimited', schema: { type: 'array', items: { type: 'string' } } },
            { $ref: '#/components/parameters/CycleA' },
            { $ref: '#/components/parameters/DoesNotExist' },
          ],
          responses: { '200': { description: 'ok' }, default: { description: 'err' } },
        },
      },
      '/b': {
        get: {
          operationId: 'getTicket!',
          parameters: [{ name: 'q', in: 'query', schema: { type: 'string' } }],
          responses: { '200': { description: 'ok' } },
        },
      },
    },
  };
  const { obligations, diagnostics } = compileProviderObligationsWithDiagnostics(spec, JSON.stringify(spec));

  // R2-19: pipeDelimited default explode must be false.
  const pipeObl = obligations.find((o) => o.operationId === 'getTicket' && o.extractedFact.kind === 'parameter-serialization');
  assert.equal(pipeObl.extractedFact.parameters.explode, false);

  // R2-21: Colliding operationIds ("getTicket" vs "getTicket!") yield strictly unique obligationIds.
  assert.equal(new Set(obligations.map((o) => o.obligationId)).size, obligations.length);

  // R2-22: Cyclic ref, missing ref, and unsupported default response all emit diagnostics; strictRefs throws.
  assert.ok(diagnostics.some((d) => d.reason === 'cyclic-local-ref'));
  assert.ok(diagnostics.some((d) => d.reason === 'unresolved-local-ref'));
  assert.ok(diagnostics.some((d) => d.reason === 'unsupported-response-status-key'));
  assert.throws(() => compileProviderObligationsWithDiagnostics(spec, JSON.stringify(spec), { strictRefs: true }));

  // R2-23: Guard planId reflects inputSchemaSha256 so changing schema fingerprint changes planId.
  const p1 = compileGuardPlan(obligations, {
    operationId: 'getTicket',
    inputSchemaSha256: '1'.repeat(64),
    guardContext: { uniqueFingerprint: true, argumentsSchemaValid: true },
  });
  const p2 = compileGuardPlan(obligations, {
    operationId: 'getTicket',
    inputSchemaSha256: '2'.repeat(64),
    guardContext: { uniqueFingerprint: true, argumentsSchemaValid: true },
  });
  assert.notEqual(p1.plan.planId, p2.plan.planId);
});

test('P1-04 & P1-05: MCP status conflict yields null branch + typed-status-conflict; invalid replay steps rejected', async () => {
  const conflictMcp = interpretMcp({
    _meta: { http: { status: 200 } },
    structuredContent: { httpStatus: 404 },
  });
  assert.equal(conflictMcp.statusConflict, true);
  assert.equal(conflictMcp.branch, null);
  assert.equal(conflictMcp.errorClass, null);

  const specPath = path.join(ROOT, 'examples', '01-openapi-and-compare', 'openapi.json');
  const raw = await fs.readFile(specPath, 'utf8');
  const obls = compileProviderObligations(JSON.parse(raw), raw);
  const report = evaluateWorkflow({
    obligations: obls,
    direct: { steps: { getTicket: { request: { path: '/tickets/42' }, response: { status: 200 } } } },
    adapted: {
      steps: {
        getTicket: {
          request: { path: '/tickets/42' },
          mcpResult: { _meta: { http: { status: 200 } }, structuredContent: { httpStatus: 404 } },
        },
      },
    },
  });
  assert.equal(report.verdict, 'unresolved');
  assert.ok(report.checks.some((c) => c.finding?.reason === 'typed-status-conflict'));

  // P1-05: Replay command returning {"steps":[{}]} must be rejected.
  const badReplay = createCommandReplay(`"${process.execPath}" -e "console.log(JSON.stringify({steps:[{}]}))"`);
  await assert.rejects(() => badReplay({}), /steps\[0\]\.key/);
});

test('R2-25 & P0-02/04/hex64: CLI rejects invalid --fail-on/flags, supports --fail-on-alert, undeclared 500 vs 200, hex64, and demo', async () => {
  // Invalid --fail-on typo rejected with exit code 1
  await assert.rejects(
    () =>
      runCli([
        'compare',
        'examples/01-openapi-and-compare/openapi.json',
        'examples/01-openapi-and-compare/direct-trace.json',
        'examples/01-openapi-and-compare/adapted-pass.json',
        '--fail-on',
        'unresolvd',
      ]),
    (err) => err.code === 1 && /Invalid --fail-on value/.test(err.stderr),
  );

  // Unknown flag rejected with exit code 1
  await assert.rejects(
    () => runCli(['demo', '--not-a-real-flag', '1']),
    (err) => err.code === 1 && /Unknown option/.test(err.stderr),
  );

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bc-cli-'));
  try {
    const oblOut = path.join(tmpDir, 'obls.json');
    await runCli(['compile', 'examples/01-openapi-and-compare/openapi.json', '--out', oblOut]);

    // --fail-on-alert exits 2 even when aggregate verdict is unresolved!
    await assert.rejects(
      () =>
        runCli([
          'compare',
          oblOut,
          'examples/01-openapi-and-compare/direct-trace.json',
          'examples/01-openapi-and-compare/adapted-divergent.json',
          '--fail-on-alert',
        ]),
      (err) => err.code === 2,
    );

    // --fail-on divergent,invalid-baseline,unresolved exits 4
    await assert.rejects(
      () =>
        runCli([
          'compare',
          oblOut,
          'examples/01-openapi-and-compare/direct-trace.json',
          'examples/01-openapi-and-compare/adapted-divergent.json',
          '--fail-on',
          'divergent,invalid-baseline,unresolved',
        ]),
      (err) => err.code === 4,
    );

    const { stdout: demoOut } = await runCli(['demo']);
    const demo = JSON.parse(demoOut);
    assert.equal(demo.example01_openapi_and_compare.compiledObligations, 5);
    assert.equal(demo.example01_openapi_and_compare.passingAdapterVerdict, 'pass');
    assert.equal(demo.example01_openapi_and_compare.divergentAdapterVerdict, 'unresolved');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  // Undeclared 500 vs 200 + bodyBase64: null + hex64 checks
  const raw = await fs.readFile(path.join(ROOT, 'examples', '01-openapi-and-compare', 'openapi.json'), 'utf8');
  const obls = compileProviderObligations(JSON.parse(raw), raw);
  assert.equal(
    evaluateWorkflow({
      obligations: obls,
      direct: { steps: { listTickets: { request: { query: [['tags', 'a,b']], bodyBase64: null }, response: { status: 500 } } } },
      adapted: { steps: { listTickets: { request: { query: [['tags', 'a,b']], bodyBase64: null }, mcpResult: { metadata: { http: { status: 200 } } } } } },
    }).verdict,
    'invalid-baseline',
  );

  const hexId = '1'.repeat(64);
  assert.equal(identityValue(hexId, 'hex64'), hexId);
  const hexMine = await mineConsumerIdentity({
    observation: { steps: { create: { method: 'POST', body: { Id: hexId } }, inspect: { method: 'GET', body: { Id: hexId } } } },
    consumerTestSha256: sha256('hex'),
    replay: async (input) => {
      const id = input.steps.create.body.Id;
      const ok = /^[0-9a-f]{64}$/i.test(id);
      return {
        steps: [
          { key: 'create', method: 'POST', path: '/networks/create', passed: ok },
          { key: 'inspect', method: 'GET', path: `/networks/${id}`, passed: ok && input.steps.inspect.body.Id === id },
        ],
      };
    },
  });
  assert.equal(hexMine.status, 'complete');
  assert.equal(
    makeObligation({
      obligationId: 'obl-id-sanity',
      operationId: 'create',
      evidenceClass: 'consumer',
      provenance: { sourceSha256: sha256('t'), consumerTestSha256: sha256('t') },
      extractedFact: { kind: 'identifier-selection', ruleId: 'consumer-dependency-v1' },
      autObservation: { interpreterPolicyId: 'mcp-semantic-v1-operational' },
      comparison: { ruleId: 'identity-flow', parameters: { binding: { pointer: '/a', format: 'integer' }, uses: [{ role: 'read-back', pointer: '/b' }] } },
      availability: { ruleId: 'paired-observation-present-v1' },
    }).evidenceClass,
    'consumer',
  );
  assert.equal(
    validateIdentityFlow(
      { binding: { pointer: '/a', format: 'integer' }, uses: [{ role: 'read-back', pointer: '/b' }] },
      { a: 1, b: 2 },
      { a: 1, b: 1 },
    ).judgment,
    'invalid-baseline',
  );
});

test('R3-01..10: queued-timeout retry cleanup, top-level body conflict, binary media check, explicit stepId isolation, strict-coverage, dot-segments, and CLI validation', async () => {
  // R3-01: Queued item that times out MUST clean up #inFlight so later retry executes and succeeds.
  const rc = new ReadbackController({ limit: 1, timeoutMs: 20 });
  const executed = [];
  const hold = rc.read('hold', () => {
    executed.push('hold');
    return new Promise((r) => setTimeout(() => r({ committed: true }), 75));
  });
  const later = rc.read('later', () => {
    executed.push('later-first');
    return Promise.resolve({ committed: true });
  });
  await Promise.all([hold, later]);
  await new Promise((r) => setTimeout(r, 100));
  const retryLater = await rc.read('later', async () => {
    executed.push('later-retry');
    return { committed: true };
  });
  assert.equal(retryLater.status, 'committed');
  assert.deepEqual(executed, ['hold', 'later-retry']);

  // R3-02: Conflicting top-level body must NOT shadow wrong response.body in identity validation.
  const dir = path.join(ROOT, 'examples', '02-identity-ambiguity');
  const obs = JSON.parse(await fs.readFile(path.join(dir, 'observation.json'), 'utf8'));
  const asserted = await loadReplayHarness({ modulePath: path.join(dir, 'client-replay-asserted.mjs') });
  const mined = await mineConsumerIdentity({ observation: obs, replay: asserted.replay, consumerTestSha256: asserted.sourceSha256 });
  const direct = JSON.parse(await fs.readFile(path.join(dir, 'direct-trace.json'), 'utf8'));
  const shadowedBody = {
    steps: {
      create: { request: { path: '/projects/1/merge_requests' }, response: { body: { id: 50, iid: 99 } } },
      read: {
        request: { path: '/projects/1/merge_requests/99' },
        body: { iid: 99 },
        response: { body: { iid: 777 } },
      },
    },
  };
  const bodyConflictRep = evaluateWorkflow({ obligations: mined.identityObligations, direct, adapted: shadowedBody });
  assert.equal(bodyConflictRep.verdict, 'divergent');
  assert.ok(bodyConflictRep.localAlerts.some((a) => a.reason === 'stale-body-conflict'));

  // R3-03: Binary exact-bytes MUST also flag mediaType change (octet-stream -> application/json) even with same bytes.
  const dualSpec = {
    openapi: '3.0.3',
    paths: {
      '/bin': {
        post: {
          operationId: 'sendBin',
          requestBody: { content: { 'application/octet-stream': {}, 'application/json': {} } },
          responses: { '200': { description: 'ok' } },
        },
      },
    },
  };
  const dualObls = compileProviderObligations(dualSpec, JSON.stringify(dualSpec));
  const binMediaDrift = evaluateWorkflow({
    obligations: dualObls,
    direct: { steps: { sendBin: { request: { mediaType: 'application/octet-stream', body: '{"x":1}' }, response: { status: 200 } } } },
    adapted: { steps: { sendBin: { request: { mediaType: 'application/json', body: '{"x":1}' }, mcpResult: { metadata: { http: { status: 200 } } } } } },
  });
  assert.equal(binMediaDrift.verdict, 'divergent');
  assert.ok(binMediaDrift.localAlerts.some((a) => a.dimension === 'request.media'));

  // R3-04: Explicit stepId "getTicket#0" must NEVER match an auto-generated ID on the other arm; object duplicate stepId throws.
  const specRaw = await fs.readFile(path.join(ROOT, 'examples', '01-openapi-and-compare', 'openapi.json'), 'utf8');
  const ticketObls = compileProviderObligations(JSON.parse(specRaw), specRaw);
  const mixedExplicit = evaluateWorkflow({
    obligations: ticketObls,
    direct: { steps: [{ operationId: 'getTicket', stepId: 'getTicket#0', request: { path: '/tickets/42' }, response: { status: 200 } }] },
    adapted: { steps: [{ operationId: 'getTicket', request: { path: '/tickets/42' }, mcpResult: { metadata: { http: { status: 200 } } } }] },
  });
  assert.equal(mixedExplicit.verdict, 'divergent');
  assert.throws(() =>
    evaluateWorkflow({
      obligations: ticketObls,
      direct: {
        steps: {
          a: { operationId: 'getTicket', stepId: 'dup', request: { path: '/tickets/42' }, response: { status: 200 } },
          b: { operationId: 'getTicket', stepId: 'dup', request: { path: '/tickets/42' }, response: { status: 200 } },
        },
      },
      adapted: { steps: {} },
    }),
    /Duplicate stepId/,
  );

  // R3-05 & R3-10: --strict-coverage fails on 2XX response; --strict-inline yields 4 vs 5 obls; --strict-frozen skips hex64.
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bc-r3-'));
  try {
    const wcSpecPath = path.join(tmpDir, 'wc.json');
    await fs.writeFile(
      wcSpecPath,
      JSON.stringify({ openapi: '3.0.3', paths: { '/x': { get: { operationId: 'getX', responses: { '2XX': { description: 'ok' } } } } } }),
    );
    await assert.rejects(() => runCli(['compile', wcSpecPath, '--strict-coverage']), (err) => err.code === 1);

    const { stdout: strictInlineOut } = await runCli(['compile', 'examples/01-openapi-and-compare/openapi.json', '--strict-inline']);
    assert.equal(JSON.parse(strictInlineOut).length, 4);

    // R3-08: Invalid --timeout rejected with exit code 1.
    await assert.rejects(
      () =>
        runCli([
          'mine-identity',
          'examples/02-identity-ambiguity/observation.json',
          '--replay',
          'examples/02-identity-ambiguity/client-replay-asserted.mjs',
          '--timeout',
          'bad',
        ]),
      (err) => err.code === 1 && /--timeout must be a positive number/.test(err.stderr),
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }

  // R3-06: Dot-segments (/temp/../tickets/42 vs /tickets/42) must NOT be collapsed to pass.
  const dotSegReport = evaluateWorkflow({
    obligations: ticketObls,
    direct: { steps: { getTicket: { request: { path: '/tickets/42' }, response: { status: 200 } } } },
    adapted: { steps: { getTicket: { request: { path: '/temp/../tickets/42' }, mcpResult: { metadata: { http: { status: 200 } } } } } },
  });
  assert.equal(dotSegReport.verdict, 'divergent');

  // R3-07: Parameter location mismatch (path param with exact-query-multimap) rejected by linter.
  const pathObl = structuredClone(ticketObls.find((o) => o.comparison.ruleId === 'exact-path'));
  pathObl.comparison.ruleId = 'exact-query-multimap';
  const locLint = lintObligation(pathObl);
  assert.equal(locLint.ok, false);
  assert.ok(locLint.errors.includes('incompatible-parameter-location-and-comparator'));

  // R3-10: strictFrozen skips hex64 directly.
  const hexId = 'a'.repeat(64);
  const frozenHex = await mineConsumerIdentity({
    observation: { steps: { create: { method: 'POST', body: { Id: hexId } }, inspect: { method: 'GET', body: { Id: hexId } } } },
    consumerTestSha256: sha256('hex-frozen'),
    strictFrozen: true,
    replay: async (input) => ({
      steps: [
        { key: 'create', method: 'POST', path: '/networks/create', passed: true },
        { key: 'inspect', method: 'GET', path: `/networks/${input.steps.create.body.Id}`, passed: true },
      ],
    }),
  });
  assert.equal(frozenHex.bindings.length, 0);
});
