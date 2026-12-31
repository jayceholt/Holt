import fs from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { randomUUID } from 'node:crypto';

import { spawnSync } from 'node:child_process';

function hasIssues(file) {
  if (!file || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return false;
  const text = fs.readFileSync(file, 'utf8').trim();
  try {
    const list = JSON.parse(text);
    const validItem = x => (typeof x === 'string' && x.trim().length > 0) ||
      (x && typeof x === 'object' && !Array.isArray(x) && Object.values(x).some(v => typeof v === 'string' && v.trim().length > 0));
    return Array.isArray(list) && list.length > 0 && list.every(validItem);
  } catch {
    return /^[ \t]*(?:-|[0-9]+\.|P[01](?:[:：])?)[ \t]+\S|^[ \t]*P[01][:：]\S/m.test(text);
  }
}

function acquire(path) {
  try { return fs.openSync(path, 'wx'); }
  catch (error) {
    if (error.code === 'EEXIST') throw Object.assign(Error('LOCKED'), { exitCode: 4 });
    throw error;
  }
}

function readState(file) {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(state?.rounds)) throw Error('Invalid rounds in ' + file);
    return state;
  } catch (error) {
    if (error.code === 'ENOENT') return { rounds: [] };
    throw error;
  }
}

function save(file, state) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function runReviewGate({ pr, stateDir, base, head, issues, dryRun, maxRounds = 2, repo }) {
  if (!pr?.trim() || !stateDir || !base?.trim() || !head?.trim())
    throw Error('Required: --pr --state-dir --base --head');
  const limit = Number(maxRounds);
  const key = encodeURIComponent(pr).replaceAll('*', '%2A');
  const stateFile = join(stateDir, key + '.json');
  const lock = join(stateDir, key + '.lock');
  if (!dryRun) fs.mkdirSync(stateDir, { recursive: true });
  const fd = dryRun ? undefined : acquire(lock);
  try {
    const state = readState(stateFile);
    const round = state.rounds.length + 1;
    if (round > 2 || (limit === 1 && round > 1))
      throw Object.assign(Error('MAX_ROUNDS_EXCEEDED: manual review required'), { exitCode: 3 });
    if (![1, 2].includes(limit)) throw Error('Invalid --max-rounds');
    const prevHead = state.rounds.at(-1)?.head;
    if (round > 1) {
      if (!prevHead?.trim()) throw Error('Missing prevHead');
      if (!hasIssues(issues))
        throw Error('Required: --issues P0/P1 file');
    }
    if (round === 1 && issues !== undefined && !hasIssues(issues)) throw Error('Invalid --issues');
    const git = (...args) => spawnSync('git', ['-C', repo ?? '.', 'rev-parse', ...args], { encoding: 'utf8' });
    const isSha = s => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(s);
    if (repo !== undefined || git('--git-dir').status === 0) {
      const resolve = ref => {
        const result = git('--verify', '--end-of-options', ref + '^{commit}');
        if (repo === '' || result.status !== 0) throw Error('Invalid commit: ' + ref);
        return result.stdout.trim();
      };
      base = resolve(base);
      head = resolve(head);
      if (round > 1 && !isSha(prevHead)) throw Error('Unpinned prevHead');
    } else if (!isSha(base) || !isSha(head) || (round > 1 && !isSha(prevHead))) {
      throw Error('Cannot resolve mutable refs without git repo; pass --repo or full commit SHAs');
    }
    const diffRange = (round === 1 ? base : prevHead) + '..' + head;
    const plan = { round, diffRange, issuesFile: round > 1 ? issues : null, stateFile, base, head, repo };
    if (!dryRun) {
      state.rounds.push(plan);
      save(stateFile, state);
    }
    return plan;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
      fs.unlinkSync(lock);
    }
  }
}

if (import.meta.main) {
  const str = { type: 'string' }, bool = { type: 'boolean' };
  try {
    const { values } = parseArgs({ options: {
      pr: str, 'state-dir': str, base: str, head: str, repo: str, issues: str,
      'dry-run': bool, 'max-rounds': str,
    } });
    console.log(JSON.stringify(runReviewGate({
      ...values, stateDir: values['state-dir'], dryRun: values['dry-run'], maxRounds: values['max-rounds'],
    })));
  } catch (error) {
    console.error(error.message);
    process.exitCode = error.exitCode ?? 1;
  }
}
