import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';

const sections = ['目标', '硬约束', '已改文件/接口', '已排除的方案和失败原因', '下一步待办'];
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

const placeholderLine = /^\s*(?:[-*]\s*(?:\[[ xX]?\]\s*)?)?(?:(?:TODO|TBD|N\/A)\b(?:\s*[:：]\s*(?:待补充|待定|无内容|TBA)?)?|待定|待补充|无内容|\.{3,})\s*$/i;
const placeholderCmd = /^\s*(?:TODO|TBD|N\/A|待定|待补充|\.{3,})\s*$/i;
function timestamp(value) {
  if (!nonempty(value) || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value))
    return false;
  return !Number.isNaN(Date.parse(value)) &&
    new Date(value.slice(0, 10)).toISOString().startsWith(value.slice(0, 10));
}

export function checkHandoffFile(file) {
  const text = readFileSync(file, 'utf8');
  const headings = [...text.matchAll(/^#{1,6}[ \t]+.*$/gm)];
  const missing = new Set(sections);
  const errors = [];
  for (const [index, match] of headings.entries()) {
    const title = /^#{2,3}\s+([^（(]+?)(?:\s*[(（].*[)）])?$/.exec(match[0].trim())?.[1].trim();
    if (!sections.includes(title)) continue;
    missing.delete(title);
    const body = text.slice(match.index + match[0].length, headings[index + 1]?.index);
    if (!body.split(/\r?\n/).some(line => line.trim() && !placeholderLine.test(line) && /[\p{L}\p{N}]/u.test(line)))
      errors.push('Empty section: ' + title);
  }
  return errors.concat([...missing].map(title => 'Missing section: ' + title));
}

export function checkFeatureListFile(file, repo) {
  const data = JSON.parse(readFileSync(file, 'utf8'));
  const list = Array.isArray(data) ? data : data?.features;
  if (!Array.isArray(list)) return ['Expected features array'];
  const errors = [];
  for (const [i, item] of list.entries()) {
    const { id, title, status, commitSha, verifiedBy: proof } = item ?? {};
    if (!nonempty(id) || !nonempty(title) || !['passing', 'failing'].includes(status))
      errors.push('Invalid id, title or status at index ' + i);
    if (status !== 'passing') continue;
    if (!nonempty(commitSha) || !/^[a-f0-9]{40}$/i.test(commitSha))
      errors.push(id + ': invalid commitSha');
    else {
      const gitDir = repo ?? '.';
      const inRepo = repo !== undefined || spawnSync('git', ['-C', gitDir, 'rev-parse', '--git-dir'], { encoding: 'utf8' }).status === 0;
      if (inRepo) {
        const result = spawnSync('git', ['-C', gitDir, 'cat-file', '-t', commitSha], { encoding: 'utf8' });
        if (!gitDir || result.status !== 0 || result.stdout.trim() !== 'commit') errors.push(id + ': unknown commitSha');
      }
    }
    if (!nonempty(proof?.command) || placeholderCmd.test(proof.command) || !/[\p{L}\p{N}]/u.test(proof.command) ||
        !timestamp(proof.passedAt) || proof.commitSha !== commitSha)
      errors.push(id + ': invalid verifiedBy evidence or commitSha mismatch');
  }
  return errors;
}

if (import.meta.main) {
  const str = { type: 'string' };
  const { values: { handoff, features, repo } } = parseArgs({
    options: { handoff: str, features: str, repo: str },
  });
  try {
    const errors = [];
    if (handoff || !features) errors.push(...checkHandoffFile(handoff ?? 'handoff.md'));
    if (features || !handoff) errors.push(...checkFeatureListFile(features ?? 'feature_list.json', repo));
    if (errors.length) throw Error(errors.join('\n'));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
