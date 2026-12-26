// Language-agnostic stdin/stdout replay adapter example (--replay-cmd).
import { replay } from './client-replay-asserted.mjs';

let raw = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) raw += chunk;
const outcome = await replay(JSON.parse(raw));
process.stdout.write(`${JSON.stringify(outcome)}\n`);
