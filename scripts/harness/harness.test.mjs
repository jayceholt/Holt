import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { checkHandoffFile, checkFeatureListFile } from './check-handoff.mjs';

import { rollback } from './new-worktree.mjs';

function temp(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'Holt 测试 '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

function write(file, data = 'test') {
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}

function run(command, args, expected, input, options) {
  const result = spawnSync(command, args, { shell: false, encoding: 'utf8', input, timeout: 15000, ...options });
  if (result.error) throw result.error;
  assert.equal(result.status, expected, result.stderr + result.stdout);
  return expected ? result.stderr : result.stdout.trim();
}

function cli(script, args, expected = 0, options) {
  return run(process.execPath, [join(import.meta.dirname, script + '.mjs'), ...args], expected, undefined, options);
}

function fixture(root) {
  const repo = join(root, '主 仓库');
  fs.mkdirSync(repo);
  const git = (...args) => run('git', ['-C', repo, ...args], 0);
  git('init', '-b', 'main');
  for (const name of ['alpha', 'beta']) {
    write(join(repo, 'packages', name + '-dir', 'package.json'), JSON.stringify({ name: '@holt/' + name }));
  }
  git('add', 'packages');
  const identity = 'Fixture <test@example.org> 1700000000 +0000';
  const raw = ['tree ' + git('write-tree'), 'author ' + identity, 'committer ' + identity, '', 'fixture', ''].join('\n');
  const sha = run('git', ['-C', repo, 'hash-object', '-t', 'commit', '-w', '--stdin'], 0, raw);
  git('update-ref', 'refs/heads/main', sha);
  return { repo, sha, git };
}

test('worktree links local packages and shares only external dependencies', t => {
  const root = temp(t);
  const { repo, git } = fixture(root);
  const dir = join(root, '新 工作树');
  const shared = join(repo, 'node_modules');
  write(join(shared, '@holt', 'alpha', 'marker'));
  write(join(shared, 'external', 'marker'));
  write(join(shared, '.package-lock.json'));
  const args = ['--repo', repo, '--dir', dir, '--branch', 'topic'];
  cli('new-worktree', [...args, '--base', 'main']);
  const modules = join(dir, 'node_modules');
  assert.equal(fs.lstatSync(modules).isSymbolicLink(), false);
  assert.equal(fs.lstatSync(join(modules, '@holt')).isSymbolicLink(), false);
  for (const name of ['alpha', 'beta']) {
    assert.equal(fs.realpathSync(join(modules, '@holt', name)), fs.realpathSync(join(dir, 'packages', name + '-dir')));
  }
  assert.equal(fs.realpathSync(join(modules, 'external')), fs.realpathSync(join(shared, 'external')));
  assert.equal(fs.existsSync(join(modules, '.package-lock.json')), false);
  fs.rmSync(modules, { recursive: true });
  git('worktree', 'remove', '--force', dir);
  cli('new-worktree', [...args, '--existing']);
  assert.equal(fs.readFileSync(join(shared, 'external', 'marker'), 'utf8'), 'test');
});

test('failed setup rolls back only the new tree', t => {
  const root = temp(t);
  const { repo, git } = fixture(root);
  const dir = join(root, 'rollback');
  const marker = write(join(repo, 'node_modules', 'aaa', 'marker'));
  fs.symlinkSync(join(root, 'missing'), join(repo, 'node_modules', 'zzz'),
    process.platform === 'win32' ? 'junction' : 'dir');
  assert.match(cli('new-worktree', ['--repo', repo, '--dir', dir, '--branch', 'topic'], 1), /ENOENT/);
  assert.equal(fs.existsSync(dir), false);
  assert.equal(fs.readFileSync(marker, 'utf8'), 'test');
  assert.doesNotMatch(git('worktree', 'list', '--porcelain'), /rollback/);
});

test('rollback leaves replacement directories intact before and after Git removal', t => {
  const dir = join(temp(t), 'tree');
  fs.mkdirSync(dir);
  const owner = fs.lstatSync(dir, { bigint: true });
  const marker = join(dir, 'node_modules', 'keep');
  rollback(dir, owner, true, action => {
    assert.equal(action, 'remove');
    fs.renameSync(dir, dir + '-old');
    write(marker);
  });
  assert.ok(fs.existsSync(marker));
  for (const added of [true, false]) rollback(dir, owner, added, assert.fail);
  assert.ok(fs.existsSync(marker));
});

test('existing files and directories survive refusal', t => {
  const root = temp(t);
  const { repo } = fixture(root);
  const dir = join(root, '已有 文件夹');
  const marker = write(join(dir, 'keep'));
  for (const target of [dir, marker]) {
    assert.match(cli('new-worktree', ['--repo', repo, '--dir', target, '--branch', 'topic'], 1), /EEXIST/);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'test');
  }
});

