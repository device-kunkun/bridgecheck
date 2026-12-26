import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../index.mjs';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'bridgecheck.mjs');

test('P1-01: standalone Python 3 replay harness integrates via --replay-cmd and --source-file', async () => {
  const pyScript = path.join(ROOT, 'examples', '04-python-replay', 'replay.py');
  const expectedHash = sha256(await fs.readFile(pyScript));
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      CLI,
      'mine-identity',
      'examples/04-python-replay/observation.json',
      '--replay-cmd',
      `python "${pyScript}"`,
      '--source-file',
      pyScript,
    ],
    { cwd: ROOT },
  );
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.status, 'complete');
  assert.equal(parsed.harnessKind, 'command');
  assert.equal(parsed.harnessSourceSha256, expectedHash);
  assert.equal(parsed.replayCalls, 39);
  assert.equal(parsed.bindings[0].binding.pointer, '/steps/create/body/taskUid');
  assert.equal(parsed.identityObligations.length, 1);
});
