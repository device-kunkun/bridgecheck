import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { sha256 } from '../evidence/obligation_ir.mjs';

const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_MAX_STDERR_BYTES = 256 * 1024;

function validateReplayOutput(parsed) {
  if (!parsed || !Array.isArray(parsed.steps)) {
    throw new Error('replay output must be a JSON object containing a steps array');
  }
  for (const [idx, step] of parsed.steps.entries()) {
    if (!step || typeof step !== 'object') {
      throw new Error(`replay output steps[${idx}] must be an object`);
    }
    if (typeof step.key !== 'string' || step.key.length === 0) {
      throw new Error(`replay output steps[${idx}].key must be a non-empty string`);
    }
    if (typeof step.passed !== 'boolean') {
      throw new Error(`replay output steps[${idx}].passed must be a boolean`);
    }
  }
  return parsed;
}

function withReplayTimeout(fn, timeoutMs) {
  return async (observation) => {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`replay timed out after ${timeoutMs} ms`)), timeoutMs);
    });
    try {
      const result = await Promise.race([Promise.resolve().then(() => fn(observation)), timeout]);
      return validateReplayOutput(result);
    } finally {
      clearTimeout(timer);
    }
  };
}

export function createCommandReplay(
  command,
  {
    cwd = process.cwd(),
    timeoutMs = 15000,
    maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
    maxStderrBytes = DEFAULT_MAX_STDERR_BYTES,
  } = {},
) {
  if (typeof command !== 'string' || !command.trim()) {
    throw new TypeError('command must be a non-empty string');
  }
  return (observation) =>
    new Promise((resolve, reject) => {
      const child = spawn(command, { cwd, shell: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        child.kill();
        reject(new Error(`replay command timed out after ${timeoutMs} ms`));
      }, timeoutMs);

      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        if (settled) return;
        stdoutBytes += Buffer.byteLength(chunk, 'utf8');
        if (stdoutBytes > maxOutputBytes) {
          settled = true;
          clearTimeout(timer);
          child.kill();
          reject(new Error(`replay command stdout exceeded ${maxOutputBytes} bytes`));
          return;
        }
        stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        if (settled) return;
        stderrBytes += Buffer.byteLength(chunk, 'utf8');
        if (stderrBytes <= maxStderrBytes) stderr += chunk;
      });
      child.on('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code !== 0) {
          reject(new Error(`replay command exited with code ${code}: ${stderr.trim()}`));
          return;
        }
        try {
          resolve(validateReplayOutput(JSON.parse(stdout)));
        } catch (error) {
          reject(new Error(`replay command produced invalid output: ${error.message}`));
        }
      });

      child.stdin.end(JSON.stringify(observation));
    });
}

export async function loadReplayHarness({
  modulePath,
  command,
  sourceFile,
  cwd = process.cwd(),
  timeoutMs = 15000,
} = {}) {
  if (modulePath) {
    const resolved = path.resolve(cwd, modulePath);
    const bytes = await fs.readFile(resolved);
    const mod = await import(pathToFileURL(resolved).href);
    const rawReplay = mod.replay ?? mod.default;
    if (typeof rawReplay !== 'function') {
      throw new TypeError(`Replay module ${modulePath} must export a replay(observation) function`);
    }
    const digest = sha256(bytes);
    return {
      replay: withReplayTimeout(rawReplay, timeoutMs),
      harnessKind: 'module',
      sourceSha256: digest,
      harnessSourceSha256: digest,
      commandSha256: null,
      sourcePath: resolved,
    };
  }
  if (command) {
    const commandSha256 = sha256(command);
    let harnessSourceSha256 = null;
    let sourcePath = null;
    if (sourceFile) {
      sourcePath = path.resolve(cwd, sourceFile);
      harnessSourceSha256 = sha256(await fs.readFile(sourcePath));
    }
    return {
      replay: createCommandReplay(command, { cwd, timeoutMs }),
      harnessKind: 'command',
      sourceSha256: harnessSourceSha256 ?? commandSha256,
      harnessSourceSha256,
      commandSha256,
      sourcePath,
    };
  }
  throw new TypeError('Either modulePath or command must be provided');
}