test('preflight requires both references, files, red lines and a working tree', t => {
  const root = temp(t);
  const { repo } = fixture(root);
  const prompt = join(root, 'prompt');
  const args = ['--prompt', prompt, '--memory-root', root, '--cwd', repo];
  const tokens = ['MEMORY.md', 'commit-granularity.md', 'memory.ts', 'package-lock.json', 't.mock', 'OPEN PR'];
  const full = tokens.join(' ');
  const files = [write(join(root, tokens[0])), write(join(root, 'rules', tokens[1]))];
  for (const token of tokens) {
    write(prompt, full.replace(token, ''));
    assert.ok(cli('preflight-prompt', args, 1).includes(token));
  }
  write(prompt, full);
  const env = { ...process.env };
  delete env.HOLT_MEMORY_ROOT;
  assert.match(cli('preflight-prompt', args.slice(0, 2), 1, { env }), /memory-root/);
  env.HOLT_MEMORY_ROOT = ' ';
  assert.match(cli('preflight-prompt', [...args.slice(0, 3), ''], 1, { env }), /memory-root/);
  env.HOLT_MEMORY_ROOT = root;
  cli('preflight-prompt', args.slice(0, 2), 0, { env });
  for (const token of tokens.slice(0, 5)) {
    write(prompt, full.replace(token, 'x-' + token + ' ' + token + '.bak ' + token + 'x ' + token + 'ed'));
    assert.ok(cli('preflight-prompt', args, 1).includes(token));
  }
  write(prompt, full);
  for (const file of files) {
    fs.unlinkSync(file);
    assert.ok(cli('preflight-prompt', args, 1).includes(file));
    write(file);
  }
  assert.match(cli('preflight-prompt', [...args.slice(0, -1), root], 1), /cwd/);
  cli('preflight-prompt', args);
});

test('all five sections require meaningful content', t => {
  const path = join(temp(t), 'handoff.md');
  const titles = ['目标', '硬约束', '已改文件/接口', '已排除的方案和失败原因', '下一步待办'];
  function render(empty, body) {
    write(path, titles.map((title, i) => (i % 2 ? '## ' : '### ') + title + ' (Notes)\n' +
      (title === empty ? body : '具体内容')).join('\n'));
  }
  for (const title of titles) {
    for (const body of ['', '- TBD', 'TODO', '待定', '无内容', '...', '- [ ] TODO', 'TODO：待补充', 'N/A', 'TBD\n待定']) {
      render(title, body);
      assert.deepEqual(checkHandoffFile(path), ['Empty section: ' + title]);
    }
  }
  render(titles[0], 'TODO：待补充\n具体目标');
  cli('check-handoff', ['--handoff', path]);
});

test('passing features require matching evidence and a real commit', t => {
  const root = temp(t);
  const { repo, sha, git } = fixture(root);
  const path = join(root, 'features.json');
  function check(commitSha, proof = commitSha, overrides) {
    const verifiedBy = { command: 'node --test', passedAt: new Date().toISOString(), commitSha: proof, ...overrides };
    const feature = { id: 'a', title: 'feature', status: 'passing', commitSha, verifiedBy };
    write(path, JSON.stringify({ features: [feature] }));
    return checkFeatureListFile(path, repo).join();
  }
  assert.match(check('abc'), /invalid commitSha/);
  assert.match(check('a'.repeat(40)), /unknown commitSha/);
  assert.match(check(sha, 'b'.repeat(40)), /verifiedBy/);
  git('-c', 'user.name=test', '-c', 'user.email=test@example.org', 'tag', '-a', 'v1', '-m', 'tag');
  assert.match(check(git('rev-parse', 'v1')), /unknown commitSha/);
  for (const command of [' ', 'TODO', 'tbd']) assert.match(check(sha, sha, { command }), /verifiedBy/);
  for (const passedAt of ['today', '2026-01-01', '2026-02-30T00:00:00Z', '2026-13-01T00:00:00Z'])
    assert.match(check(sha, sha, { passedAt }), /verifiedBy/);
  assert.equal(check(sha), '');
  cli('check-handoff', ['--features', path, '--repo', repo]);
  write(path, JSON.stringify([{ id: 'a', title: 'feature', status: 'failing' }]));
  assert.deepEqual(checkFeatureListFile(path, repo), []);
});

