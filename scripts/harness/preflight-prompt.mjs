import fs from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';

export function preflightPrompt({ prompt, memoryRoot, cwd }) {
  const errors = [];
  const root = memoryRoot?.trim() || process.env.HOLT_MEMORY_ROOT?.trim();
  if (!root) return ['Required: --memory-root or HOLT_MEMORY_ROOT'];
  let text = '';
  try { text = fs.readFileSync(prompt, 'utf8').trim(); }
  catch { /* Report all missing requirements together. */ }
  if (!text) errors.push('Missing or empty prompt: ' + prompt);
  for (const token of ['MEMORY.md', 'commit-granularity.md', 'memory.ts', 'package-lock.json', 't.mock']) {
    const boundary = '[A-Za-z0-9_.-]';
    if (!new RegExp('(?<!' + boundary + ')' + token.replace('.', '\\.') + '(?!' + boundary + ')').test(text)) errors.push('Missing prompt reference: ' + token);
  }
  if (!/(?:不|禁止|严禁|不得)\s*自动\s*merge|OPEN\s+PR|PR\s*(?:体积|大小|规模|行数|限制|上限|[≤<]|不超过)|PR size limit/i.test(text))
    errors.push('Missing 不自动 merge / OPEN PR or PR 体积限制');
  for (const file of [join(root, 'MEMORY.md'), join(root, 'rules', 'commit-granularity.md')]) {
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) errors.push('Missing file: ' + file);
  }
  if (cwd !== undefined) {
    const result = spawnSync('git', ['-C', cwd, 'rev-parse', '--is-inside-work-tree'],
      { shell: false, encoding: 'utf8' });
    if (!cwd || result.status !== 0 || result.stdout.trim() !== 'true') errors.push('Invalid git cwd: ' + cwd);
  }
  return errors;
}

if (import.meta.main) {
  const str = { type: 'string' };
  const { values } = parseArgs({ options: { prompt: str, 'memory-root': str, cwd: str } });
  const errors = preflightPrompt({ ...values, memoryRoot: values['memory-root'] });
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  }
}
