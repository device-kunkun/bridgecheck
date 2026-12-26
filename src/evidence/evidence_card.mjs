import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256, stableJson } from './obligation_ir.mjs';

function slug(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'step';
}

export function buildEvidenceCard({
  obligation,
  sourceFact,
  directTrace,
  autTrace,
  verdict = 'not-executed',
  stepId = null,
  checkIndex = null,
  finding = null,
  guardCompilability = 'unsupported-for-guard',
}) {
  const baseId = `card-${obligation.obligationId}`;
  const suffix =
    stepId !== null && stepId !== undefined
      ? `--${slug(stepId)}-${sha256(`${stepId}|${checkIndex ?? ''}`).slice(0, 6)}`
      : checkIndex !== null && checkIndex !== undefined
        ? `--${checkIndex}`
        : '';
  return {
    schemaVersion: 3,
    cardId: `${baseId}${suffix}`,
    obligation,
    stepId,
    sourceFact,
    interpreterPolicyId: obligation.autObservation?.interpreterPolicyId ?? null,
    profilePredicate: obligation.comparison,
    traceHashes: {
      direct: directTrace ? sha256(stableJson(directTrace)) : null,
      aut: autTrace ? sha256(stableJson(autTrace)) : null,
    },
    verdict,
    finding,
    guardCompilability,
  };
}

export async function writeEvidenceCard(root, card) {
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, `${card.cardId}.json`), `${JSON.stringify(card, null, 2)}\n`);
  await fs.writeFile(
    path.join(root, `${card.cardId}.md`),
    `# ${card.cardId}\n\n` +
      `- Evidence: ${card.obligation.evidenceClass}\n` +
      `- Operation: ${card.obligation.operationId}\n` +
      (card.stepId ? `- Step: ${card.stepId}\n` : '') +
      `- Source: ${card.obligation.provenance?.sourceSha256 ?? 'n/a'}\n` +
      `- Rule: ${card.obligation.comparison?.ruleId ?? 'n/a'}\n` +
      `- Interpreter: ${card.interpreterPolicyId ?? 'n/a'}\n` +
      `- Verdict: ${card.verdict}\n` +
      `- Guard: ${card.guardCompilability}\n`,
  );
}