function gate(root, cwd = root, base = 'a'.repeat(40)) {
  const dir = join(root, 'review state');
  const state = join(dir, '42.json');
  const lock = join(dir, '42.lock');
  const call = (head, extra = [], code = 0) => cli('review-gate',
    ['--state-dir', dir, '--pr', '42', '--base', base, '--head', head, ...extra], code, { cwd });
  return { dir, state, lock, call };
}

test('a competing process cannot take or remove a held lock', t => {
  const { dir, lock, state, call } = gate(temp(t));
  fs.mkdirSync(dir);
  const fd = fs.openSync(lock, 'wx');
  try {
    assert.match(call('first', [], 4), /LOCKED/);
    assert.ok(fs.existsSync(lock));
    assert.equal(fs.existsSync(state), false);
  } finally { fs.closeSync(fd); }
});

test('full then incremental review with persistent cap across processes', t => {
  const root = temp(t);
  const [b, s1, s2, s3] = ['a', 'b', 'c', 'd'].map(c => c.repeat(40));
  const { call, state, lock } = gate(root, root, b);
  assert.match(call('mutable-branch', [], 1), /mutable refs/);
  for (const n of ['0', '3']) assert.match(call(s1, ['--max-rounds', n], 1), /max-rounds/);
  const first = JSON.parse(call(s1));
  assert.equal(first.round, 1);
  assert.equal(first.diffRange, b + '..' + s1);
  assert.equal(first.stateFile, state);
  assert.match(call(s2, [], 1), /issues/);
  const issues = join(root, 'pending');
  assert.match(call(s2, ['--issues', issues], 1), /issues/);
  for (const body of ['', ' ', '[]', '[null]', '["  "]', '[{}]', '{}', 'plain text', '- ', 'P1:']) {
    write(issues, body);
    assert.match(call(s2, ['--issues', issues], 1), /issues/);
  }
  write(issues, 'P0: fix');
  const second = JSON.parse(call(s2, ['--issues', issues]));
  assert.equal(second.round, 2);
  assert.equal(second.diffRange, s1 + '..' + s2);
  assert.equal(second.issuesFile, issues);
  for (const flags of [[], ['--dry-run'], ['--max-rounds', '99']]) {
    assert.match(call(s3, flags, 3), /MAX_ROUNDS_EXCEEDED/);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(state, 'utf8')).rounds, [first, second]);
  assert.equal(fs.existsSync(lock), false);
});

test('explicit and implicit repositories pin moving branches', t => {
  for (const explicit of [true, false]) {
    const root = temp(t);
    const { repo, git, sha } = fixture(root);
    const { call, state } = gate(root, explicit ? root : repo, 'main');
    const flags = explicit ? ['--repo', repo] : [];
    git('branch', 'topic');
    assert.match(call('missing', flags, 1), /Invalid commit/);
    call('topic', flags);
    const raw = git('cat-file', 'commit', sha).replace('fixture', 'next');
    const next = run('git', ['-C', repo, 'hash-object', '-t', 'commit', '-w', '--stdin'], 0, raw);
    git('update-ref', 'refs/heads/topic', next);
    const issues = write(join(root, 'issues'), explicit ? '["fix"]' : '- fix');
    call('topic', [...flags, '--issues', issues]);
    const [first, second] = JSON.parse(fs.readFileSync(state, 'utf8')).rounds;
    assert.deepEqual([first.base, first.head, second.head, second.diffRange], [sha, sha, next, sha + '..' + next]);
  }
});

test('dry run creates no directory, lock or state and preserves existing state', t => {
  const root = temp(t);
  const [b, s1, s2] = ['a', 'b', 'c'].map(c => c.repeat(40));
  const { dir, state, call } = gate(root, root, b);
  assert.equal(JSON.parse(call(s1, ['--dry-run'])).round, 1);
  assert.deepEqual(fs.readdirSync(root), []);
  call(s1);
  const before = fs.readFileSync(state, 'utf8');
  const issues = write(join(root, 'issues'), '1. fix');
  assert.equal(JSON.parse(call(s2, ['--dry-run', '--issues', issues])).diffRange, s1 + '..' + s2);
  assert.equal(fs.readFileSync(state, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(dir), ['42.json']);
});
