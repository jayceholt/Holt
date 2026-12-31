import fs from 'node:fs';
import { join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { parseArgs } from 'node:util';

function link(source, destination) {
  const directory = fs.statSync(source).isDirectory();
  const type = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(source, destination, directory ? type : 'file');
}

function setup(repo, dir) {
  const modules = join(dir, 'node_modules');
  const scope = join(modules, '@holt');
  fs.mkdirSync(modules);
  fs.mkdirSync(scope);
  const packages = join(dir, 'packages');
  for (const entry of fs.readdirSync(packages, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkg = join(packages, entry.name);
    const manifest = join(pkg, 'package.json');
    if (!fs.existsSync(manifest)) continue;
    const { name } = JSON.parse(fs.readFileSync(manifest, 'utf8'));
    if (!name?.startsWith('@holt/')) continue;
    const leaf = name.slice(6);
    if (!/^[\w-][\w.-]*$/.test(leaf)) throw Error('Invalid package: ' + name);
    const dest = join(scope, leaf);
    link(pkg, dest);
    if (fs.realpathSync(dest) !== fs.realpathSync(pkg)) throw Error('Wrong link: ' + name);
  }
  const shared = join(repo, 'node_modules');
  if (!fs.existsSync(shared)) return;
  for (const name of fs.readdirSync(shared)) {
    if (name === '@holt' || name === '.package-lock.json') continue;
    link(join(shared, name), join(modules, name));
  }
}

export function rollback(target, owner, added, git) {
  const current = fs.lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (!current?.isDirectory() || current.dev !== owner.dev || current.ino !== owner.ino ||
      current.birthtimeNs !== owner.birthtimeNs) return;
  if (!added) {
    if (!fs.readdirSync(target).length) fs.rmdirSync(target);
    return;
  }
  // Unlink junctions with Node before Git walks the worktree on Windows.
  fs.rmSync(join(target, 'node_modules'), { recursive: true, force: true });
  git('remove', '--force', '--', target);
}

function main() {
  const str = { type: 'string' };
  const { values: { repo, dir, branch, base, existing } } = parseArgs({
    options: { repo: str, dir: str, branch: str, base: str, existing: { type: 'boolean' } },
  });
  if (!repo || !dir || !branch || (existing && base)) throw Error('Check --repo --dir --branch and --existing/--base');
  const target = resolve(dir);
  const git = (...args) => execFileSync('git', ['-C', repo, 'worktree', ...args], { shell: false });
  // Reserve the empty directory exclusively before entering the cleanup scope.
  fs.mkdirSync(target);
  const owner = fs.lstatSync(target, { bigint: true });
  let added = false;
  try {
    const create = existing ? [] : ['-b', branch];
    const ref = existing ? [branch] : base ? [base] : [];
    git('add', ...create, '--', target, ...ref);
    added = true;
    setup(resolve(repo), target);
  } catch (error) {
    rollback(target, owner, added, git);
    throw error;
  }
}

if (import.meta.main) try { main(); }
catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
