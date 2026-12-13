import { readFileSync } from 'node:fs';
import { checkSpeech, plainSpeech } from '../../qq-bridge/src/speech-contract.js';

const rows = JSON.parse(readFileSync(0, 'utf8'));
const summary = { total: rows.length, bypass: 0, unchanged: 0, candidates: {} };
for (const { lines, candidate } of rows) {
  if (!lines.every(plainSpeech) || lines.join('').length > 240) {
    summary.bypass++;
    continue;
  }
  if (checkSpeech(lines, lines) === 'unchanged') summary.unchanged++;
  if (candidate) {
    const verdict = checkSpeech(lines, candidate);
    if (verdict === 'accepted') throw new Error('缺少模型复核');
    summary.candidates[verdict] = (summary.candidates[verdict] ?? 0) + 1;
  }
}
process.stdout.write(JSON.stringify(summary));
